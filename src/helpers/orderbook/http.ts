/**
 * Context-aware orderbook HTTP wrappers — same signatures as the upstream
 * orderbook/http.ts, routed through envio effects (src/effects/orderbook.ts)
 * so calls are deduped during preload.
 */

import { type Hex } from "viem";
import {
  freshnessBucket,
  orderbookAccountHistoryPage,
  orderbookAccountOrders,
  orderbookOrdersByUids,
  isOrderbookIncomplete,
  OrderbookUnavailableError,
  type HistoryPageRow,
  type OrdersByUidsResult,
} from "../../effects/orderbook.js";

export { type HistoryPageRow };
import { PAGE_LIMIT, type OrderbookOrder } from "./types.js";

export { OrderbookUnavailableError };

/** Cached bounded history-page fetch (phase A of the owner drain). Returns
 *  slim pre-decoded rows — see the orderbookAccountHistoryPage effect for the
 *  staleness/self-heal contract and why raw orders are never cached. */
export async function fetchAccountHistoryPage(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
  owner: Hex,
  startOffset: number,
  maxPages: number,
  pageSize = PAGE_LIMIT,
): Promise<{ rows: HistoryPageRow[]; complete: boolean; nextOffset: number }> {
  try {
    const json = await context.effect(orderbookAccountHistoryPage, {
      owner,
      maxPages,
      pageSize,
      offset: startOffset,
    });
    return JSON.parse(json) as { rows: HistoryPageRow[]; complete: boolean; nextOffset: number };
  } catch (err) {
    // The window made no progress (refused or failed): resume here next time.
    if (isOrderbookIncomplete(err)) return { rows: [], complete: false, nextOffset: startOffset };
    throw err;
  }
}

/** Fetch orders for an owner with pagination. maxPages limits how many pages are
 *  fetched (0 = unlimited). sinceCreationDate (Unix seconds) enables the
 *  incremental delta drain; startOffset resumes a bounded full-history drain. */
export async function fetchAccountOrders(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
  owner: Hex,
  maxPages = 0,
  signingScheme?: string,
  pageSize = PAGE_LIMIT,
  sinceCreationDate?: number,
  startOffset = 0,
): Promise<{ orders: OrderbookOrder[]; complete: boolean; nextOffset: number }> {
  const json = await context.effect(orderbookAccountOrders, {
    owner,
    maxPages,
    signingScheme,
    pageSize,
    since: sinceCreationDate,
    offset: startOffset,
    at: freshnessBucket(),
  });
  return JSON.parse(json) as { orders: OrderbookOrder[]; complete: boolean; nextOffset: number };
}

/** Batch-fetch orders by UID to refresh status of open orders. */
export async function fetchOrdersByUids(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
  uids: string[],
  handler = "unspecified",
): Promise<OrdersByUidsResult> {
  if (uids.length === 0) return { orders: [], unanswered: [] };
  const json = await context.effect(orderbookOrdersByUids, {
    uidsJson: JSON.stringify(uids),
    handler,
    at: freshnessBucket(),
  });
  return JSON.parse(json) as OrdersByUidsResult;
}
