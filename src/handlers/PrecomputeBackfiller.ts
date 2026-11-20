/**
 * PrecomputeBackfiller — runs UID precompute for deterministic generators that
 * were created during the historical backfill (flagged precomputePending by
 * the ComposableCoW handler).
 *
 * No direct upstream equivalent: upstream runs precompute inline during their
 * backfill and pays for it in deploy time. Deferring it to the tip keeps the
 * chain backfill pure HyperSync event streaming, then drains the orderbook
 * work in bounded per-firing batches — the same shape upstream adopted for the
 * owner-history drain in fc746d8. Final generator states are identical.
 *
 * Statuses come from the precomputeChunkStatuses effect, 100 parts per
 * chunk. A generator is written only once every chunk was answered. A chunk
 * the pacer refused leaves the generator pending for a later firing, rather
 * than recording its parts as unconfirmed candidates that the confirmer would
 * have to look up a second time. Answered chunks that can no longer change
 * are cached, so a retry (or the next deployment, via Envio Cloud's saved
 * effect cache) costs no request for them.
 */

import { indexer } from "envio";
import type { Hex } from "viem";
import {
  decodedOrderFromGenerator,
  precomputeAndDiscover,
  precomputedPartCount,
} from "../helpers/uidPrecompute.js";
import {
  PRECOMPUTE_CHUNK_SIZE,
  precomputeChunkStatuses,
  type PrecomputeChunkResult,
} from "../effects/precomputeStatuses.js";
import { getBlockTimestamp } from "../effects/rpc.js";
import { isOrderbookIncomplete } from "../effects/orderbook.js";
import { isTest, paced, nextHexBucket, pollerBlockFilter, resolveCap, targetInterval } from "../helpers/blockHandlerShared.js";
import { toBigIntOrNull, type OrderStatusInfo } from "../helpers/orderbook/types.js";
import { log } from "../helpers/logger.js";

const DEFAULT_MAX_PRECOMPUTES_PER_BLOCK = 25;
// Chunk lookups per firing. Most are served from the effect cache or refused
// at once by the pacer, which books only what the lane can send within its
// wait (see RequestPacer); the first generator is always taken whole, however
// many chunks it has, so a large TWAP still converges across firings.
const MAX_CHUNKS_PER_FIRING = 50;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GeneratorRow = any;

/** Creation timestamp of a generator: its transaction row, else a header read. */
async function creationTimestamp(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
  gen: GeneratorRow,
): Promise<bigint | null> {
  const tx = await context.Transaction.get(gen.txHash);
  if (tx?.blockTimestamp != null) return BigInt(tx.blockTimestamp);
  const ts = await context.effect(getBlockTimestamp, { blockNumber: Number(gen.id.split("_")[0]) });
  return ts == null ? null : BigInt(ts);
}

if (!isTest) {
  indexer.onBlock(
    {
      name: "PrecomputeBackfiller",
      // ~5s cadence, like the status checks. Backlog work books only a few
      // requests per firing (see BACKLOG_PACE_MAX_WAIT_MS), so the default
      // stride (~50s on Gnosis and mainnet) would use a sliver of the lane.
      // A firing with nothing pending is one indexed read.
      where: ({ chain }) => pollerBlockFilter(chain.id, targetInterval(chain.id, 5)),
    },
    paced("PrecomputeBackfiller", async ({ block, context }) => {
      if (!context.chain.isRealtime) return;

      const chainId = context.chain.id;
      const cap = resolveCap(
        `MAX_PRECOMPUTES_PER_BLOCK_${chainId}`,
        DEFAULT_MAX_PRECOMPUTES_PER_BLOCK,
      );

      // Bounded scan: one hash-nibble bucket per firing (~1/16 of pending).
      const bucket = nextHexBucket(`precompute:${chainId}`);
      const pending = await context.ConditionalOrderGenerator.getWhere({
        precomputePending: { _eq: true },
        hash: bucket,
      });
      if (pending.length === 0) return;

      const batch = pending
        // Oldest first (id embeds the block number).
        .sort((a: GeneratorRow, b: GeneratorRow) => (a.id < b.id ? -1 : 1))
        .slice(0, cap);

      // Upstream precomputes inline at creation, so its rows carry the
      // creation block's timestamp as creationDate, and TWAP t0 = 0 resolves
      // to it. The deferred drain must do the same: never wall-clock time,
      // which would hash every t0 = 0 part wrongly.
      const prepared: { gen: GeneratorRow; creationTs: bigint; chunks: number }[] = [];
      let chunkCount = 0;
      for (const gen of batch) {
        const creationTs = await creationTimestamp(context, gen);
        if (creationTs == null) continue; // header unavailable: retry next firing
        const decoded = decodedOrderFromGenerator(gen, creationTs);
        const chunks = Math.ceil(precomputedPartCount(decoded) / PRECOMPUTE_CHUNK_SIZE);
        if (prepared.length > 0 && chunkCount + chunks > MAX_CHUNKS_PER_FIRING) break;
        prepared.push({ gen, creationTs, chunks });
        chunkCount += chunks;
      }

      const results = await Promise.all(prepared.map(({ gen, creationTs, chunks }) => {
        const stored = (gen.decodedParams ?? {}) as Record<string, unknown>;
        const circles = gen.orderType === "CirclesBackingOrder"
          && typeof stored.sellToken === "string" && typeof stored.sellAmount === "string"
          ? { sellToken: stored.sellToken, sellAmount: stored.sellAmount }
          : {};
        return Promise.all(Array.from({ length: chunks }, async (_, chunk) => {
          try {
            return JSON.parse(await context.effect(precomputeChunkStatuses, {
              orderType: gen.orderType,
              owner: gen.owner,
              staticInput: gen.staticInput,
              creationTs: creationTs.toString(),
              ...circles,
              chunk,
            })) as PrecomputeChunkResult;
          } catch (err) {
            if (isOrderbookIncomplete(err)) return null; // refused or failed: ask again later
            throw err;
          }
        }));
      }));

      let done = 0;
      let deferred = 0;
      for (const [i, { gen, creationTs }] of prepared.entries()) {
        const chunkResults = results[i] ?? [];
        if (chunkResults.some((r) => r === null)) {
          deferred++;
          continue; // stays pending; answered chunks that are final are cached
        }
        const statuses = new Map<string, OrderStatusInfo>();
        for (const r of chunkResults) {
          for (const o of r?.orders ?? []) {
            statuses.set(o.uid, {
              status: o.status,
              executedSellAmount: toBigIntOrNull(o.executedSellAmount),
              executedBuyAmount: toBigIntOrNull(o.executedBuyAmount),
              executedFee: toBigIntOrNull(o.executedFee),
            });
          }
        }

        await precomputeAndDiscover(
          context,
          gen.id,
          gen.owner as Hex,
          decodedOrderFromGenerator(gen, creationTs),
          creationTs,
          BigInt(block.number),
          statuses,
        );
        // Re-read: precomputeAndDiscover may have updated status/allCandidatesKnown.
        const fresh = await context.ConditionalOrderGenerator.get(gen.id);
        if (fresh) {
          context.ConditionalOrderGenerator.set({ ...fresh, precomputePending: false });
        }
        done++;
      }

      if (!context.isPreload) {
        log("info", "PrecomputeBackfiller:DONE", { block: String(block.number), chainId, pending: pending.length, done, deferred, chunks: chunkCount });
      }
    }),
  );
}
