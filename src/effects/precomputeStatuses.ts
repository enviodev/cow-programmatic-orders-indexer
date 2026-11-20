/**
 * Orderbook statuses for one chunk of a generator's precomputed parts.
 *
 * PrecomputeBackfiller looks up every historical part once: about 2M UIDs on
 * a full sync, hours of by_uids budget. Most answers can never change again
 * (a part well past its validTo was filled, expired or never posted), so a
 * chunk whose every part is final is cached. Envio Cloud's effect cache
 * ("Save Cache") carries those results to the next deployment, which then
 * looks up only the parts still in play.
 *
 * The input describes the generator instead of listing UIDs: the whole input
 * is the cache key, and 100 UIDs would make a 12 KB key. The effect
 * recomputes the chunk's UIDs with the same pure precompute the handler uses.
 */

import { createEffect, S } from "envio";
import type { Hex } from "viem";
import { ORDERBOOK_API_URLS, REORG_SAFETY_WINDOW_SECONDS } from "../data.js";
import { DEFAULT_REORG_SAFETY_WINDOW_SECONDS } from "../constants.js";
import { decodedOrderFromGenerator, precomputeOrderUids, type PrecomputedOrder } from "../helpers/uidPrecompute.js";
import { TERMINAL_STATUSES } from "../helpers/orderbook/types.js";
import { fetchOrdersByUidsRaw, OrderbookIncompleteError } from "./orderbook.js";

/** Parts per chunk: by_uids' maximum batch, so a chunk is one request. */
export const PRECOMPUTE_CHUNK_SIZE = 100;

export interface ChunkOrderStatus {
  uid: string;
  status: string;
  executedSellAmount: string | null;
  executedBuyAmount: string | null;
  executedFee: string | null;
}

export interface PrecomputeChunkResult {
  /** Parts the API knows. A started part missing here (and not unanswered) is not on the API. */
  orders: ChunkOrderStatus[];
  /** Parts whose request was refused, failed or timed out: ask again later. */
  unanswered: string[];
}

/** A part can't start before possibleValidAfterTimestamp, so it can't be on the API yet. */
export function partHasStarted(part: PrecomputedOrder, nowSeconds: number): boolean {
  return part.possibleValidAfterTimestamp == null || part.possibleValidAfterTimestamp <= nowSeconds;
}

/**
 * Whether a chunk's answer can never change, and so may be cached across
 * deployments: every part was answered, every part's validTo is past the
 * reorg window (no fill or reorg can still move it), and every part the API
 * knows is terminal. A missing part past validTo was never posted, and the
 * orderbook rejects orders whose validTo has passed.
 */
export function chunkIsFinal(
  parts: PrecomputedOrder[],
  result: PrecomputeChunkResult,
  nowSeconds: number,
  windowSeconds: number,
): boolean {
  if (result.unanswered.length > 0) return false;
  if (!parts.every((p) => p.validTo < nowSeconds - windowSeconds)) return false;
  return result.orders.every((o) => TERMINAL_STATUSES.has(o.status));
}

export const precomputeChunkStatuses = createEffect(
  {
    name: "precomputeChunkStatuses",
    input: S.schema({
      orderType: S.string,
      owner: S.string,
      staticInput: S.string,
      creationTs: S.string, // block timestamp of the creating tx (seconds); resolves TWAP t0 = 0
      // CirclesBackingOrder handler immutables (stored on the generator).
      sellToken: S.optional(S.string),
      sellAmount: S.optional(S.string),
      chunk: S.number,
    }),
    output: S.string, // JSON PrecomputeChunkResult
    cache: true, // only final chunks; see chunkIsFinal
    // The request pacer enforces api.cow.fi's limit, and refused chunks return
    // at once; an effect-level limit would only queue a firing's chunks.
    rateLimit: false,
  },
  async ({ input, context }): Promise<string> => {
    const chainId = context.chain.id;
    const creationTs = BigInt(input.creationTs);
    const stored = input.sellToken !== undefined
      ? { sellToken: input.sellToken, sellAmount: input.sellAmount }
      : {};
    const decoded = decodedOrderFromGenerator(
      { orderType: input.orderType, staticInput: input.staticInput, decodedParams: stored },
      creationTs,
    );
    const from = input.chunk * PRECOMPUTE_CHUNK_SIZE;
    const parts = precomputeOrderUids(chainId, input.owner as Hex, decoded, creationTs, { from, to: from + PRECOMPUTE_CHUNK_SIZE }) ?? [];

    const nowSeconds = Math.floor(Date.now() / 1000);
    const uids = parts.filter((p) => partHasStarted(p, nowSeconds)).map((p) => p.orderUid);
    const apiBaseUrl = ORDERBOOK_API_URLS[chainId];

    let result: PrecomputeChunkResult;
    if (uids.length === 0) {
      result = { orders: [], unanswered: [] };
    } else if (!apiBaseUrl) {
      result = { orders: [], unanswered: uids };
    } else {
      const fetched = await fetchOrdersByUidsRaw(apiBaseUrl, uids, { chainId, handler: "PrecomputeBackfiller" });
      result = {
        orders: fetched.orders.map((o) => ({
          uid: o.uid,
          status: o.status,
          executedSellAmount: o.executedSellAmount ?? null,
          executedBuyAmount: o.executedBuyAmount ?? null,
          executedFee: o.executedFee ?? null,
        })),
        unanswered: fetched.unanswered,
      };
    }

    // An unanswered chunk throws: envio memoizes returned results (cache:false
    // ones too) until memory pressure, so a returned refusal would be
    // replayed instead of asked again. A thrown call stores nothing.
    if (result.unanswered.length > 0) {
      throw new OrderbookIncompleteError(`precompute chunk ${input.chunk}: ${result.unanswered.length} unanswered`);
    }
    const window = REORG_SAFETY_WINDOW_SECONDS[chainId] ?? DEFAULT_REORG_SAFETY_WINDOW_SECONDS;
    if (!chunkIsFinal(parts, result, nowSeconds, window)) context.cache = false;
    return JSON.stringify(result);
  },
);
