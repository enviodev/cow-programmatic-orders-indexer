/**
 * CandidateConfirmer — checks if candidate discrete orders exist on the
 * Orderbook API and promotes them to DiscreteOrder. Ported from the upstream
 * ponder indexer's candidateConfirmer.ts.
 */

import { indexer } from "envio";
import type { Hex } from "viem";
import {
  BOOTSTRAP_OWNER_FETCH_TIMEOUT_MS,
  ORDERBOOK_BATCH_TIMEOUT_MS,
} from "../constants.js";
import { fetchOrderStatusByUids, fetchOwnerOrderStatuses } from "../helpers/orderbook/client.js";
import { toDiscreteStatus } from "../helpers/orderbook/types.js";
import { withTimeout } from "../helpers/withTimeout.js";
import { bumpGeneratorsUpdatedAt } from "../helpers/updatedAtBlock.js";
import { refreshTwapExecutionState } from "../helpers/executedAmounts.js";
import { log } from "../helpers/logger.js";
import { adaptiveHexBucket, blockTimestamp, isTest, paced, nextHexBucket, pollerBlockFilter, targetInterval } from "../helpers/blockHandlerShared.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CandidateRow = any;

// Promote a candidate into DiscreteOrder. insertOnly mirrors upstream's
// onConflictDoNothing (an existing terminal row wins); otherwise the API
// status/executed/promotedAt overwrite (onConflictDoUpdate). Bumps the parent
// generator's sync cursor only when a row was actually inserted or changed —
// insertOnly conflicts are no-ops and must not bump.
async function promoteCandidate(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
  candidate: CandidateRow,
  status: string,
  executedSellAmount: bigint | null,
  executedBuyAmount: bigint | null,
  executedFee: bigint | null,
  promotedAt: bigint,
  currentBlock: bigint,
  insertOnly: boolean,
): Promise<void> {
  const id = candidate.orderUid;
  const existing = await context.DiscreteOrder.get(id);
  if (existing) {
    if (insertOnly) return;
    // Statuses served from the cache can carry null executed amounts —
    // coalesce so they never erase values from an earlier fresh fetch.
    context.DiscreteOrder.set({
      ...existing,
      status: toDiscreteStatus(status),
      executedSellAmount: executedSellAmount ?? existing.executedSellAmount,
      executedBuyAmount: executedBuyAmount ?? existing.executedBuyAmount,
      executedFee: executedFee ?? existing.executedFee,
      promotedAt,
      updatedAtBlock: currentBlock,
    });
  } else {
    context.DiscreteOrder.set({
      id,
      orderUid: candidate.orderUid,
      conditionalOrderGenerator_id: candidate.conditionalOrderGenerator_id,
      status: toDiscreteStatus(status),
      sellAmount: candidate.sellAmount,
      buyAmount: candidate.buyAmount,
      feeAmount: candidate.feeAmount,
      validTo: candidate.validTo,
      creationDate: candidate.creationDate,
      executedSellAmount: executedSellAmount ?? undefined,
      executedBuyAmount: executedBuyAmount ?? undefined,
      executedFee: executedFee ?? undefined,
      promotedAt,
      updatedAtBlock: currentBlock,
    });
  }
  await bumpGeneratorsUpdatedAt(context, [candidate.conditionalOrderGenerator_id], currentBlock);
}

if (!isTest) {
  indexer.onBlock(
    {
      name: "CandidateConfirmer",
      // Target ~5s status checks (upstream fa57952).
      where: ({ chain }) => pollerBlockFilter(chain.id, targetInterval(chain.id, 5)),
    },
    paced("CandidateConfirmer", async ({ block, context }) => {
      if (!context.chain.isRealtime) return; // startBlock "latest" upstream

      const chainId = context.chain.id;
      const currentTimestamp = await blockTimestamp(context, block);

      // Bounded scans. Live candidates (validTo ahead) come from one
      // orderUid-nibble bucket per firing (~1/16 of them). Stale ones (validTo
      // passed) are read on their own: after a deploy they can number in the
      // hundreds of thousands, so their buckets narrow to 1/256 while a
      // backlog drains (adaptiveHexBucket). Upstream reads the stale set with
      // a LIMIT 500 query; envio's getWhere has no LIMIT.
      const live = await context.CandidateDiscreteOrder.getWhere({
        orderUid: nextHexBucket(`candconf:${chainId}`),
        validTo: { _gt: currentTimestamp },
      });
      const staleScan = adaptiveHexBucket(`candstale:${chainId}`);
      const staleRead = await context.CandidateDiscreteOrder.getWhere({
        orderUid: staleScan.next(),
        validTo: { _lte: currentTimestamp },
      });
      staleScan.seen(staleRead.length);
      const candidates: CandidateRow[] = [...live, ...staleRead];
      if (candidates.length === 0) return;

      // Parent generators resolve via batched .get, once per generator — no
      // all-cancelled-generators table scan.
      const generatorIds = [...new Set(candidates.map((c: CandidateRow) => c.conditionalOrderGenerator_id as string))];
      const generators = await Promise.all(
        generatorIds.map((id) => context.ConditionalOrderGenerator.get(id)),
      );
      const genById = new Map<string, unknown>();
      generatorIds.forEach((id, i) => genById.set(id, generators[i]));

      // Parent-cancelled cascade: candidates whose parent generator flipped to
      // Cancelled never hit the orderbook, so skip the API and promote them
      // directly to DiscreteOrder as cancelled (with a /by_uids preflight).
      const orphanCandidates = candidates.filter((c: CandidateRow) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const g = genById.get(c.conditionalOrderGenerator_id) as any;
        return g && g.status === "Cancelled";
      });

      if (orphanCandidates.length > 0) {
        let preflightStatuses: Awaited<ReturnType<typeof fetchOrderStatusByUids>> | null;
        try {
          preflightStatuses = await withTimeout(
            fetchOrderStatusByUids(context, orphanCandidates.map((c: CandidateRow) => c.orderUid), "CandidateConfirmer"),
            ORDERBOOK_BATCH_TIMEOUT_MS,
            "CandidateConfirmer:cascade:preflight",
          );
        } catch {
          preflightStatuses = null;
        }

        for (const c of orphanCandidates) {
          // Not answered (request refused, failed or timed out): a part filled
          // before the cancel must not be recorded as cancelled, so retry later.
          if (!preflightStatuses || preflightStatuses.unanswered.has(c.orderUid)) continue;
          const apiEntry = preflightStatuses.get(c.orderUid);
          await promoteCandidate(
            context, c,
            apiEntry?.status ?? "cancelled",
            apiEntry?.executedSellAmount ?? null,
            apiEntry?.executedBuyAmount ?? null,
            apiEntry?.executedFee ?? null,
            currentTimestamp,
            BigInt(block.number),
            true, // onConflictDoNothing — an existing terminal row wins
          );
          context.CandidateDiscreteOrder.deleteUnsafe(c.id);
        }

        await refreshTwapExecutionState(
          context,
          orphanCandidates.map((c: CandidateRow) => c.conditionalOrderGenerator_id),
          BigInt(block.number),
        );

        if (!context.isPreload) {
          log("info", "CandidateConfirmer:parent_cancelled", { block: String(block.number), chainId, parentCancelled: orphanCandidates.length, preflightKnown: preflightStatuses?.size ?? 0, deferred: preflightStatuses?.unanswered.size ?? orphanCandidates.length });
        }
      }

      // Unconfirmed live candidates: skip TWAP parts whose validity window
      // hasn't started. Expired candidates take the stale path below, which
      // runs whether or not this bucket holds live ones (upstream returns
      // early when no live candidate exists chain-wide, which rarely happens
      // with any TWAP running; per bucket it would skip most stale reads).
      const orphanIds = new Set(orphanCandidates.map((c: CandidateRow) => c.id));
      const unconfirmed = live.filter(
        (c: CandidateRow) =>
          !orphanIds.has(c.id) &&
          (c.possibleValidAfterTimestamp == null || c.possibleValidAfterTimestamp <= currentTimestamp),
      );

      const statuses = unconfirmed.length > 0
        ? await fetchOrderStatusByUids(context, unconfirmed.map((c: CandidateRow) => c.orderUid), "CandidateConfirmer")
        : new Map<string, never>();

      let confirmed = 0;
      const confirmedGeneratorIds: string[] = [];
      for (const candidate of unconfirmed) {
        const orderbookEntry = statuses.get(candidate.orderUid);
        if (!orderbookEntry) continue; // not on API yet — retry next block

        await promoteCandidate(
          context, candidate,
          orderbookEntry.status,
          orderbookEntry.executedSellAmount,
          orderbookEntry.executedBuyAmount,
          orderbookEntry.executedFee,
          currentTimestamp,
          BigInt(block.number),
          false, // onConflictDoUpdate
        );
        context.CandidateDiscreteOrder.deleteUnsafe(candidate.id);
        confirmedGeneratorIds.push(candidate.conditionalOrderGenerator_id);
        confirmed++;
      }

      // Promote expired candidates — a final API check so submitted-but-expired
      // orders land in DiscreteOrder rather than disappearing silently.
      const staleAll = staleRead.filter((c: CandidateRow) => !orphanIds.has(c.id));
      const staleBatch = staleAll.slice(0, 500);
      let stale: CandidateRow[] = [];

      if (staleBatch.length > 0) {
        // Backlog priority: these parts' windows are over, so a later block
        // costs nothing, while live checks keep the rest of the lane.
        const staleStatuses = await fetchOrderStatusByUids(
          context, staleBatch.map((c: CandidateRow) => c.orderUid), "CandidateConfirmer:stale",
        );
        // Only candidates the API actually answered for are finalized; the
        // rest would be wrongly promoted as expired, so they wait a block.
        stale = staleBatch.filter((c: CandidateRow) => !staleStatuses.unanswered.has(c.orderUid));

        // TWAP parts can age out of /by_uids before CandidateConfirmer sees them.
        // For any missed UIDs, fall back to /account/{owner}/orders — one fetch
        // per unique owner.
        const missed = stale.filter((c: CandidateRow) => !staleStatuses.has(c.orderUid));
        if (missed.length > 0) {
          const generatorIds = [...new Set(missed.map((c: CandidateRow) => c.conditionalOrderGenerator_id))];
          const ownerByGeneratorId = new Map<string, Hex>();
          for (const gid of generatorIds) {
            const gen = await context.ConditionalOrderGenerator.get(gid);
            if (gen) ownerByGeneratorId.set(gid as string, gen.owner as Hex);
          }

          const missedByOwner = new Map<Hex, Set<string>>();
          for (const c of missed) {
            const owner = ownerByGeneratorId.get(c.conditionalOrderGenerator_id);
            if (!owner) continue;
            const ownerKey = owner.toLowerCase() as Hex;
            if (!missedByOwner.has(ownerKey)) missedByOwner.set(ownerKey, new Set());
            missedByOwner.get(ownerKey)!.add(c.orderUid);
          }

          for (const [owner, ownerMissedUids] of missedByOwner) {
            try {
              const ownerStatuses = await withTimeout(
                fetchOwnerOrderStatuses(context, owner),
                BOOTSTRAP_OWNER_FETCH_TIMEOUT_MS,
                "CandidateConfirmer:stale:accountFallback",
              );
              for (const [uid, info] of ownerStatuses) {
                if (ownerMissedUids.has(uid)) staleStatuses.set(uid, info);
              }
            } catch (err) {
              log("warn", "CandidateConfirmer:accountFallback_failed", { block: String(block.number), chainId, owner, err: err instanceof Error ? err.message : String(err) });
            }
          }
        }

        for (const c of stale) {
          const entry = staleStatuses.get(c.orderUid);
          await promoteCandidate(
            context, c,
            entry?.status ?? "expired",
            entry?.executedSellAmount ?? null,
            entry?.executedBuyAmount ?? null,
            entry?.executedFee ?? null,
            currentTimestamp,
            BigInt(block.number),
            true, // onConflictDoNothing
          );
          context.CandidateDiscreteOrder.deleteUnsafe(c.id);
        }
      }

      if (confirmed > 0 || stale.length > 0) {
        await refreshTwapExecutionState(context, [
          ...confirmedGeneratorIds,
          ...stale.map((c: CandidateRow) => c.conditionalOrderGenerator_id),
        ], BigInt(block.number));
      }
      if ((confirmed > 0 || stale.length > 0) && !context.isPreload) {
        log("info", "CandidateConfirmer:DONE", { block: String(block.number), chainId, candidates: unconfirmed.length, confirmed, expired: stale.length });
      }
    }),
  );
}
