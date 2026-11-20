import { describe, expect, it } from "vitest";
import type { PrecomputedOrder } from "../helpers/uidPrecompute.js";
import { chunkIsFinal, partHasStarted } from "./precomputeStatuses.js";

const NOW = 1_800_000_000;
const WINDOW = 1_200;

const part = (uid: string, validTo: number, validAfter: number | null = null): PrecomputedOrder => ({
  orderUid: uid,
  validTo,
  sellAmount: "1",
  buyAmount: "1",
  feeAmount: "0",
  possibleValidAfterTimestamp: validAfter,
});
const found = (uid: string, status: string) => ({
  uid, status, executedSellAmount: null, executedBuyAmount: null, executedFee: null,
});

describe("partHasStarted", () => {
  it("treats a part as askable from its validity start", () => {
    expect(partHasStarted(part("a", NOW + 10, NOW), NOW)).toBe(true);
    expect(partHasStarted(part("a", NOW + 10, NOW + 1), NOW)).toBe(false);
    expect(partHasStarted(part("a", NOW + 10, null), NOW)).toBe(true);
  });
});

describe("chunkIsFinal", () => {
  const old = NOW - WINDOW - 1;

  it("caches a chunk of settled, expired and never-posted parts past the reorg window", () => {
    const parts = [part("a", old), part("b", old), part("c", old)];
    const result = { orders: [found("a", "fulfilled"), found("b", "expired")], unanswered: [] };
    expect(chunkIsFinal(parts, result, NOW, WINDOW)).toBe(true);
  });

  it("does not cache when a request went unanswered", () => {
    expect(chunkIsFinal([part("a", old)], { orders: [], unanswered: ["a"] }, NOW, WINDOW)).toBe(false);
  });

  it("does not cache while a part is inside the reorg window or still running", () => {
    const recent = NOW - WINDOW + 1;
    expect(chunkIsFinal([part("a", recent)], { orders: [found("a", "fulfilled")], unanswered: [] }, NOW, WINDOW)).toBe(false);
    expect(chunkIsFinal([part("a", NOW + 60)], { orders: [], unanswered: [] }, NOW, WINDOW)).toBe(false);
  });

  it("does not cache a non-terminal status", () => {
    expect(chunkIsFinal([part("a", old)], { orders: [found("a", "open")], unanswered: [] }, NOW, WINDOW)).toBe(false);
  });
});
