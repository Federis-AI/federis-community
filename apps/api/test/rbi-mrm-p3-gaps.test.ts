import { passedPreProductionValidation } from "./helpers/pre-production.js";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ModelMrmfMetadataSchema } from "@federis/contracts";

import {
  checkAutomationBias,
  evaluateFairness,
  evaluateHallucinationBenchmark,
  evaluateModelDeploymentEligibility,
  evaluateOosPerformance,
  openCriticalRedTeamFindings,
  openManualCriticalRedTeamFindings,
  passportGaps,
  scheduledOpenCriticalRedTeamFindings,
  evaluateTierBasedApprovalRouting,
  evaluateValidationBeforeApproval
} from "../src/infrastructure/model-governance.js";
import type { ApprovedModelRecord } from "@federis/contracts";
import { createApp } from "../src/app.js";
import { BASELINE_CONTROL_PROFILE } from "../src/domain/mrmf/policy/index.js";

// Thresholds come from the tier's control profile unless the model records its own.
const TIER = BASELINE_CONTROL_PROFILE.byTier.HIGH;

// ── Helpers ────────────────────────────────────────────────────────────────

const baseMrmf = (overrides: Record<string, unknown> = {}) =>
  ModelMrmfMetadataSchema.parse({
    origin: "INTERNAL",
    lifecycleState: "ACTIVE",
    riskTier: "HIGH",
    materiality: "HIGH",
    complexity: "MEDIUM",
    autonomy: "LOW",
    tierRationale: "Test",
    businessOwner: "owner-1",
    modelDeveloper: "dev-1",
    independentValidator: "val-1",
    approver: "appr-1",
    oversightApprovalStatus: "APPROVED",
    explainabilityScore: 0.75,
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

// ── App for e2e tests ──────────────────────────────────────────────────────

let app: ReturnType<typeof createApp>;

beforeEach(() => {
  app = createApp({
    config: {
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
    }
  });
});

afterEach(async () => {
  await app.close();
});

// ============================================================================
// P3 §54(3) — Statistical fairness evaluation
// ============================================================================
describe("§54(3) — Statistical fairness evaluation", () => {
  it("passes when all metrics are within threshold", () => {
    const mrmf = baseMrmf();
    const result = evaluateFairness(mrmf, [
      { metric: "DEMOGRAPHIC_PARITY", cohort: "gender", value: 0.05 },
      { metric: "EQUALIZED_ODDS", cohort: "age_group", value: 0.08 }
    ], TIER);
    expect(result.overallPassed).toBe(true);
    expect(result.failedMetrics).toBe(0);
    expect(result.recommendations).toHaveLength(0);
  });

  it("fails when demographic parity gap exceeds the tier threshold (fairnessMaxDisparity)", () => {
    const mrmf = baseMrmf();
    const result = evaluateFairness(mrmf, [
      { metric: "DEMOGRAPHIC_PARITY", cohort: "gender", value: 0.18 }
    ], TIER);
    expect(result.overallPassed).toBe(false);
    expect(result.failedMetrics).toBe(1);
    expect(result.recommendations.some((r) => r.toLowerCase().includes("demographic parity"))).toBe(true);
  });

  it("fails when equalized odds gap exceeds threshold", () => {
    const mrmf = baseMrmf();
    const result = evaluateFairness(mrmf, [
      { metric: "EQUALIZED_ODDS", cohort: "income_bracket", value: 0.22 }
    ], TIER);
    expect(result.overallPassed).toBe(false);
    expect(result.recommendations.some((r) => r.includes("Equalized odds"))).toBe(true);
  });

  it("respects per-model fairness threshold override", () => {
    const mrmf = baseMrmf({
      fairnessThresholdDemographicParity: 0.05
    });
    const result = evaluateFairness(mrmf, [
      { metric: "DEMOGRAPHIC_PARITY", cohort: "religion", value: 0.07 }
    ], TIER);
    expect(result.overallPassed).toBe(false);
    expect(result.metrics[0]!.threshold).toBe(0.05);
  });

  it("reports multiple failed cohorts", () => {
    const mrmf = baseMrmf();
    const result = evaluateFairness(mrmf, [
      { metric: "DEMOGRAPHIC_PARITY", cohort: "gender", value: 0.15 },
      { metric: "DEMOGRAPHIC_PARITY", cohort: "caste", value: 0.20 },
      { metric: "EQUALIZED_ODDS", cohort: "region", value: 0.03 }
    ], TIER);
    expect(result.failedMetrics).toBe(2);
    expect(result.metrics.filter((m) => !m.passed)).toHaveLength(2);
  });

  // Fairness and hallucination results are information for the
  // organisation's decision: the baseline never blocks on them. An
  // organisation's approved framework can make them blocking.
  const mustPass = {
    ...BASELINE_CONTROL_PROFILE,
    byTier: Object.fromEntries(
      Object.entries(BASELINE_CONTROL_PROFILE.byTier).map(([tier, controls]) => [
        tier,
        { ...controls, fairness: "REQUIRE_PASS", hallucination: "REQUIRE_PASS" }
      ])
    )
  } as typeof BASELINE_CONTROL_PROFILE;
  const blockOnFail = {
    ...BASELINE_CONTROL_PROFILE,
    byTier: Object.fromEntries(
      Object.entries(BASELINE_CONTROL_PROFILE.byTier).map(([tier, controls]) => [
        tier,
        { ...controls, fairness: "BLOCK_ON_FAIL", hallucination: "BLOCK_ON_FAIL" }
      ])
    )
  } as typeof BASELINE_CONTROL_PROFILE;

  it("baseline: fairness or hallucination FAIL is information, never a block", () => {
    for (const fields of [{ fairnessEvaluationStatus: "FAIL" }, { hallucinationEvaluationStatus: "FAIL" }] as const) {
      const result = evaluateModelDeploymentEligibility(baseModel(fields));
      expect(result.eligible).toBe(true);
      expect(result.reasons.some((r) => r.includes("is FAIL"))).toBe(false);
    }
  });

  it("an organisation requiring a pass blocks a HIGH model that failed or was not assessed", () => {
    const failed = evaluateModelDeploymentEligibility(baseModel({ fairnessEvaluationStatus: "FAIL" }), undefined, { profile: mustPass });
    expect(failed.eligible).toBe(false);
    expect(failed.reasons.some((r) => r.includes("fairness is FAIL"))).toBe(true);
    const unassessed = evaluateModelDeploymentEligibility(baseModel({ hallucinationEvaluationStatus: "NOT_ASSESSED" }), undefined, { profile: mustPass });
    expect(unassessed.eligible).toBe(false);
    expect(unassessed.reasons.some((r) => r.includes("hallucination is NOT_ASSESSED; this tier requires PASS"))).toBe(true);
  });

  it("an organisation blocking on FAIL lets a not-yet-assessed model through and stops a failed one", () => {
    const medium = { riskTier: "MEDIUM", materiality: "MEDIUM" } as const;
    const unassessed = baseModel({ ...medium, hallucinationEvaluationStatus: "NOT_ASSESSED", fairnessEvaluationStatus: "NOT_ASSESSED" });
    expect(evaluateModelDeploymentEligibility(unassessed, undefined, { profile: blockOnFail }).eligible).toBe(true);
    const failed = baseModel({ ...medium, hallucinationEvaluationStatus: "FAIL", fairnessEvaluationStatus: "FAIL" });
    expect(evaluateModelDeploymentEligibility(failed, undefined, { profile: blockOnFail }).eligible).toBe(false);
  });
});

// ============================================================================
// §54(3)/§54(4) — Hallucination / claim-verification benchmark evaluation
// ============================================================================
describe("§54(3)/§54(4) — Hallucination / claim-verification benchmark evaluation", () => {
  it("passes when the hallucination rate is at or below the tier threshold (hallucinationMaxRate)", () => {
    const mrmf = baseMrmf();
    const result = evaluateHallucinationBenchmark(mrmf, {
      suite: "BHRAM_IL",
      totalClaims: 1000,
      correctClaims: 960,
      hallucinatedClaims: 30,
      unsupportedClaims: 10
    }, TIER);
    expect(result.passed).toBe(true);
    expect(result.hallucinationRate).toBeCloseTo(0.03);
    expect(result.accuracy).toBeCloseTo(0.96);
    expect(result.threshold).toBe(TIER.hallucinationMaxRate);
  });

  it("fails when the hallucination rate exceeds the tier threshold", () => {
    const mrmf = baseMrmf();
    const result = evaluateHallucinationBenchmark(mrmf, {
      suite: "CUSTOM_BANKING_BOOLEAN",
      totalClaims: 1200,
      correctClaims: 1000,
      hallucinatedClaims: 150,
      unsupportedClaims: 50
    }, TIER);
    expect(result.passed).toBe(false);
    expect(result.hallucinationRate).toBeCloseTo(0.125);
  });

  it("respects a per-model hallucination rate threshold override", () => {
    const mrmf = baseMrmf({ hallucinationRateThreshold: 0.02 });
    const result = evaluateHallucinationBenchmark(mrmf, {
      suite: "BHRAM_IL",
      totalClaims: 500,
      correctClaims: 480,
      hallucinatedClaims: 15,
      unsupportedClaims: 5
    }, TIER);
    expect(result.threshold).toBe(0.02);
    expect(result.passed).toBe(false); // 15/500 = 0.03 > 0.02
  });

  it("treats zero total claims as a failed (not-yet-run) evaluation rather than a false pass", () => {
    const mrmf = baseMrmf();
    const result = evaluateHallucinationBenchmark(mrmf, {
      suite: "BHRAM_IL",
      totalClaims: 0,
      correctClaims: 0,
      hallucinatedClaims: 0,
      unsupportedClaims: 0
    }, TIER);
    expect(result.passed).toBe(false);
    expect(result.accuracy).toBe(0);
    expect(result.hallucinationRate).toBe(0);
  });
});

// ============================================================================
// Validation-before-approval gate (governance-artifacts.ts approve handler)
// ============================================================================
describe("Validation-before-approval gate", () => {
  const informational = { fairness: "INFORMATIONAL", hallucination: "INFORMATIONAL" } as const;
  const mustPass = { fairness: "REQUIRE_PASS", hallucination: "REQUIRE_PASS" } as const;

  it("passes when both fairness and hallucination are PASS", () => {
    const gate = evaluateValidationBeforeApproval("PASS", "PASS", undefined, mustPass);
    expect(gate.passed).toBe(true);
    expect(gate.blocked).toBe(false);
    expect(gate.reason).toBeNull();
  });

  it("does not block on a FAIL when the tier's approved framework makes results informational: the approver decides", () => {
    const gate = evaluateValidationBeforeApproval("FAIL", "FAIL", undefined, informational);
    expect(gate.blocked).toBe(false);
    expect(gate.passed).toBe(false);
  });

  it("blocks approval on a FAIL when the organisation's approved framework requires a pass, with no override given", () => {
    const gate = evaluateValidationBeforeApproval("FAIL", "PASS", undefined, mustPass);
    expect(gate.blocked).toBe(true);
    expect(gate.reason).toContain("fairness=FAIL");
  });

  it("blocks approval when hallucination has never been run (NOT_ASSESSED), even when results are informational", () => {
    const gate = evaluateValidationBeforeApproval("PASS", "NOT_ASSESSED", undefined, informational);
    expect(gate.blocked).toBe(true);
    expect(gate.reason).toContain("hallucination=NOT_ASSESSED");
  });

  it("does not block when both are NOT_ASSESSED but an override reason is given", () => {
    const gate = evaluateValidationBeforeApproval("NOT_ASSESSED", "NOT_ASSESSED", "Emergency hotfix, validation to follow within 48h per incident runbook.", mustPass);
    expect(gate.blocked).toBe(false);
    expect(gate.passed).toBe(false);
  });

  it("an empty-string override reason does not count as a real override", () => {
    const gate = evaluateValidationBeforeApproval("FAIL", "FAIL", "", mustPass);
    expect(gate.blocked).toBe(true);
  });
});

// ============================================================================
// P3 §55 — Red-team test execution tied to deployment gate
// ============================================================================
describe("§55 — Red-team test execution and deployment gate", () => {
  const finding = (severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW", mitigated: boolean) => ({
    id: `RT-${severity}-${mitigated}`,
    severity,
    description: "Recorded finding",
    recordedBy: "model-validator",
    recordedAt: new Date().toISOString(),
    mitigated,
    mitigatedBy: null,
    mitigatedAt: null,
    mitigationNote: null
  });

  it("counts only unmitigated CRITICAL manual findings as open criticals", () => {
    expect(openManualCriticalRedTeamFindings([finding("HIGH", false), finding("MEDIUM", false), finding("CRITICAL", true)])).toBe(0);
    expect(openManualCriticalRedTeamFindings([finding("CRITICAL", false), finding("CRITICAL", true)])).toBe(1);
  });

  it("adds manual open criticals to the scheduled run's, never replacing them", () => {
    expect(openCriticalRedTeamFindings(2, [finding("CRITICAL", false)])).toBe(3);
    expect(openCriticalRedTeamFindings(0, [])).toBe(0);
  });

  it("keeps the scheduled run's count apart; a legacy combined count excludes the manual ones", () => {
    expect(scheduledOpenCriticalRedTeamFindings(baseMrmf({ redTeamScheduledFindingsCritical: 1, redTeamFindingsCritical: 3 }))).toBe(1);
    const legacy = baseMrmf({ redTeamScheduledFindingsCritical: null, redTeamFindingsCritical: 3, redTeamManualFindings: [finding("CRITICAL", false)] });
    expect(scheduledOpenCriticalRedTeamFindings(legacy)).toBe(2);
  });

  // Changed with F06: red-team binds eligibility per the control profile.
  // The baseline blocks FAIL and any open critical finding; NOT_ASSESSED is
  // reported, not blocked, until a profile requires PASS.
  it("red-team NOT_ASSESSED does not block under the baseline profile", () => {
    const model = baseModel({ redTeamRequiredBeforeDeployment: true, redTeamStatus: "NOT_ASSESSED" });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.eligible).toBe(true);
  });

  it("red-team FAIL with unresolved critical findings > 0 blocks deployment", () => {
    const model = baseModel({ redTeamFindingsCritical: 2, redTeamStatus: "FAIL" });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.eligible).toBe(false);
    expect(result.reasons.some((r) => r.includes("redTeam is FAIL"))).toBe(true);
    expect(result.reasons.some((r) => r.includes("2 open critical red-team findings"))).toBe(true);
  });

  it("deployment allowed when redTeamRequired=false regardless of status", () => {
    const model = baseModel({ redTeamRequiredBeforeDeployment: false, redTeamStatus: "NOT_ASSESSED", redTeamFindingsCritical: 0 });
    const result = evaluateModelDeploymentEligibility(model);
    expect(result.reasons.some((r) => r.includes("Red-team"))).toBe(false);
  });

  // Recording findings through the API: test/mrmf-integrity-model-actions.test.ts.
});

// Drift is measured by the scheduled drift monitor (PSI, framework thresholds;
// test/drift-monitor*.test.ts); nothing records it by hand.

// ============================================================================
// P3 §54(4) — Out-of-sample testing and overfitting detection
// ============================================================================
describe("§54(4) — Out-of-sample testing and overfitting detection", () => {
  it("no overfitting when the gap is within the tier's outOfSampleMaxAccuracyGap", () => {
    const result = evaluateOosPerformance(0.91, 0.89, TIER);
    expect(result.overfittingThreshold).toBe(TIER.outOfSampleMaxAccuracyGap);
    expect(result.overfittingDetected).toBe(false);
    expect(result.accuracyDelta).toBeCloseTo(0.02, 5);
    expect(result.recommendation).toContain("generalises acceptably");
  });

  it("overfitting detected when the gap exceeds the tier's threshold", () => {
    const result = evaluateOosPerformance(0.95, 0.82, TIER);
    expect(result.overfittingDetected).toBe(true);
    expect(result.accuracyDelta).toBeCloseTo(0.13, 5);
    expect(result.recommendation).toContain("Overfitting detected");
  });

  it("the threshold follows the framework: a stricter tier judges the same gap as overfitting", () => {
    expect(evaluateOosPerformance(0.9, 0.87, { outOfSampleMaxAccuracyGap: 0.05 }).overfittingDetected).toBe(false);
    expect(evaluateOosPerformance(0.9, 0.87, { outOfSampleMaxAccuracyGap: 0.02 }).overfittingDetected).toBe(true);
  });
  // Blank accuracies are refused at the route (400): mrmf-integrity-model-actions.test.ts.
});

// ============================================================================
// P3 §61 — Automation-bias mitigation
// ============================================================================
describe("§61 — Automation-bias mitigation", () => {
  it("does not require human review when confidence is above threshold", () => {
    const mrmf = baseMrmf({ automationBiasReviewThreshold: 0.7 });
    const result = checkAutomationBias(mrmf, 0.85, TIER);
    expect(result.requiresHumanReview).toBe(false);
    expect(result.threshold).toBe(0.7);
    expect(result.reason).toContain("exceeds threshold");
  });

  it("requires human review when confidence falls below threshold", () => {
    const mrmf = baseMrmf({ automationBiasReviewThreshold: 0.7 });
    const result = checkAutomationBias(mrmf, 0.55, TIER);
    expect(result.requiresHumanReview).toBe(true);
    expect(result.reason).toContain("human review required");
  });

  it("defaults to the tier's humanReviewConfidenceThreshold when the model sets none", () => {
    const mrmf = baseMrmf({ automationBiasReviewThreshold: null });
    const result = checkAutomationBias(mrmf, TIER.humanReviewConfidenceThreshold - 0.05, TIER);
    expect(result.threshold).toBe(TIER.humanReviewConfidenceThreshold);
    expect(result.requiresHumanReview).toBe(true);
  });

  it("exactly at threshold does not require review (>= is not required)", () => {
    const mrmf = baseMrmf({ automationBiasReviewThreshold: 0.7 });
    const result = checkAutomationBias(mrmf, 0.7, TIER);
    expect(result.requiresHumanReview).toBe(false);
  });
});

// ============================================================================
// Model passport completeness (backs the passport confirmation)
// ============================================================================
describe("Model passport completeness", () => {
  it("lists what the passport lacks; a placeholder is not a record", () => {
    expect(passportGaps(baseMrmf({ businessOwner: "Unassigned", modelDeveloper: " ", intendedUse: undefined }))).toEqual([
      "business owner",
      "model developer",
      "intended use"
    ]);
  });

  it("is complete with owner, developer and intended use recorded", () => {
    expect(passportGaps(baseMrmf({ intendedUse: "Summarise internal policy documents." }))).toEqual([]);
  });
});

// ============================================================================
// §12 — Tier-based approval routing (RMCB oversight sign-off)
// ============================================================================
describe("evaluateTierBasedApprovalRouting (pure function)", () => {
  it("does not require oversight approval for LOW/MEDIUM tier models", () => {
    expect(evaluateTierBasedApprovalRouting("LOW", "NOT_REQUIRED").requiresOversightApproval).toBe(false);
    expect(evaluateTierBasedApprovalRouting("MEDIUM", "PENDING").requiresOversightApproval).toBe(false);
    expect(evaluateTierBasedApprovalRouting("LOW", "PENDING").blocked).toBe(false);
  });

  it("requires oversight approval for HIGH/CRITICAL tier and blocks until it is APPROVED", () => {
    const high = evaluateTierBasedApprovalRouting("HIGH", "PENDING");
    expect(high.requiresOversightApproval).toBe(true);
    expect(high.blocked).toBe(true);
    expect(high.reason).toContain("HIGH risk tier requires RMCB");

    const critical = evaluateTierBasedApprovalRouting("CRITICAL", "REJECTED");
    expect(critical.blocked).toBe(true);
  });

  it("unblocks once oversightApprovalStatus is APPROVED", () => {
    const result = evaluateTierBasedApprovalRouting("CRITICAL", "APPROVED");
    expect(result.blocked).toBe(false);
    expect(result.reason).toBeNull();
  });

  it("has no override escape hatch — the function signature accepts no override parameter, unlike evaluateValidationBeforeApproval", () => {
    // This is a structural assertion, not just a behavioral one: confirm
    // the blocked result for a HIGH-tier/PENDING model can only be
    // resolved by an actual APPROVED status, since there is no third
    // argument to pass a bypass reason.
    expect(evaluateTierBasedApprovalRouting.length).toBe(2);
  });
});
