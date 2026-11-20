/**
 * Shared plumbing for block handlers — per-chain intervals, activation floors,
 * and env-var caps.
 *
 * Upstream tunes block-handler intervals per chain in ponder.config.ts as
 * `blockTime < 8 ? 10 : 4`; here the same rule feeds indexer.onBlock `_every`
 * strides. Upstream's `startBlock: "latest"` maps to the activation floor
 * below plus a chain.isRealtime gate in the handler body.
 */

import { ACTIVE_CHAINS } from "../chains/index.js";
import { hypersyncHeight } from "./hypersync.js";
import { log } from "./logger.js";
import { env } from "./env.js";

/** Per-chain block-handler interval: blockTime < 8 ? 10 : 4 (upstream rule). */
export function blockHandlerInterval(chainId: number): number {
  const chain = ACTIVE_CHAINS.find((c) => c.chainId === chainId);
  if (!chain) return 10;
  return chain.blockTime < 8 ? 10 : 4;
}

/** Stride that fires roughly every `targetSeconds` on this chain (upstream
 *  fa57952: status checks target ~5s, discovery ~60s). */
export function targetInterval(chainId: number, targetSeconds: number): number {
  const chain = ACTIVE_CHAINS.find((c) => c.chainId === chainId);
  const blockTime = chain?.blockTime ?? 12;
  return Math.max(1, Math.ceil(targetSeconds / blockTime));
}

/** Resolve an integer cap from an env var with a default. */
export function resolveCap(envVar: string, fallback: number): number {
  const raw = Number(env(envVar));
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/** Skip block-handler registration in the test environment — they interfere
 *  with integration tests that process pinned block ranges. */
export const isTest = typeof process !== "undefined" && !!process.env.VITEST;

/**
 * Poller activation floor — the envio equivalent of upstream's
 * `startBlock: "latest"` block handlers.
 *
 * Every onBlock handler here is a realtime poller that no-ops during
 * historical sync, but a bare `_every` stride still schedules it for EVERY
 * matching historical block. Across 11 chains that is ~569M firings per full
 * sync (Arbitrum alone: 220M, from 305M blocks at 0.3s), which measured as
 * ~4 days of pure overhead on deployment d4c0453. Registering with
 * `_gte: head - margin` skips them at the source.
 *
 * Resolved once at module load (top-level await) from the HyperSync head,
 * minus a margin so pollers are registered before the realtime transition.
 * A restart moves the floor up, which is safe: envio regenerates block items
 * from the chain's progress block using the current registration, keeping no
 * per-handler cursor, and these pollers read state from the DB rather than
 * depending on particular blocks.
 *
 * On by default. Env vars (hosted envio-cloud only accepts ENVIO_-prefixed
 * keys; the unprefixed names still work locally):
 *   ENVIO_POLLER_FLOOR_FROM_HEAD=0          fire through all history instead
 *   ENVIO_POLLER_ACTIVATION_BLOCK_<chainId> pin the floor to a fixed block
 * Falls back to 0 (fire everywhere) if the height lookup fails.
 */
const ACTIVATION_MARGIN_BLOCKS = 1_000;

async function resolveActivationFloors(): Promise<Record<number, number>> {
  const floors: Record<number, number> = {};
  const floorFromHead = env("POLLER_FLOOR_FROM_HEAD") !== "0";
  await Promise.all(
    ACTIVE_CHAINS.map(async (chain) => {
      const raw = env(`POLLER_ACTIVATION_BLOCK_${chain.chainId}`);
      const override = raw === undefined || raw === "" ? NaN : Number(raw);
      if (Number.isFinite(override) && override >= 0) {
        floors[chain.chainId] = override;
        return;
      }
      if (!floorFromHead) {
        floors[chain.chainId] = 0;
        return;
      }
      try {
        const height = await hypersyncHeight(chain.chainId);
        floors[chain.chainId] = Math.max(0, height - ACTIVATION_MARGIN_BLOCKS);
      } catch (err) {
        log("warn", "pollerActivationFloor:height_failed", { chainId: chain.chainId, err: String(err) });
        floors[chain.chainId] = 0;
      }
    }),
  );
  log("info", "pollerActivationFloor:resolved", { floors: JSON.stringify(floors) });
  return floors;
}

const POLLER_ACTIVATION_FLOOR: Record<number, number> = isTest
  ? {}
  : await resolveActivationFloors();

/** _gte floor for poller onBlock registrations (0 in tests / on lookup failure). */
export function pollerActivationFloor(chainId: number): number {
  return POLLER_ACTIVATION_FLOOR[chainId] ?? 0;
}

/** onBlock `where` filter for realtime pollers: per-chain stride, plus the
 *  activation floor when one is configured. `_gte` must be omitted when there
 *  is no floor — envio rejects a _gte below the chain start block.
 *  `everyOverride` pins the stride (upstream 42dc840: candidate and status
 *  checks run every block for faster part updates). */
export function pollerBlockFilter(chainId: number, everyOverride?: number): {
  block: { number: { _gte?: number; _every: number } };
} {
  const floor = pollerActivationFloor(chainId);
  const every = everyOverride ?? blockHandlerInterval(chainId);
  return floor > 0
    ? { block: { number: { _gte: floor, _every: every } } }
    : { block: { number: { _every: every } } };
}

/**
 * Resolve the block timestamp in an onBlock handler. envio only passes the
 * block number to onBlock handlers, so this reads the header via the cached
 * getBlockTimestamp effect. Falls back to wall-clock when no RPC is
 * configured — acceptable because every caller runs at realtime, where the
 * head block timestamp is within seconds of now.
 */
export async function blockTimestamp(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  context: any,
  block: { number: number },
): Promise<bigint> {
  const { getBlockTimestamp } = await import("../effects/rpc.js");
  const ts = await context.effect(getBlockTimestamp, {
    blockNumber: block.number,
  });
  return ts == null ? BigInt(Math.floor(Date.now() / 1000)) : BigInt(ts);
}

/**
 * Bounded-scan bucket iterator. envio's getWhere has no LIMIT, so an
 * unbounded predicate ("all pending rows") re-reads entire tables every
 * firing — measured in the tens of thousands of rows during tip drains,
 * enough to OOM a resource-capped hosted Postgres/indexer. Hex-keyed fields
 * (orderUid, params hash) are uniformly distributed, so range-bucketing the
 * first nibble caps each firing's read at ~1/16 of the table with full
 * coverage every 16 firings.
 */
const bucketCounters = new Map<string, number>();

export function nextHexBucket(key: string): { _gte: string; _lt: string } {
  return hexBucket(key, 1);
}

/** The next of 16^digits buckets for `key`, cycling. */
function hexBucket(key: string, digits: 1 | 2): { _gte: string; _lt: string } {
  const count = 16 ** digits;
  const n = (bucketCounters.get(key) ?? 0) % count;
  bucketCounters.set(key, n + 1);
  const lo = "0x" + n.toString(16).padStart(digits, "0");
  // Lexicographic upper bound; for the final bucket "0y" > any "0xf…".
  const hi = n === count - 1 ? "0y" : "0x" + (n + 1).toString(16).padStart(digits, "0");
  return { _gte: lo, _lt: hi };
}

/**
 * A bucket iterator whose width follows the table. While a 1/16 bucket
 * returns more than ADAPTIVE_BUCKET_MAX_ROWS rows (a backlog), it switches to
 * 1/256 buckets, so each firing reads a bounded slice; it switches back once
 * a 1/256 bucket would add up to a small 1/16 one. A quiet table keeps the
 * coarse buckets, and so its short revisit cycle.
 *
 * Call `next()` for the range, then `seen(rows)` with what the read returned.
 */
export const ADAPTIVE_BUCKET_MAX_ROWS = 2_000;
const bucketDigits = new Map<string, 1 | 2>();

export function adaptiveHexBucket(key: string): {
  next: () => { _gte: string; _lt: string };
  seen: (rows: number) => void;
} {
  return {
    next: () => hexBucket(`${key}:${bucketDigits.get(key) ?? 1}`, bucketDigits.get(key) ?? 1),
    seen: (rows) => {
      const digits = bucketDigits.get(key) ?? 1;
      if (digits === 1 && rows > ADAPTIVE_BUCKET_MAX_ROWS) bucketDigits.set(key, 2);
      else if (digits === 2 && rows * 16 < ADAPTIVE_BUCKET_MAX_ROWS / 2) bucketDigits.set(key, 1);
    },
  };
}

/**
 * Wall-clock pacing for realtime pollers.
 *
 * Envio runs a batch's block handlers one after another and commits every
 * chain only when the batch ends. A poller that costs more than its block
 * cadence therefore holds back all chains: Base fires every 30 blocks (~6s
 * at 200ms blocks), and an orderbook-bound firing can take 5s or more. After
 * a pause it also replays one firing per missed interval. Pollers read
 * current state, so a skipped firing loses nothing. Each one runs only once
 * POLLER_LOOP_SHARE_INVERSE times its last duration has passed since that
 * run ended on the same chain, which caps it at about a quarter of the loop.
 * Cheap firings (milliseconds) are never skipped.
 *
 * The preload pass is skipped too: these handlers' effects are paced HTTP
 * and RPC calls, and preload runs every firing in the batch at once, which
 * would spend that budget on firings the gate then skips.
 */
const POLLER_LOOP_SHARE_INVERSE = 4;
const pollerRuns = new Map<string, { endedAt: number; tookMs: number }>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PollerArgs = { block: { number: number }; context: any };

export function paced(
  name: string,
  handler: (args: PollerArgs) => Promise<void>,
): (args: PollerArgs) => Promise<void> {
  return async (args) => {
    if (args.context.isPreload) return;
    const key = `${name}:${args.context.chain.id}`;
    const last = pollerRuns.get(key);
    const startedAt = Date.now();
    if (last && startedAt - last.endedAt < (POLLER_LOOP_SHARE_INVERSE - 1) * last.tookMs) return;
    try {
      await handler(args);
    } finally {
      const endedAt = Date.now();
      pollerRuns.set(key, { endedAt, tookMs: endedAt - startedAt });
    }
  };
}
