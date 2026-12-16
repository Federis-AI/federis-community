import {
  ModelMrmfMetadataSchema,
  type ApprovedModelRecord
} from "@federis/contracts";
import { describe, expect, it } from "vitest";

import {
  BASELINE_CONTROL_PROFILE,
  enterpriseAppetiteOf,
  evaluateEnterpriseRisk,
  evaluateGrievanceTransition,
  isSystemicTrend,
  resolveControlProfile
} from "../src/domain/mrmf/policy/index.js";
import { CachedResponseReviewGate } from "../src/infrastructure/response-review-gate.js";
import { evaluateModelDeploymentEligibility } from "../src/infrastructure/model-governance.js";

// RBI MRMF §§11-12, 25, 54, 59-63 (F12): enterprise appetite, grievance
// handling, output sampling and the robustness control.
// BDD: bdd-specs/mrmf/human-oversight.feature, bdd-specs/mrmf/evidence-and-reporting.feature.

describe("enterprise risk against the published appetite (§§11-12)", () => {
  const exposure = {
    modelsByTier: { LOW: 4, MEDIUM: 3, HIGH: 2, CRITICAL: 1 },
    modelsPerProvider: [{ key: "provider:azure-openai", models: 5 }],
    modelsPerDependency: [{ key: "dataset:bureau-feed", models: 2 }]
  };

  it("reports utilisation against each limit the appetite sets, and breaches above it", () => {
    const appetite = enterpriseAppetiteOf({
      maxModelsByTier: { HIGH: 2, CRITICAL: 0 },
      maxModelsPerProvider: 4,
      unrelatedKey: "kept"
    });
    const utilisation = evaluateEnterpriseRisk(exposure, appetite);
    const of = (metric: string, subject: string) =>
      utilisation.find(
        (entry) => entry.metric === metric && entry.subject === subject
      )!;
    expect(of("MODELS_BY_TIER", "HIGH")).toMatchObject({
      observed: 2,
      limit: 2,
      utilisation: 1,
      breached: false
    });
    expect(of("MODELS_BY_TIER", "CRITICAL")).toMatchObject({
      observed: 1,
      limit: 0,
      breached: true
    });
    expect(of("MODELS_PER_PROVIDER", "provider:azure-openai")).toMatchObject({
      observed: 5,
      limit: 4,
      utilisation: 1.25,
      breached: true
    });
    // A limit the appetite does not set is reported, never enforced.
    expect(of("MODELS_PER_DEPENDENCY", "dataset:bureau-feed")).toMatchObject({
      limit: null,
      utilisation: null,
      breached: false
    });
  });

  it("an appetite with no enterprise limits (or malformed ones) enforces nothing", () => {
    expect(
      evaluateEnterpriseRisk(
        exposure,
        enterpriseAppetiteOf({ maxModelsPerProvider: "many" })
      ).some((entry) => entry.breached)
    ).toBe(false);
    expect(
      evaluateEnterpriseRisk(exposure, enterpriseAppetiteOf(null)).every(
        (entry) => entry.limit === null
      )
    ).toBe(true);
  });
});

describe("grievance handling (§25)", () => {
  it("investigates, records a remedy, then resolves and closes", () => {
    expect(evaluateGrievanceTransition("OPEN", "UNDER_REVIEW", {})).toEqual([]);
    expect(
      evaluateGrievanceTransition("UNDER_REVIEW", "INVESTIGATING", {})
    ).toEqual([]);
    expect(
      evaluateGrievanceTransition("INVESTIGATING", "REMEDY_APPLIED", {})
    ).toEqual(["record the remedy applied"]);
    expect(
      evaluateGrievanceTransition("INVESTIGATING", "REMEDY_APPLIED", {
        remedy: "Decision re-made by a human."
      })
    ).toEqual([]);
    expect(
      evaluateGrievanceTransition("REMEDY_APPLIED", "RESOLVED", {})
    ).toEqual(["record the resolution"]);
    expect(
      evaluateGrievanceTransition("RESOLVED", "CLOSED", {
        resolution: "Customer informed."
      })
    ).toEqual([]);
  });

  it("refuses skipping or reopening a closed grievance", () => {
    expect(
      evaluateGrievanceTransition("OPEN", "CLOSED", { resolution: "x" })
    ).toEqual(["a OPEN grievance cannot move to CLOSED"]);
    expect(
      evaluateGrievanceTransition("CLOSED", "INVESTIGATING", {})
    ).toHaveLength(1);
  });

  it("flags a systemic trend at the profile's threshold", () => {
    const policy = BASELINE_CONTROL_PROFILE.grievance;
    expect(isSystemicTrend(policy.systemicTrendThreshold - 1, policy)).toBe(
      false
    );
    expect(isSystemicTrend(policy.systemicTrendThreshold, policy)).toBe(true);
  });
});

describe("output review sampling (§§60-61)", () => {
  const input = {
    modelId: "m",
    catalogModelId: "c",
    tier: "HIGH" as const,
    requestId: "r",
    requesterId: "u",
    answer: "a",
    confidence: 0.9,
    reason: "sample",
    slaHours: 4
  };
  const gate = (random: number, sampled: string[]) =>
    new CachedResponseReviewGate(
      {
        oversightFor: async () => null,
        hold: async () => {
          throw new Error("unused");
        },
        sample: async (_tenant, sampleInput) => {
          sampled.push(sampleInput.requestId);
          return { id: "s" };
        }
      },
      1_000,
      Date.now,
      () => random
    );

  it("samples with the tier's probability, never at rate zero", async () => {
    const sampled: string[] = [];
    expect(await gate(0.04, sampled).sample("t", input, 0.05)).toBe(true);
    expect(await gate(0.06, sampled).sample("t", input, 0.05)).toBe(false);
    expect(await gate(0, sampled).sample("t", input, 0)).toBe(false);
    expect(sampled).toEqual(["r"]);
  });

  it("the baseline samples HIGH and CRITICAL answers only", () => {
    const tiers = BASELINE_CONTROL_PROFILE.byTier;
    expect(tiers.LOW.outputReviewSamplingRate).toBe(0);
    expect(tiers.MEDIUM.outputReviewSamplingRate).toBe(0);
    expect(tiers.HIGH.outputReviewSamplingRate).toBeGreaterThan(0);
    expect(tiers.CRITICAL.outputReviewSamplingRate).toBeGreaterThan(
      tiers.HIGH.outputReviewSamplingRate
    );
  });
});

describe("robustness assurance control (§54)", () => {
  const model = (mrmf: Record<string, unknown>): ApprovedModelRecord => ({
    id: "m-1",
    displayName: "m",
    status: "APPROVED",
    runtimeTarget: "vllm",
    providerModelId: "org/m",
    tensorParallelSize: 1,
    pipelineParallelSize: 1,
    minClearance: "SECRET",
    approvedBy: "a",
    approvedAt: "2026-10-01T00:00:00.000Z",
    accessScope: "RESTRICTED",
    notes: [],
    mrmf: ModelMrmfMetadataSchema.parse({
      lifecycleState: "ACTIVE",
      riskTier: "LOW",
      materiality: "LOW",
      complexity: "LOW",
      autonomy: "LOW",
      businessOwner: "o",
      modelDeveloper: "d",
      ...mrmf
    })
  });
  const strict = resolveControlProfile({
    byTier: { LOW: { robustness: "REQUIRE_PASS" } }
  });
  const eligible = (mrmf: Record<string, unknown>, profile = strict) =>
    evaluateModelDeploymentEligibility(model(mrmf), undefined, {
      gateMode: "enforce",
      profile
    }).eligible;

  it("is informational in the baseline, so an unmeasured model is not blocked", () => {
    expect(eligible({}, resolveControlProfile())).toBe(true);
  });

  it("where the profile requires it, both rates must reach robustnessMinimumRate", () => {
    const minimum = strict.byTier.LOW.robustnessMinimumRate;
    expect(eligible({})).toBe(false);
    expect(
      eligible({
        repeatabilityScore: minimum,
        perturbationStabilityScore: minimum
      })
    ).toBe(true);
    expect(
      eligible({
        repeatabilityScore: 1,
        perturbationStabilityScore: minimum - 0.1
      })
    ).toBe(false);
  });

  it("does not apply to a model the assessments cannot measure", () => {
    const embedder = evaluateModelDeploymentEligibility(
      { ...model({}), task: "embed", outputModalities: [] },
      undefined,
      { gateMode: "enforce", profile: strict }
    );
    expect(
      embedder.reasons.some((reason) => reason.includes("robustness"))
    ).toBe(false);
  });
});
