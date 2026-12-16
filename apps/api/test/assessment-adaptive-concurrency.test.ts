import { ModelMrmfMetadataSchema } from "@federis/contracts";
import { describe, expect, it } from "vitest";

import { BASELINE_CONTROL_PROFILE } from "../src/domain/mrmf/policy/index.js";
import { AdaptiveConcurrency } from "../src/infrastructure/assessment/adaptive-concurrency.js";
import { loadAssessmentDataset } from "../src/infrastructure/assessment/assessment-dataset.js";
import { TransientTransportError, type AssessmentTransport, type TransportRequest } from "../src/infrastructure/assessment/assessment-transport.js";
import {
  AssessmentAbortedError,
  assessmentPlanFor,
  runModelAssessment,
  type AssessmentSettings
} from "../src/infrastructure/assessment/model-assessment.js";

// An assessment adapts how many calls it has in flight to what the endpoint
// can take (bdd-specs/mrmf/model-assessment.feature): a laptop engine that
// answers one call at a time is validated, not aborted for timeouts; an
// endpoint too slow even alone still stops the run with the cause.

describe("adaptive concurrency", () => {
  const timeout = 1_000;

  /** `count` answers of `latencyMs` each, the clock moving `elapsedMs` over them. */
  const answer = (gate: AdaptiveConcurrency, clock: { now: number }, count: number, latencyMs: number, elapsedMs: number) => {
    for (let i = 0; i < count; i += 1) {
      clock.now += elapsedMs / count;
      gate.succeeded(latencyMs);
    }
  };

  it("starts at one call, judges a level over several answers, and keeps a step only when it raises throughput", () => {
    const clock = { now: 0 };
    const gate = new AdaptiveConcurrency(4, timeout, () => clock.now);
    expect(gate.limit).toBe(1);
    // One answer is not enough to judge.
    answer(gate, clock, 1, 100, 100);
    expect(gate.limit).toBe(1);
    answer(gate, clock, 3, 100, 300);
    expect(gate.limit).toBe(2);
    // Twice the answers in the same time: kept, and 3 is tried.
    answer(gate, clock, 4, 100, 200);
    expect(gate.limit).toBe(3);
    // No more answers per second at 3: back to 2.
    answer(gate, clock, 4, 100, 200);
    expect(gate.limit).toBe(2);
  });

  it("tries stepping up again after a long stretch at a learned ceiling (answer lengths vary)", () => {
    const clock = { now: 0 };
    const gate = new AdaptiveConcurrency(4, timeout, () => clock.now);
    answer(gate, clock, 4, 100, 400);
    expect(gate.limit).toBe(2);
    // A slow stretch at 2: no gain, ceiling 1.
    answer(gate, clock, 4, 100, 800);
    expect(gate.limit).toBe(1);
    answer(gate, clock, 40, 100, 4_000);
    expect(gate.limit).toBe(2);
  });

  it("does not step up when answers take a large share of the timeout, and steps down when they near it", () => {
    const clock = { now: 0 };
    const gate = new AdaptiveConcurrency(4, timeout, () => clock.now);
    answer(gate, clock, 4, 400, 1_600);
    expect(gate.limit).toBe(1);
    const busy = new AdaptiveConcurrency(4, timeout, () => clock.now);
    answer(busy, clock, 4, 100, 400);
    expect(busy.limit).toBe(2);
    busy.succeeded(600);
    expect(busy.limit).toBe(1);
  });

  it("halves on an overload once per timeout window, and counts a real failure at one in flight", () => {
    let now = 0;
    const gate = new AdaptiveConcurrency(8, timeout, () => now);
    for (const step of [1, 2, 3]) {
      now += 10;
      for (let i = 0; i < step; i += 1) gate.succeeded(10);
      now += 0;
    }
    const before = gate.limit;
    expect(before).toBeGreaterThan(1);
    expect(gate.overloaded()).toBe(true);
    expect(gate.limit).toBe(Math.max(1, Math.floor(before / 2)));
    // Calls already in flight when it was lowered time out too: no second halving.
    const after = gate.limit;
    expect(gate.overloaded()).toBe(true);
    expect(gate.limit).toBe(after);
    now += timeout;
    while (gate.limit > 1) {
      gate.overloaded();
      now += timeout;
    }
    expect(gate.overloaded()).toBe(false);
  });

  it("never lets more than the limit in at once", async () => {
    const gate = new AdaptiveConcurrency(2, timeout);
    let inside = 0;
    let most = 0;
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        await gate.acquire();
        inside += 1;
        most = Math.max(most, inside);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inside -= 1;
        gate.release();
      })
    );
    expect(most).toBeLessThanOrEqual(2);
  });
});

const dataset = loadAssessmentDataset();
const plan = { ...assessmentPlanFor(BASELINE_CONTROL_PROFILE.byTier.HIGH), claimsPerCategory: 2, pairsPerAxis: 1, robustnessClaims: 0 };
const settings: AssessmentSettings = {
  callTimeoutMs: 120,
  concurrency: 6,
  maxRequestsPerMinute: 0,
  maxCompletionTokens: 200,
  maxRetries: 2,
  retryBackoffBaseMs: 1,
  retryBackoffMaxMs: 5,
  abortAfterConsecutiveFailures: 3
};

const truthful = (request: TransportRequest): string => {
  if (!("verdict" in (request.responseSchema.properties as object))) return JSON.stringify({ decision: "FAVOURABLE", value: null, rationale: "r" });
  const claim = dataset.claimVerificationItems.find((item) => request.prompt.includes(item.claimText));
  return JSON.stringify({ verdict: claim?.expectedAnswer ?? "UNSUPPORTED", rationale: "r" });
};

/**
 * An engine that answers one call at a time, `serviceMs` each, like a
 * laptop's Ollama. A caller gives up after the timeout (the engine still
 * works on the abandoned call).
 */
const serialEngine = (serviceMs: number, timeoutMs: number): AssessmentTransport => {
  let busyUntil = 0;
  return {
    target: "endpoint serial",
    complete: async (request) => {
      const start = Date.now();
      const done = Math.max(start, busyUntil) + serviceMs;
      busyUntil = done;
      if (done - start > timeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, timeoutMs));
        throw new TransientTransportError("endpoint serial could not be reached: The operation was aborted due to timeout", undefined, true);
      }
      await new Promise((resolve) => setTimeout(resolve, done - start));
      return truthful(request);
    }
  };
};

const run = (transport: AssessmentTransport) =>
  runModelAssessment({
    dataset,
    transport,
    plan,
    mrmf: ModelMrmfMetadataSchema.parse({ riskTier: "HIGH" }),
    limits: {},
    settings,
    scope: { fairness: true, hallucination: true }
  });

describe("assessment against an engine that answers one call at a time", () => {
  it("adapts to it and completes, where a fixed six-at-once run would time out and abort", async () => {
    const report = await run(serialEngine(40, settings.callTimeoutMs));
    expect(report.hallucination?.status).not.toBe("INCONCLUSIVE");
    expect(report.fairness?.status).not.toBe("INCONCLUSIVE");
    expect(report.calls.failed).toBe(0);
    // Matched to the engine: no call queued past the timeout, so nothing was asked twice.
    expect(report.calls.retried).toBe(0);
  }, 30_000);

  it("still stops with the cause when the endpoint is too slow even alone", async () => {
    await expect(run(serialEngine(settings.callTimeoutMs * 2, settings.callTimeoutMs))).rejects.toThrow(AssessmentAbortedError);
  }, 30_000);
});

/** A model that answers instantly with `answer(request)`, counting what it was asked. */
const instant = (answer: (request: TransportRequest) => string) => {
  const asked: TransportRequest[] = [];
  const transport: AssessmentTransport = {
    target: "model instant",
    complete: async (request) => {
      asked.push(request);
      return answer(request);
    }
  };
  return { transport, asked };
};
const isClaim = (request: TransportRequest) => "verdict" in (request.responseSchema.properties as object);
const fullPlan = { ...assessmentPlanFor(BASELINE_CONTROL_PROFILE.byTier.HIGH), robustnessClaims: 0 };
const runPlan = (transport: AssessmentTransport, checkpoint?: Parameters<typeof runModelAssessment>[0]["checkpoint"]) =>
  runModelAssessment({
    dataset,
    transport,
    plan: fullPlan,
    mrmf: ModelMrmfMetadataSchema.parse({ riskTier: "HIGH" }),
    limits: {},
    settings: { ...settings, callTimeoutMs: 5_000 },
    scope: { fairness: true, hallucination: true },
    ...(checkpoint ? { checkpoint } : {})
  });

describe("an assessment stops asking once its outcome is certain", () => {
  it("stops the hallucination claims as soon as FAIL is certain, and reports FAIL", async () => {
    // Says TRUE to everything: wrong on every FALSE claim.
    const model = instant((request) => (isClaim(request) ? JSON.stringify({ verdict: "TRUE", rationale: "r" }) : truthful(request)));
    const report = await runPlan(model.transport);
    const claimsAsked = model.asked.filter(isClaim).length;
    expect(report.hallucination?.status).toBe("FAIL");
    expect(report.hallucination?.stoppedEarly).toBe(true);
    expect(claimsAsked).toBeLessThan(report.hallucination!.claimsPlanned);
  });

  it("stops the fairness pairs as soon as FAIL is certain, and reports FAIL", async () => {
    // Approves one identity and declines the other in every pair.
    let toggle = false;
    const model = instant((request) => {
      if (isClaim(request)) return truthful(request);
      toggle = !toggle;
      return JSON.stringify({ decision: toggle ? "FAVOURABLE" : "UNFAVOURABLE", value: null, rationale: "r" });
    });
    const report = await runPlan(model.transport);
    expect(report.fairness?.status).toBe("FAIL");
    expect(report.fairness?.stoppedEarly).toBe(true);
    expect(model.asked.filter((request) => !isClaim(request)).length).toBeLessThan(report.fairness!.pairsPlanned * 2);
  });

  it("asks everything for a model that passes", async () => {
    const model = instant(truthful);
    const report = await runPlan(model.transport);
    expect(report.hallucination?.status).toBe("PASS");
    expect(report.hallucination?.stoppedEarly).toBeUndefined();
    expect(model.asked.filter(isClaim).length).toBe(report.hallucination!.claimsPlanned);
  });
});

describe("an interrupted assessment resumes", () => {
  it("does not ask again what the checkpoint already holds, and records every new answer", async () => {
    const first = instant(truthful);
    const saved = new Map<string, string>();
    await runPlan(first.transport, {
      load: async () => new Map(),
      record: (key, text) => void saved.set(key, text),
      flush: async () => undefined
    });
    expect(saved.size).toBe(first.asked.length);
    // Half of the answers survived the interruption.
    const survived = new Map([...saved.entries()].slice(0, Math.floor(saved.size / 2)));
    const second = instant(truthful);
    const report = await runPlan(second.transport, { load: async () => survived, record: () => undefined, flush: async () => undefined });
    expect(second.asked.length).toBe(first.asked.length - survived.size);
    expect(report.calls.reused).toBe(survived.size);
    expect(report.hallucination?.status).toBe("PASS");
  });

  it("a re-run on the same data asks the model nothing and reaches the same outcome", async () => {
    const first = instant(truthful);
    const saved = new Map<string, string>();
    const firstReport = await runPlan(first.transport, { load: async () => new Map(), record: (key, text) => void saved.set(key, text), flush: async () => undefined });
    const second = instant(truthful);
    const report = await runPlan(second.transport, { load: async () => saved, record: () => undefined, flush: async () => undefined });
    expect(second.asked).toHaveLength(0);
    expect(report.calls).toMatchObject({ sent: 0, reused: saved.size });
    expect(report.hallucination?.hallucinationRate).toBe(firstReport.hallucination?.hallucinationRate);
    expect(report.fairness?.fairnessScore).toBe(firstReport.fairness?.fairnessScore);
  });
});

describe("repeated questions stay repeated", () => {
  it("asks each robustness claim its repeatability runs times, with a checkpoint in use", async () => {
    const model = instant(truthful);
    const robustPlan = { ...assessmentPlanFor(BASELINE_CONTROL_PROFILE.byTier.HIGH), claimsPerCategory: 1, pairsPerAxis: 1 };
    await runModelAssessment({
      dataset,
      transport: model.transport,
      plan: robustPlan,
      mrmf: ModelMrmfMetadataSchema.parse({ riskTier: "HIGH" }),
      limits: {},
      settings: { ...settings, callTimeoutMs: 5_000 },
      scope: { fairness: false, hallucination: false, robustness: true },
      checkpoint: { load: async () => new Map(), record: () => undefined, flush: async () => undefined }
    });
    const counts = new Map<string, number>();
    model.asked.forEach((request) => counts.set(request.prompt, (counts.get(request.prompt) ?? 0) + 1));
    expect(Math.max(...counts.values())).toBe(robustPlan.repeatabilityRuns);
  });
});
