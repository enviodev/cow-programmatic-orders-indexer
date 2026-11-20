/**
 * Application-level constants — tuning parameters with no chain dependency.
 * Chain-specific config (addresses, block times, poll intervals) lives in src/data.ts.
 *
 * Ported 1:1 from the upstream ponder indexer's src/constants.ts.
 */

/**
 * Fallback orderbook recheck cadence, in blocks. After a successful
 * getTradeableOrderWithSignature call, schedule the next check this many blocks
 * later when the chain has no entry in RECHECK_INTERVAL_BLOCKS_BY_CHAIN_ID
 * (src/data.ts).
 */
export const DEFAULT_RECHECK_INTERVAL_BLOCKS = 20n;

/**
 * The signingScheme value returned by the CoW Orderbook API for EIP-1271 signed orders.
 * Note: spelled "eip1271" in the API response — NOT "erc1271".
 */
export const SIGNING_SCHEME_EIP1271 = "eip1271";

/**
 * Hard per-block ceiling on how many generators the OrderDiscoveryPoller
 * will multicall in a single block. Generators exceeding the cap defer to the
 * next block (prioritized by oldest lastCheckBlock first).
 *
 * Override per chain with env var MAX_GENERATORS_PER_BLOCK_<chainId>.
 */
export const DEFAULT_MAX_GENERATORS_PER_BLOCK = 200;

/**
 * Progressive backoff for generators stuck returning PollResult.tryNextBlock.
 *
 * Every tryNextBlock response increments a counter on the generator; any other
 * response resets it to zero. The counter selects the next-check block offset:
 *   count <= WARMUP_THRESHOLD   -> +1 block  (default, healthy behavior)
 *   count <= COOLDOWN_THRESHOLD -> +10 blocks
 *   count >  COOLDOWN_THRESHOLD -> +50 blocks
 */
export const TRY_NEXT_BLOCK_WARMUP_THRESHOLD = 50;
export const TRY_NEXT_BLOCK_COOLDOWN_THRESHOLD = 200;
export const TRY_NEXT_BLOCK_BACKOFF_WARMUP = 1n;
export const TRY_NEXT_BLOCK_BACKOFF_MID = 10n;
export const TRY_NEXT_BLOCK_BACKOFF_COLD = 50n;

/**
 * CancellationWatcher re-check cadence, in blocks.
 *
 * For deterministic generators (`allCandidatesKnown = true`), `remove()` detection
 * is via a `ComposableCoW.singleOrders(owner, hash)` storage read. `remove()` is
 * rare; a ~100 block cadence gives a worst-case detection lag on the order of
 * minutes while keeping the RPC cost well below OrderDiscoveryPoller's poll.
 */
export const DETERMINISTIC_CANCEL_SWEEP_INTERVAL = 100n;

/**
 * Hard wall-clock cap for a single orderbook HTTP request (per page or per
 * batched `by_uids` chunk).
 */
export const ORDERBOOK_HTTP_TIMEOUT_MS = 10_000;

/**
 * Bounded retry for transient orderbook failures (HTTP 429 / 5xx), as upstream.
 *
 * Block handlers await these calls and envio commits no chain's batch until
 * they return, so the loop stays short: a long sleep here stalls indexing on
 * every chain. A 429's Retry-After is honored by the request pacer instead
 * (helpers/orderbook/pacer.ts), which refuses requests during the penalty
 * rather than sleeping through it; the next poll retries.
 */
export const ORDERBOOK_MAX_RETRIES = 2; // ≤ 3 attempts total
export const ORDERBOOK_RETRY_BASE_MS = 250; // exponential backoff base
export const ORDERBOOK_RETRY_MAX_DELAY_MS = 2_000; // cap on a single sleep
export const ORDERBOOK_RETRY_BUDGET_MS = 4_000; // total wall-clock the retry loop may add

/**
 * Request pacing, one budget for every endpoint and chain. api.cow.fi
 * documents ~100 requests/minute per IP per read endpoint, but measured the
 * limit is shared: full 100-UID by_uids requests every 1s pass, every 600ms
 * fail while other traffic runs, and 80 by_uids + 40 account per minute drew
 * steady 429s. So both endpoints share this rate, with headroom. Override
 * with ORDERBOOK_REQUESTS_PER_MINUTE, e.g. when ORDERBOOK_API_URL_TEMPLATE
 * points at an unthrottled in-cluster API. A request that would wait longer
 * than ORDERBOOK_PACE_MAX_WAIT_MS for its slot is refused.
 */
export const ORDERBOOK_REQUESTS_PER_MINUTE = 90;
export const ORDERBOOK_PACE_MAX_WAIT_MS = 4_000;

/**
 * Longest a 429 holds the lane. The API sends Retry-After: 30, but measured, a
 * request under the rate succeeds right after a 429; honouring 30s froze the
 * lane for most of each minute. The pacer slows down instead (see RequestPacer).
 */
export const ORDERBOOK_429_HOLD_MAX_MS = 5_000;

/**
 * Outer wall-clock cap for a whole batched status fetch: one pacing wait plus
 * the retry budget and two request timeouts.
 */
export const ORDERBOOK_BATCH_TIMEOUT_MS =
  ORDERBOOK_PACE_MAX_WAIT_MS + ORDERBOOK_RETRY_BUDGET_MS + 2 * ORDERBOOK_HTTP_TIMEOUT_MS;

/**
 * Hard wall-clock cap for a block handler's aggregate multicall
 * (OrderDiscoveryPoller, CancellationWatcher).
 */
export const BLOCK_HANDLER_RPC_TIMEOUT_MS = 15_000;

// Tighter cap for cheap inner-loop calls (getCode, eth_call) in the settlement handler.
export const SETTLEMENT_INNER_RPC_TIMEOUT_MS = 5_000;

/**
 * Wall-clock slice for one per-owner drain attempt in OwnerBackfill. The attempt's
 * cooperative deadline fires at this point; pages already fetched are persisted with
 * the resume offset (OwnerDrainProgress), so hitting the deadline is not a failure —
 * the owner just continues from where it stopped on a later firing.
 */
export const BOOTSTRAP_OWNER_FETCH_TIMEOUT_MS = 30_000;

/**
 * Per-block ceiling on how many distinct owners OwnerBackfill drains in a single
 * firing. Owner fetches run concurrently (see DEFAULT_OWNER_BACKFILL_CONCURRENCY),
 * so the per-firing wall-clock is roughly ceil(cap / concurrency) ×
 * BOOTSTRAP_OWNER_FETCH_TIMEOUT_MS — keep cap = concurrency so a firing stays
 * ~one slice. Override per chain with env var MAX_OWNERS_BACKFILL_PER_BLOCK_<chainId>.
 */
export const DEFAULT_MAX_OWNERS_BACKFILL_PER_BLOCK = 20;

/**
 * How many owner history fetches OwnerBackfill runs concurrently within a single
 * firing. Bounds in-flight orderbook API load while collapsing the per-firing
 * wall-clock: at concurrency >= cap, a firing takes ~one BOOTSTRAP_OWNER_FETCH_TIMEOUT_MS
 * worst case instead of cap × that.
 *
 * Override per chain with env var MAX_OWNERS_BACKFILL_CONCURRENCY_<chainId>.
 */
export const DEFAULT_OWNER_BACKFILL_CONCURRENCY = 20;

/**
 * Maximum number of TWAP parts that precomputeOrderUids will attempt to enumerate.
 * Pathological orders with n > this value skip precompute and fall back to the
 * OrderDiscoveryPoller discovery path (allCandidatesKnown=false).
 */
export const MAX_TWAP_PRECOMPUTE_PARTS = 100_000;

/**
 * Hard per-block ceiling on how many open discrete orders OrderStatusTracker
 * will check in a single block. Override per chain with env var
 * MAX_DISCRETE_ORDERS_PER_BLOCK_<chainId>.
 */
export const DEFAULT_MAX_DISCRETE_ORDERS_PER_BLOCK = 200;

/**
 * Per-block cap on how many pending flash-loan orders FlashLoanOrderEnricher
 * enriches from the orderbook per chain. Override per chain with env var
 * MAX_FLASH_LOAN_ORDERS_PER_BLOCK_<chainId>.
 */
export const DEFAULT_MAX_FLASH_LOAN_ORDERS_PER_BLOCK = 200;

/**
 * Max orderbook-enrichment attempts before a flash-loan order is treated as
 * permanently un-enrichable (never indexed by the orderbook / aged out) and is
 * no longer polled.
 */
export const MAX_FLASH_LOAN_ENRICHMENT_ATTEMPTS = 10;

/**
 * Slice size for the one-shot FlashLoanOrderBackfiller drain. The historical
 * backlog is processed in sequential slices of this many UIDs to bound orderbook
 * concurrency.
 */
export const FLASH_LOAN_BACKFILL_SLICE_SIZE = 500;

/**
 * Version stamp for durable-cache terminal rows. Bump when a cache row gains a
 * column that older rows must heal (they are then treated as misses and
 * re-fetched lazily on next read, keeping the stale data as a fallback).
 * Version 1 = rows carrying executedFee; pre-executedFee rows are version null.
 */
export const CACHE_VERSION = 1;

/**
 * Fallback reorg safety window when a chain has no configured
 * reorgSafetyWindowSeconds (see REORG_SAFETY_WINDOW_SECONDS in src/data.ts).
 * Conservative 20 minutes — erring long only extends soft-cache re-polling.
 */
export const DEFAULT_REORG_SAFETY_WINDOW_SECONDS = 1200;
