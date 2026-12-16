import { describe, it, expect, vi } from "vitest";

import { RatePacer, estimateTokenCount } from "../src/infrastructure/assessment/rate-pacer.js";

// The pacer that keeps a fairness/hallucination assessment within the
// model's quota: request pacing, and token pacing when a token budget is set.
describe("RatePacer", () => {
  it("estimateTokenCount grows with prompt length and always includes the completion budget", () => {
    const empty = estimateTokenCount("", 800);
    const short = estimateTokenCount("Is this claim true?", 800);
    const long = estimateTokenCount("a".repeat(2000), 800);
    // Even an empty prompt still costs the model's own reply budget.
    expect(empty).toBeGreaterThan(0);
    expect(short).toBeGreaterThan(empty);
    expect(long).toBeGreaterThan(short);
  });

  it("with no tpmLimit configured, acquire() never blocks on token volume, however large the estimate", async () => {
    const pacer = new RatePacer(0);
    const start = Date.now();
    await pacer.acquire(10_000_000);
    await pacer.acquire(10_000_000);
    expect(Date.now() - start).toBeLessThan(200);
  });

  it("paces dispatches to the configured RPM interval", async () => {
    vi.useFakeTimers();
    try {
      const pacer = new RatePacer(120); // one dispatch per 500 ms
      await pacer.acquire();
      let secondResolved = false;
      const second = pacer.acquire().then(() => {
        secondResolved = true;
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(secondResolved).toBe(false);
      await vi.advanceTimersByTimeAsync(300);
      await second;
      expect(secondResolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks once the rolling 60s token budget is exhausted, and releases once the window ages out", async () => {
    vi.useFakeTimers();
    try {
      const pacer = new RatePacer(0, 1000); // no RPM pacing, 1000 TPM
      await pacer.acquire(600); // within budget: 600/1000 used
      let secondResolved = false;
      const second = pacer.acquire(600).then(() => {
        // 600 + 600 = 1200 > 1000 — must wait for the first entry to age out.
        secondResolved = true;
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(secondResolved).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      await second;
      expect(secondResolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never deadlocks when a single request's own estimate exceeds the entire TPM budget", async () => {
    const pacer = new RatePacer(0, 100);
    await expect(pacer.acquire(5000)).resolves.toBeUndefined();
  });
});
