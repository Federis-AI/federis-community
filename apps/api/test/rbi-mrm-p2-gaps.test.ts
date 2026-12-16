import { describe, expect, it } from "vitest";

import { passedPreProductionValidation } from "./helpers/pre-production.js";
import { BASELINE_CONTROL_PROFILE } from "../src/domain/mrmf/policy/index.js";
import { ModelMrmfMetadataSchema } from "@federis/contracts";

import {
  applyDecommission,
  evaluateBcmPlan,
  evaluateInventoryCompliance,
  evaluateMaterialChange,
  evaluateModelDeploymentEligibility,
  evaluateOversightSubmissionSla,
  evaluatePurgeEligibility,
  isWithinArchivalRetention
} from "../src/infrastructure/model-governance.js";
import type { ApprovedModelRecord } from "@federis/contracts";

// ── Helpers ────────────────────────────────────────────────────────────────

const baseMrmf = (overrides: Record<string, unknown> = {}) =>
  ModelMrmfMetadataSchema.parse({
    origin: "INTERNAL",
    lifecycleState: "ACTIVE",
    riskTier: "MEDIUM",
    materiality: "MEDIUM",
    complexity: "MEDIUM",
    autonomy: "LOW",
    tierRationale: "Test",
    businessOwner: "test",
    modelDeveloper: "test",
    independentValidator: "test",
    approver: "test",
    // pass all new deployment gates by default so unrelated tests are not affected
    fairnessEvaluationStatus: "PASS",
    hallucinationEvaluationStatus: "PASS",
    oosEvaluationStatus: "PASS",
    ...overrides
  });

const baseModel = (mrmfOverrides: Record<string, unknown> = {}): ApprovedModelRecord => ({
  id: "test-model",
  displayName: "Test Model",
  status: "APPROVED",
  runtimeTarget: "vllm",
  providerModelId: "test/model-v1",
  tensorParallelSize: 1,
  pipelineParallelSize: 1,
  minClearance: "SECRET",
  approvedBy: "admin",
  approvedAt: new Date().toISOString(),
  accessScope: "RESTRICTED",
  notes: [],
  // These suites test other rules; a passing pre-production validation bound
  // to the fixture's artifact (§§29-31) is present unless a test overrides it.
  mrmf: baseMrmf({ preProductionValidation: passedPreProductionValidation({ providerModelId: "test/model-v1" }), ...mrmfOverrides })
});

// ============================================================================
// P2 §23 — 10-year archival retention auto-enforcement on decommission
// ============================================================================
describe("RBI MRM §23 — 10-year archival retention on decommission", () => {
  it("sets decommissionedAt and archivalRetainUntil exactly 10 years ahead", () => {
    const asOf = new Date("2026-07-13T00:00:00.000Z");
    const mrmf = baseMrmf();
    const result = applyDecommission(mrmf, asOf);

    expect(result.decommissionedAt).toBe("2026-07-13T00:00:00.000Z");
    expect(result.archivalRetainUntil).toBe("2036-07-13T00:00:00.000Z");
    expect(result.retentionYears).toBe(10);
  });

  it("respects custom archivalRetentionYears (e.g. 15 years)", () => {
    const asOf = new Date("2026-01-01T00:00:00.000Z");
    const mrmf = baseMrmf({ archivalRetentionYears: 15 });
    const result = applyDecommission(mrmf, asOf);

    expect(result.retentionYears).toBe(15);
    expect(result.archivalRetainUntil).toBe("2041-01-01T00:00:00.000Z");
  });

  it("sets lifecycleState to DECOMMISSIONED and suspends production", () => {
    const mrmf = baseMrmf();
    const result = applyDecommission(mrmf);

    expect(result.updatedMrmf.lifecycleState).toBe("DECOMMISSIONED");
    expect(result.updatedMrmf.productionSuspended).toBe(true);
  });

  it("isWithinArchivalRetention returns true while within window", () => {
    const mrmf = baseMrmf({
      lifecycleState: "DECOMMISSIONED",
      archivalRetainUntil: "2036-07-13T00:00:00.000Z"
    });
    const before = new Date("2030-01-01T00:00:00.000Z");
    expect(isWithinArchivalRetention(mrmf, before)).toBe(true);
  });

  it("isWithinArchivalRetention returns false after retention expires", () => {
    const mrmf = baseMrmf({
      lifecycleState: "DECOMMISSIONED",
      archivalRetainUntil: "2026-01-01T00:00:00.000Z"
    });
    const after = new Date("2036-07-13T00:00:00.000Z");
    expect(isWithinArchivalRetention(mrmf, after)).toBe(false);
  });

  it("isWithinArchivalRetention returns false when archivalRetainUntil is null", () => {
    const mrmf = baseMrmf({ archivalRetainUntil: null });
    expect(isWithinArchivalRetention(mrmf)).toBe(false);
  });

  it("evaluateInventoryCompliance marks purge allowed only after retention expires", () => {
    const mrmf = baseMrmf({
      lifecycleState: "DECOMMISSIONED",
      decommissionedAt: "2016-01-01T00:00:00.000Z",
      archivalRetainUntil: "2026-01-01T00:00:00.000Z"
    });
    const after = new Date("2037-01-01T00:00:00.000Z");
    const status = evaluateInventoryCompliance(mrmf, after);
    expect(status.archivalPurgeAllowed).toBe(true);
  });

  it("evaluateInventoryCompliance marks purge NOT allowed while within window", () => {
    const asOf = new Date("2026-07-13T00:00:00.000Z");
    const mrmf = baseMrmf({
      lifecycleState: "DECOMMISSIONED",
      archivalRetainUntil: "2036-07-13T00:00:00.000Z"
    });
    const status = evaluateInventoryCompliance(mrmf, asOf);
    expect(status.archivalPurgeAllowed).toBe(false);
  });
});

// ============================================================================
// Step 10 — retention purge-guard (evaluatePurgeEligibility)
// ============================================================================
describe("evaluatePurgeEligibility — the guard AdminRegistry.deleteModel's route must call", () => {
  it("blocks with no MRMF record at all — cannot verify decommission/retention status", () => {
    const result = evaluatePurgeEligibility(undefined);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("no MRMF governance record");
  });

  it("blocks an ACTIVE model — must be decommissioned first", () => {
    const mrmf = baseMrmf({ lifecycleState: "ACTIVE" });
    const result = evaluatePurgeEligibility(mrmf);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("must be decommissioned");
    expect(result.reason).toContain("lifecycleState=ACTIVE");
  });

  it("blocks a decommissioned model still within its retention window", () => {
    const asOf = new Date("2030-01-01T00:00:00.000Z");
    const mrmf = baseMrmf({
      lifecycleState: "DECOMMISSIONED",
      decommissionedAt: "2026-07-13T00:00:00.000Z",
      archivalRetainUntil: "2036-07-13T00:00:00.000Z",
      archivalRetentionYears: 10
    });
    const result = evaluatePurgeEligibility(mrmf, asOf);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("within its 10-year archival retention window");
  });

  it("allows a decommissioned model once its retention window has fully elapsed", () => {
    const asOf = new Date("2037-01-01T00:00:00.000Z");
    const mrmf = baseMrmf({
      lifecycleState: "DECOMMISSIONED",
      decommissionedAt: "2026-07-13T00:00:00.000Z",
      archivalRetainUntil: "2036-07-13T00:00:00.000Z"
    });
    const result = evaluatePurgeEligibility(mrmf, asOf);
    expect(result.allowed).toBe(true);
    expect(result.reason).toBeNull();
  });

  it("blocks a decommissioned model with no archivalRetainUntil set — fails closed, not silently allowed", () => {
    // isWithinArchivalRetention(mrmf) alone reads "no archivalRetainUntil"
    // as "not within retention," which would make this eligible — correct
    // for that function's own contract, but wrong for a purge guard.
    // evaluatePurgeEligibility must not delegate this case to it blindly.
    const mrmf = baseMrmf({ lifecycleState: "DECOMMISSIONED", archivalRetainUntil: null });
    const result = evaluatePurgeEligibility(mrmf);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("retention cannot be verified");
  });
});

// ============================================================================
// P2 §33 — RMCB submission SLA (90 days from validation report)
// ============================================================================
describe("RBI MRM §33 — Oversight Committee 90-day submission SLA", () => {
  it("returns not applicable when no validation report date", () => {
    const mrmf = baseMrmf({ validationReportFinalizedAt: null });
    const status = evaluateOversightSubmissionSla(mrmf);
    expect(status.slaApplicable).toBe(false);
    expect(status.breached).toBe(false);
  });

  it("computes the deadline in calendar months (the profile's validationReportCommitteeMonths) after the report", () => {
    const mrmf = baseMrmf({ validationReportFinalizedAt: "2026-07-13T00:00:00.000Z" });
    const asOf = new Date("2026-07-13T00:00:00.000Z");
    const status = evaluateOversightSubmissionSla(mrmf, asOf);

    expect(BASELINE_CONTROL_PROFILE.validationReportCommitteeMonths).toBe(3);
    expect(status.slaApplicable).toBe(true);
    expect(status.slaDeadline).toBe("2026-10-13T00:00:00.000Z");
    expect(status.breached).toBe(false);
    expect(status.daysRemaining).toBe(92);
  });

  it("P11: three calendar months from 1 February ends on 1 May, not a fixed 90 days", () => {
    const status = evaluateOversightSubmissionSla(baseMrmf({ validationReportFinalizedAt: "2026-02-01T00:00:00.000Z" }), new Date("2026-02-01T00:00:00.000Z"));
    expect(status.slaDeadline).toBe("2026-05-01T00:00:00.000Z");
  });

  it("reports breached when evaluation date is past deadline", () => {
    const mrmf = baseMrmf({ validationReportFinalizedAt: "2026-01-01T00:00:00.000Z" });
    const asOf = new Date("2026-07-13T00:00:00.000Z");
    const status = evaluateOversightSubmissionSla(mrmf, asOf);

    expect(status.breached).toBe(true);
    expect(status.daysOverdue).toBeGreaterThan(90);
    expect(status.daysRemaining).toBeNull();
  });

  // Changed with F06: this test used to assert the breach blocks, while the
  // code's own comment called it informational. The §33 SLA is an oversight
  // register finding, so it now warns and leaves eligibility unchanged.
  it("warns but does not block deployment when oversightSubmissionSlaBreached is true", () => {
    const model = baseModel({
      oversightSubmissionSlaBreached: true,
      riskTier: "HIGH",
      materiality: "HIGH",
      oversightApprovalStatus: "APPROVED",
      explainabilityScore: 0.8,
      businessOwner: "owner-1",
      modelDeveloper: "dev-1",
      independentValidator: "val-1",
      approver: "appr-1"
    });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.eligible).toBe(true);
    expect(result.reasons.some((r) => r.includes("§33"))).toBe(false);
    expect(result.warnings?.some((w) => w.includes("§33"))).toBe(true);
  });

  it("evaluateInventoryCompliance surfaces RMCB SLA breach", () => {
    const mrmf = baseMrmf({ validationReportFinalizedAt: "2026-01-01T00:00:00.000Z" });
    const asOf = new Date("2026-07-13T00:00:00.000Z");
    const status = evaluateInventoryCompliance(mrmf, asOf);
    expect(status.oversightSla.breached).toBe(true);
  });
});

// ============================================================================
// P2 §41-42 — Material change threshold + re-validation trigger
// ============================================================================
describe("RBI MRM §41-42 — Material change threshold and re-validation", () => {
  it("MINOR change below MODERATE threshold does not require re-validation", () => {
    const mrmf = baseMrmf({ materialChangeThreshold: "MODERATE" });
    const result = evaluateMaterialChange(mrmf, "Minor UI text update", "MINOR");
    expect(result.requiresRevalidation).toBe(false);
    expect(result.requiresRmcbApproval).toBe(false);
  });

  it("MODERATE change at MODERATE threshold requires re-validation", () => {
    const mrmf = baseMrmf({ materialChangeThreshold: "MODERATE" });
    const result = evaluateMaterialChange(mrmf, "Updated feature extraction pipeline", "MODERATE");
    expect(result.requiresRevalidation).toBe(true);
    expect(result.rationale).toContain("§42");
  });

  it("MAJOR change always requires re-validation regardless of threshold", () => {
    const mrmf = baseMrmf({ materialChangeThreshold: "MAJOR" });
    const result = evaluateMaterialChange(mrmf, "Complete model retraining on new dataset", "MAJOR");
    expect(result.requiresRevalidation).toBe(true);
  });

  it("MAJOR change on HIGH risk model also requires RMCB approval", () => {
    const mrmf = baseMrmf({ riskTier: "HIGH", materiality: "HIGH", materialChangeThreshold: "MODERATE" });
    const result = evaluateMaterialChange(mrmf, "Full retraining", "MAJOR");
    expect(result.requiresRmcbApproval).toBe(true);
  });

  it("MODERATE change on HIGH risk model does NOT require RMCB approval", () => {
    const mrmf = baseMrmf({ riskTier: "HIGH", materialChangeThreshold: "MODERATE" });
    const result = evaluateMaterialChange(mrmf, "Updated embeddings", "MODERATE");
    expect(result.requiresRevalidation).toBe(true);
    expect(result.requiresRmcbApproval).toBe(false);
  });

  it("blocks deployment when materialChangePendingRevalidation is true", () => {
    const model = baseModel({ materialChangePendingRevalidation: true });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.includes("§42"))).toBe(true);
  });

  it("allows deployment after revalidation is cleared", () => {
    const model = baseModel({ materialChangePendingRevalidation: false });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.reasons.some((r) => r.includes("§42"))).toBe(false);
  });
});

// ============================================================================
// P2 §43 — Per-model BCM plan evaluation
// ============================================================================
describe("RBI MRM §43 — Per-model BCM plan", () => {
  it("planDefined=true when all BCM fields are set and tested within a year", () => {
    const recentTest = new Date();
    recentTest.setDate(recentTest.getDate() - 30); // 30 days ago
    const mrmf = baseMrmf({
      bcmFallbackModelId: "federis-secure-mini",
      bcmManualProcedureRef: "ops/runbooks/model-fallback.md",
      bcmLastTestedAt: recentTest.toISOString()
    });
    const status = evaluateBcmPlan(mrmf);
    expect(status.planDefined).toBe(true);
    expect(status.warnings).toHaveLength(0);
    expect(status.fallbackModelId).toBe("federis-secure-mini");
    expect(status.manualProcedureRef).toBe("ops/runbooks/model-fallback.md");
  });

  it("warns when no fallback model defined", () => {
    const mrmf = baseMrmf({
      bcmFallbackModelId: null,
      bcmManualProcedureRef: "ops/runbooks/fallback.md",
      bcmLastTestedAt: new Date().toISOString()
    });
    const status = evaluateBcmPlan(mrmf);
    expect(status.planDefined).toBe(false);
    expect(status.warnings.some((w) => w.includes("fallback model"))).toBe(true);
  });

  it("warns when no manual procedure reference", () => {
    const mrmf = baseMrmf({
      bcmFallbackModelId: "fallback-model",
      bcmManualProcedureRef: null,
      bcmLastTestedAt: new Date().toISOString()
    });
    const status = evaluateBcmPlan(mrmf);
    expect(status.planDefined).toBe(false);
    expect(status.warnings.some((w) => w.includes("manual intervention"))).toBe(true);
  });

  it("warns when BCM plan has never been tested", () => {
    const mrmf = baseMrmf({
      bcmFallbackModelId: "fallback",
      bcmManualProcedureRef: "docs/fallback.md",
      bcmLastTestedAt: null
    });
    const status = evaluateBcmPlan(mrmf);
    expect(status.planDefined).toBe(false);
    expect(status.warnings.some((w) => w.includes("never been tested"))).toBe(true);
  });

  it("warns when BCM test is more than 365 days overdue", () => {
    const oldTest = new Date();
    oldTest.setDate(oldTest.getDate() - 400);
    const mrmf = baseMrmf({
      bcmFallbackModelId: "fallback",
      bcmManualProcedureRef: "docs/fallback.md",
      bcmLastTestedAt: oldTest.toISOString()
    });
    const status = evaluateBcmPlan(mrmf);
    expect(status.planDefined).toBe(false);
    expect(status.warnings.some((w) => w.includes("overdue"))).toBe(true);
  });
});

// ============================================================================
// P2 §54(1) — Per-model configurable explainability threshold override
// ============================================================================
describe("RBI MRM §54(1) — Per-model explainability threshold override", () => {
  // F06: explainability is PASS/FAIL against the model's own threshold
  // (explainabilityThresholdOverride); with no threshold a score is WATCH.
  // Under the baseline profile (BLOCK_ON_FAIL) only a score below the
  // model's threshold blocks.
  it("does not block a HIGH model with no override (score is WATCH)", () => {
    const model = baseModel({
      riskTier: "HIGH",
      materiality: "HIGH",
      oversightApprovalStatus: "APPROVED",
      explainabilityScore: 0.55,
      // Distinct identities: HIGH risk triggers the §29 segregation-of-duties
      // gate, which baseMrmf's shared "test"/"test"/"test"/"test" identities
      // would otherwise fail regardless of explainability.
      businessOwner: "owner-1",
      modelDeveloper: "dev-1",
      independentValidator: "val-1",
      approver: "appr-1"
    });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.eligible).toBe(true);
    expect(result.reasons.some((r) => r.includes("§54(1)"))).toBe(false);
  });

  it("does not block when the score meets a lower override threshold (e.g. 0.5 for HIGH risk)", () => {
    const model = baseModel({
      riskTier: "HIGH",
      materiality: "HIGH",
      oversightApprovalStatus: "APPROVED",
      explainabilityScore: 0.55,
      explainabilityThresholdOverride: 0.5 // override below score
    });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.reasons.some((r) => r.includes("§54(1)"))).toBe(false);
  });

  // Changed with F06: a score below the model's own threshold is a FAIL,
  // which the baseline profile blocks at every tier.
  it("blocks when the score is below a stricter override threshold (e.g. 0.9 for MEDIUM risk)", () => {
    const model = baseModel({
      riskTier: "MEDIUM",
      materiality: "MEDIUM",
      explainabilityScore: 0.7,
      explainabilityThresholdOverride: 0.9
    });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.includes("explainability is FAIL"))).toBe(true);
  });

  it("does not block a CRITICAL model with a null override and a score below the tier-based default", () => {
    const model = baseModel({
      riskTier: "CRITICAL",
      materiality: "CRITICAL",
      oversightApprovalStatus: "APPROVED",
      explainabilityScore: 0.35,
      explainabilityThresholdOverride: null,
      businessOwner: "owner-1",
      modelDeveloper: "dev-1",
      independentValidator: "val-1",
      approver: "appr-1"
    });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.eligible).toBe(true);
    expect(result.reasons.some((r) => r.includes("§54(1)"))).toBe(false);
  });
});

// ============================================================================
// Integration — combined P2 checks don't break passing models
// ============================================================================
describe("P2 combined — no regression on fully compliant models", () => {
  it("active MEDIUM model with all P2 fields satisfied deploys successfully", () => {
    const recentTest = new Date();
    recentTest.setDate(recentTest.getDate() - 60);
    const model = baseModel({
      validationReportFinalizedAt: new Date().toISOString(),
      bcmFallbackModelId: "federis-mini",
      bcmManualProcedureRef: "ops/fallback.md",
      bcmLastTestedAt: recentTest.toISOString(),
      materialChangePendingRevalidation: false,
      oversightSubmissionSlaBreached: false
    });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.eligible).toBe(true);
  });

  it("annual review overdue shows in inventory compliance but does NOT block deployment", () => {
    const mrmf = baseMrmf({ annualReviewDueAt: "2025-01-01T00:00:00.000Z" });
    const asOf = new Date("2026-07-13T00:00:00.000Z");
    const status = evaluateInventoryCompliance(mrmf, asOf);
    expect(status.annualReviewOverdue).toBe(true);
    expect(status.daysUntilAnnualReview).toBeNull();
    // Deployment eligibility is separate — annual review overdue is a warning not a hard block
    const model = baseModel({ annualReviewDueAt: "2025-01-01T00:00:00.000Z" });
    const deployment = evaluateModelDeploymentEligibility(model);
    expect(deployment.reasons.some((r) => r.includes("annual"))).toBe(false);
  });
});
