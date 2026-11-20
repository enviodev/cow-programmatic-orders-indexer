import { describe, expect, it } from "vitest";
import { RequestPacer } from "./pacer.js";

function pacerAt(intervalMs: number, maxWaitMs: number) {
  const clock = { t: 1_000_000 };
  return { clock, pacer: new RequestPacer(intervalMs, maxWaitMs, () => clock.t) };
}

describe("RequestPacer", () => {
  it("spaces requests by the interval", () => {
    const { pacer } = pacerAt(750, 4_000);
    expect(pacer.reserve()).toBe(0);
    expect(pacer.reserve()).toBe(750);
    expect(pacer.reserve()).toBe(1_500);
  });

  it("refuses a request that would wait past maxWait, without reserving", () => {
    const { pacer } = pacerAt(1_000, 2_000);
    expect([pacer.reserve(), pacer.reserve(), pacer.reserve()]).toEqual([0, 1_000, 2_000]);
    expect(pacer.reserve()).toBeNull();
    expect(pacer.reserve()).toBeNull();
  });

  it("lets a shorter per-call wait leave the rest of the lane to others", () => {
    const { pacer } = pacerAt(1_000, 4_000);
    expect([pacer.reserve(2_000), pacer.reserve(2_000), pacer.reserve(2_000)]).toEqual([0, 1_000, 2_000]);
    expect(pacer.reserve(2_000)).toBeNull(); // backlog stops at the halfway mark
    expect(pacer.reserve()).toBe(3_000); // live work still gets a slot
    expect(pacer.reserve(10_000)).toBe(4_000); // a per-call wait never exceeds the lane's
  });

  it("frees slots as time passes", () => {
    const { clock, pacer } = pacerAt(1_000, 0);
    expect(pacer.reserve()).toBe(0);
    expect(pacer.reserve()).toBeNull();
    clock.t += 1_000;
    expect(pacer.reserve()).toBe(0);
  });

  it("holds the lane for a 429 penalty, then sends a quarter slower", () => {
    const { clock, pacer } = pacerAt(800, 4_000);
    pacer.block(30_000);
    expect(pacer.reserve()).toBeNull();
    clock.t += 27_000;
    expect(pacer.reserve()).toBe(3_000);
    clock.t += 3_000;
    expect(pacer.reserve()).toBe(1_000);
  });

  it("slows once per penalty, caps the slowdown, and eases back after a quiet minute", () => {
    const { clock, pacer } = pacerAt(1_000, 4_000);
    pacer.block(30_000);
    pacer.block(30_000); // another in-flight request reporting the same penalty
    expect(pacer.intervalMs).toBe(1_250);
    for (let i = 0; i < 10; i++) {
      clock.t += 30_000;
      pacer.block(30_000);
    }
    expect(pacer.intervalMs).toBe(4_000);

    clock.t += 30_000 + 60_000; // penalty over, then a quiet minute
    pacer.reserve();
    expect(pacer.intervalMs).toBe(3_800);
    pacer.reserve(); // eases at most every 10s
    expect(pacer.intervalMs).toBe(3_800);
    for (let i = 0; i < 100; i++) {
      clock.t += 10_000;
      pacer.reserve();
    }
    expect(pacer.intervalMs).toBe(1_000); // never faster than configured
  });

  it("never shortens an existing penalty", () => {
    const { clock, pacer } = pacerAt(0, 0);
    pacer.block(30_000);
    pacer.block(1_000);
    clock.t += 29_000;
    expect(pacer.reserve()).toBeNull();
    clock.t += 1_000;
    expect(pacer.reserve()).toBe(0);
  });
});
