import { describe, expect, it } from "vitest";

import {
  BASELINE_CONTROL_PROFILE,
  evaluateBusinessCaseDecision,
  evaluateProductionReadiness,
  missingBusinessCaseParts,
  requiresDatasetLineage
} from "../src/domain/mrmf/policy/index.js";

// RBI MRMF lifecycle gate rules (F12). The ledger paths are in
// mrmf-lifecycle-gates.postgres.test.ts and mrmf-admission.postgres.test.ts.

const now = new Date("2026-10-19T00:00:00.000Z");
const ready = {
  ownerUserId: "owner-1",
  developerUserId: "dev-1",
  rollbackPlan: { procedure: "Route traffic back to the previous release." },
  requireExercisedContinuityPlan: true,
  continuityExerciseMaxAgeDays:
    BASELINE_CONTROL_PROFILE.continuityExerciseMaxAgeDays,
  continuityPlans: [
    {
      status: "APPROVED",
      hasFallback: true,
      exercises: [
        {
          exercisedAt: new Date("2026-06-01T00:00:00.000Z"),
          objectivesMet: true
        }
      ]
    }
  ],
  now
};

describe("lifecycle gate rules", () => {
  it("§26: a business case needs every part, and a decider other than its proposer", () => {
    expect(
      missingBusinessCaseParts({ rationale: "Why", objectives: " " })
    ).toEqual([
      "objectives",
      "scope",
      "alternativesConsidered",
      "costBenefit",
      "fairnessEthicsAssessment"
    ]);
    expect(evaluateBusinessCaseDecision("owner-1", " OWNER-1 ")).toEqual([
      "the proposer cannot decide their own business case"
    ]);
    expect(evaluateBusinessCaseDecision("owner-1", "Unassigned")).toEqual([
      "the decision must be taken by an identified user"
    ]);
    expect(evaluateBusinessCaseDecision("owner-1", "rmcb-1")).toEqual([]);
  });

  it("§28: dataset lineage is required for the profile's trained model types only", () => {
    const trained = BASELINE_CONTROL_PROFILE.datasetLineageModelTypes;
    expect(requiresDatasetLineage("ML", trained)).toBe(true);
    expect(requiresDatasetLineage("FOUNDATION_MODEL", trained)).toBe(true);
    for (const untrained of ["RULES", "SCORECARD", "SPREADSHEET"])
      expect(requiresDatasetLineage(untrained, trained)).toBe(false);
  });

  it("§§21-22, 36, 43: production readiness needs real parties, a rollback plan and, where required, a recent successful exercise", () => {
    expect(evaluateProductionReadiness(ready)).toEqual([]);
    expect(
      evaluateProductionReadiness({
        ...ready,
        ownerUserId: "Unassigned",
        developerUserId: null
      })
    ).toEqual([
      "the model's owner is not recorded (§21)",
      "the model's developer is not recorded (§21)"
    ]);
    expect(
      evaluateProductionReadiness({
        ...ready,
        rollbackPlan: { procedure: " " }
      })
    ).toEqual(["the release has no rollback plan (§36)"]);
    const stale = {
      exercisedAt: new Date("2025-01-01T00:00:00.000Z"),
      objectivesMet: true
    };
    const failed = {
      exercisedAt: new Date("2026-09-01T00:00:00.000Z"),
      objectivesMet: false
    };
    for (const plans of [
      [{ status: "APPROVED", hasFallback: true, exercises: [stale] }],
      [{ status: "APPROVED", hasFallback: true, exercises: [failed] }],
      [
        {
          status: "DRAFT",
          hasFallback: true,
          exercises: ready.continuityPlans[0]!.exercises
        }
      ],
      [
        {
          status: "APPROVED",
          hasFallback: false,
          exercises: ready.continuityPlans[0]!.exercises
        }
      ]
    ]) {
      expect(
        evaluateProductionReadiness({ ...ready, continuityPlans: plans }).join()
      ).toMatch(/continuity plan/u);
    }
    expect(
      evaluateProductionReadiness({
        ...ready,
        requireExercisedContinuityPlan: false,
        continuityPlans: []
      })
    ).toEqual([]);
  });

  it("the baseline requires an exercised continuity plan for HIGH and CRITICAL only", () => {
    const tiers = BASELINE_CONTROL_PROFILE.byTier;
    expect(
      [tiers.LOW, tiers.MEDIUM, tiers.HIGH, tiers.CRITICAL].map(
        (controls) => controls.requireExercisedContinuityPlan
      )
    ).toEqual([false, false, true, true]);
  });
});
