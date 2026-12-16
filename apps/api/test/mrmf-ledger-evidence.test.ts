import { ApprovedModelRecordSchema, type ApprovedModelRecord } from "@federis/contracts";
import { describe, expect, it } from "vitest";

import {
  approvalFactsOf,
  approvalStepsOf,
  evidenceKeys,
  riskAssessmentOf,
  SAME_PERSON_REASON,
  validationFactsOf
} from "../src/domain/mrmf/ledger-evidence.js";
import { composeRiskAssessment } from "../src/domain/mrmf/risk-assessment.js";

// The facts the console's flows put on a model's record, read as ledger
// evidence. BDD: bdd-specs/mrmf/ledger-evidence-from-flows.feature.

const model = (overrides: Partial<ApprovedModelRecord> = {}, mrmf: Record<string, unknown> = {}): ApprovedModelRecord =>
  ApprovedModelRecordSchema.parse({
    id: "retail-assistant",
    displayName: "Retail assistant",
    status: "APPROVED",
    runtimeTarget: "vllm",
    providerModelId: "org/retail",
    approvedBy: "approver-1",
    approvedAt: "2026-10-20T06:49:06.000Z",
    requestedBy: "requester-1",
    requestedAt: "2026-10-19T10:00:00.000Z",
    notes: [],
    ...overrides,
    mrmf: { riskTier: "HIGH", materiality: "HIGH", complexity: "MEDIUM", autonomy: "LOW", reliance: "LOW", lifecycleState: "ACTIVE", ...mrmf }
  });

describe("approval facts", () => {
  it("names the requester and the approver, with their dates", () => {
    expect(approvalFactsOf(model())).toEqual({
      requesterId: "requester-1",
      approverId: "approver-1",
      requestedAt: new Date("2026-10-19T10:00:00.000Z"),
      approvedAt: new Date("2026-10-20T06:49:06.000Z")
    });
    // The approver of record wins over the catalog's approvedBy.
    expect(approvalFactsOf(model({}, { approverId: "approver-2" }))).toMatchObject({ approverId: "approver-2" });
  });

  it("is not evidence when the requester approved it, or when someone is missing", () => {
    expect(approvalFactsOf(model({ approvedBy: "Requester-1 " }))).toEqual({ skip: SAME_PERSON_REASON });
    expect(approvalFactsOf(model({ requestedBy: undefined }))).toEqual({ skip: "no requester is recorded on the model" });
    expect(approvalFactsOf(model({ status: "CANDIDATE" }))).toEqual({ skip: "the model is not approved" });
  });
});

describe("risk assessment from the approval", () => {
  it("takes the recorded factors; the kernel computes the tier and the approved tier is confirmed", () => {
    const facts = approvalFactsOf(model());
    if ("skip" in facts) throw new Error("expected facts");
    const { factors, confirmedTier } = riskAssessmentOf(model(), facts);
    expect(confirmedTier).toBe("TIER_2_HIGH");
    expect(factors.materiality.level).toBe("HIGH");
    expect(factors.materiality.evidenceRefs[0]).toMatchObject({ source: "model-factory-approval", approvedBy: "approver-1" });
    expect(composeRiskAssessment(factors).calculatedTier).toBe("TIER_2_HIGH");
  });
});

describe("validation facts from the Final Validation Report", () => {
  it("takes the recorded outcome and summary, and the assessed results as tests", () => {
    const facts = validationFactsOf(
      model({}, {
        validationReportFinalizedAt: "2026-10-20T10:42:30.000Z",
        validatorId: "validator-1",
        validationReportPassed: true,
        validationReportSummary: "Conceptually sound; performance acceptable.",
        fairnessEvaluationStatus: "PASS",
        hallucinationEvaluationStatus: "PASS"
      })
    );
    expect(facts).toMatchObject({
      validatorId: "validator-1",
      passed: true,
      outcomeSource: "recorded",
      summary: "Conceptually sound; performance acceptable.",
      tests: [
        { code: "FEDERIS_FAIRNESS_ASSESSMENT", name: "Fairness assessment (identity-swap disparity)", category: "FAIRNESS", outcome: "PASS", field: "fairnessEvaluationStatus" },
        { code: "FEDERIS_HALLUCINATION_ASSESSMENT", name: "Hallucination assessment (claim verification)", category: "PERFORMANCE", outcome: "PASS", field: "hallucinationEvaluationStatus" }
      ],
      openCriticalFindings: 0
    });
  });

  it("reads an older report's outcome from the state it left the model in, and says so", () => {
    const base = { validationReportFinalizedAt: "2026-10-20T10:42:30.000Z", validatorId: "validator-1" };
    expect(validationFactsOf(model({}, base))).toMatchObject({ passed: true, outcomeSource: "inferred" });
    expect(validationFactsOf(model({}, { ...base, lifecycleState: "UNDER_DEVELOPMENT" }))).toEqual({
      skip: "the report's outcome is not recorded and cannot be read from the model's state"
    });
    expect(validationFactsOf(model())).toEqual({ skip: "no Final Validation Report is recorded" });
  });
});

describe("approval steps", () => {
  it("adds the RMCB step the tier requires, open until the oversight approval is recorded", () => {
    const facts = approvalFactsOf(model());
    if ("skip" in facts) throw new Error("expected facts");
    expect(approvalStepsOf(model(), facts, false)).toEqual([
      { requiredRole: "PLATFORM_ADMIN", decision: { by: "approver-1", at: facts.approvedAt, outcome: "APPROVED" } }
    ]);
    expect(approvalStepsOf(model(), facts, true)[1]).toEqual({ requiredRole: "RMCB_ADMIN", decision: null });
    const overseen = model({}, { oversightApprovalStatus: "APPROVED", oversightApprovedBy: "rmcb-1", oversightApprovedAt: "2026-10-21T09:00:00.000Z" });
    expect(approvalStepsOf(overseen, facts, true)[1]).toEqual({
      requiredRole: "RMCB_ADMIN",
      decision: { by: "rmcb-1", at: new Date("2026-10-21T09:00:00.000Z"), outcome: "APPROVED" }
    });
  });

  it("keys each fact once", () => {
    const at = new Date("2026-10-20T06:49:06.000Z");
    expect(evidenceKeys("m-1", at, null)).toEqual({ risk: `catalog-approval:${at.toISOString()}`, approval: `CAT-APR-m-1-${at.getTime()}`, validation: null });
  });
});
