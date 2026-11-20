/**
 * Request pacing for api.cow.fi, shared by every chain.
 *
 * The API documents ~100 requests/minute per IP per read endpoint and answers a
 * burst with 429 and a 30s Retry-After. Envio's effect rateLimit can't enforce
 * that: with disable_default_cross_chain it counts effect calls per chain, and
 * one call can send several requests (by_uids sends one per 100 UIDs). So the
 * requests themselves are paced here, one lane per endpoint.
 *
 * A request that can't start within maxWaitMs is refused rather than queued.
 * Block handlers await these calls, and envio commits no chain's batch until
 * they return, so a long queue stalls indexing everywhere. Callers already
 * treat a refused request as a partial result and retry on a later block.
 *
 * Backlog work (history drains, precompute) passes a shorter wait, so it only
 * books slots near the front of the lane. Live work can always book the rest,
 * and a deep backlog never starves the status updates users are waiting on.
 *
 * The real limit is lower than documented in practice: measured, both
 * endpoints answer 429 while the two lanes together send ~120/minute, and a
 * hosted deployment may share its egress IP with other callers. Each 429
 * holds the lane for 30s, so the pacer adapts instead of trusting the
 * configured rate: a 429 slows the lane by a quarter (to at most 4x the
 * configured interval), and every PACER_EASE_EVERY_MS without one speeds it
 * back up by 5%, down to the configured interval.
 */
export const PACER_SLOWDOWN = 1.25;
export const PACER_MAX_SLOWDOWN = 4;
export const PACER_EASE_AFTER_MS = 60_000;
export const PACER_EASE_EVERY_MS = 10_000;

export class RequestPacer {
  private nextAt = 0;
  private blockedUntil = 0;
  private interval: number;
  private lastPenaltyAt = -Infinity;
  private lastEaseAt = -Infinity;

  constructor(
    private readonly baseIntervalMs: number,
    private readonly maxWaitMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.interval = baseIntervalMs;
  }

  /** Current spacing between requests (ms). */
  get intervalMs(): number {
    return this.interval;
  }

  /** Reserve the next request slot. Returns how long to wait before sending,
   *  or null if that wait would exceed maxWaitMs (nothing is reserved).
   *  `maxWaitMs` may be lowered per call; it never exceeds the lane's. */
  reserve(maxWaitMs = this.maxWaitMs): number | null {
    const now = this.now();
    this.ease(now);
    const start = Math.max(now, this.nextAt, this.blockedUntil);
    const wait = start - now;
    if (wait > Math.min(maxWaitMs, this.maxWaitMs)) return null;
    this.nextAt = start + this.interval;
    return wait;
  }

  /** The API sent 429: hold every request on this lane until the penalty
   *  ends, and slow the lane down. */
  block(ms: number): void {
    const now = this.now();
    this.blockedUntil = Math.max(this.blockedUntil, now + ms);
    // One slowdown per penalty: requests already in flight when the first 429
    // landed report theirs too, and shouldn't compound it.
    if (now >= this.lastPenaltyAt + ms) {
      this.interval = Math.min(this.interval * PACER_SLOWDOWN, this.baseIntervalMs * PACER_MAX_SLOWDOWN);
    }
    this.lastPenaltyAt = now;
  }

  private ease(now: number): void {
    if (this.interval <= this.baseIntervalMs) return;
    if (now - this.lastPenaltyAt < PACER_EASE_AFTER_MS || now - this.lastEaseAt < PACER_EASE_EVERY_MS) return;
    this.interval = Math.max(this.baseIntervalMs, this.interval * 0.95);
    this.lastEaseAt = now;
  }
}
