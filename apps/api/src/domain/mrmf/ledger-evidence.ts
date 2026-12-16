import type { ApprovedModelRecord } from "@federis/contracts";

import type { RiskFactorInputs } from "./risk.js";
import { toLedgerTier, type LedgerTier } from "./policy/index.js";

// What the console's own flows put on a model's record — Model Factory
// approval, the Final Validation Report, the RMCB oversight approval — read
// as the ledger evidence Control Posture counts (RBI MRMF §§17-20, 29-35).
// Pure: each fact is taken as recorded, with its real people and times, or
// the reason it cannot stand as evidence. Nothing is inferred beyond what
// the comments say.

export type EvidenceArea = "risk" | "validation" | "approval";

export type EvidenceOutcome =
  | { area: EvidenceArea; result: "recorded" | "exists" | "updated" }
  | { area: EvidenceArea; result: "skipped"; reason: string };

/**
 * The role Model Factory approval requires of its approver
 * (routes/model-builds.ts roleApproval, routes/model-risk-governance.ts
 * approveCandidateAuth): what the approver held when they decided.
 */
export const MODEL_APPROVAL_ROLE = "PLATFORM_ADMIN";
/** The role RMCB oversight approval requires (oversightApprovalAuth). */
export const OVERSIGHT_APPROVAL_ROLE = "RMCB_ADMIN";

export const SAME_PERSON_REASON = "requested and approved by the same person: no independent confirmation";

const sameIdentity = (left: string, right: string): boolean => left.trim().toLowerCase() === right.trim().toLowerCase();
const text = (value: string | null | undefined): string | null => (value && value.trim() ? value.trim() : null);
const date = (value: string | null | undefined): Date | null => {
  const parsed = value ? new Date(value) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
};

/** Dedupe keys: one piece of evidence per fact (the same approval, the same report). */
export const evidenceKeys = (logicalId: string, approvedAt: Date | null, finalizedAt: Date | null) => ({
  risk: approvedAt ? `catalog-approval:${approvedAt.toISOString()}` : null,
  approval: approvedAt ? `CAT-APR-${logicalId}-${approvedAt.getTime()}` : null,
  validation: finalizedAt ? `CAT-VAL-${logicalId}-${finalizedAt.getTime()}` : null
});

export type ApprovalFacts = { requesterId: string; approverId: string; requestedAt: Date; approvedAt: Date };

/** Who asked for the model and who approved it, and when — when both are recorded and independent. */
export const approvalFactsOf = (model: ApprovedModelRecord): ApprovalFacts | { skip: string } => {
  if (model.status !== "APPROVED") return { skip: "the model is not approved" };
  const requesterId = text(model.requestedBy);
  const approverId = text(model.mrmf?.approverId) ?? text(model.approvedBy);
  const approvedAt = date(model.approvedAt);
  if (!requesterId) return { skip: "no requester is recorded on the model" };
  if (!approverId) return { skip: "no approver is recorded on the model" };
  if (!approvedAt) return { skip: "no approval date is recorded on the model" };
  if (sameIdentity(requesterId, approverId)) return { skip: SAME_PERSON_REASON };
  return { requesterId, approverId, approvedAt, requestedAt: date(model.requestedAt) ?? approvedAt };
};

/** The factors and tier the approval recorded, as a risk assessment's inputs. */
export const riskAssessmentOf = (
  model: ApprovedModelRecord,
  facts: ApprovalFacts
): { factors: RiskFactorInputs; confirmedTier: LedgerTier } => {
  const mrmf = model.mrmf!;
  const rationale = text(mrmf.tierRationale) ?? "Recorded at Model Factory approval.";
  const evidenceRefs = [{ source: "model-factory-approval", modelId: model.id, approvedAt: facts.approvedAt.toISOString(), approvedBy: facts.approverId }];
  const factor = (level: string) => ({ level: level as RiskFactorInputs["materiality"]["level"], rationale, evidenceRefs });
  return {
    factors: {
      materiality: factor(mrmf.materiality),
      complexity: factor(mrmf.complexity),
      autonomy: factor(mrmf.autonomy),
      reliance: factor(mrmf.reliance)
    },
    confirmedTier: toLedgerTier(mrmf.riskTier)
  };
};

/** An assessed result on the record, as one test execution of the validation case. */
export type RecordedTest = {
  /** The tenant's validation test catalogue code it is filed under. */
  code: string;
  name: string;
  category: "PERFORMANCE" | "FAIRNESS" | "ROBUSTNESS" | "SECURITY" | "OPERATIONAL";
  outcome: "PASS" | "FAIL" | "WARNING" | "INCONCLUSIVE";
  /** Where on the record it was read. */
  field: string;
};

export type ValidationFacts = {
  validatorId: string;
  finalizedAt: Date;
  passed: boolean;
  /** "recorded": the report's own outcome; "inferred": from the lifecycle it left the model in. */
  outcomeSource: "recorded" | "inferred";
  summary: string;
  /** Assessed results on the record: the case's test executions. */
  tests: RecordedTest[];
  /** Unmitigated CRITICAL red-team findings on the record. */
  openCriticalFindings: number;
};

// The automated assessments whose result the record keeps (control status
// PASS / WATCH / FAIL; NOT_ASSESSED is no result).
const ASSESSED_RESULTS = [
  { field: "fairnessEvaluationStatus", code: "FEDERIS_FAIRNESS_ASSESSMENT", name: "Fairness assessment (identity-swap disparity)", category: "FAIRNESS" },
  { field: "hallucinationEvaluationStatus", code: "FEDERIS_HALLUCINATION_ASSESSMENT", name: "Hallucination assessment (claim verification)", category: "PERFORMANCE" },
  { field: "oosEvaluationStatus", code: "FEDERIS_OUT_OF_SAMPLE_EVALUATION", name: "Out-of-sample evaluation", category: "PERFORMANCE" },
  { field: "redTeamStatus", code: "FEDERIS_RED_TEAM", name: "Red-team run", category: "SECURITY" },
  { field: "driftStatus", code: "FEDERIS_DRIFT_CHECK", name: "Drift check (population stability)", category: "OPERATIONAL" }
] as const;
const OUTCOME_OF = { PASS: "PASS", WATCH: "WARNING", FAIL: "FAIL" } as const;

/** The Final Validation Report on the record, as a validation case's facts. */
export const validationFactsOf = (model: ApprovedModelRecord): ValidationFacts | { skip: string } => {
  const mrmf = model.mrmf;
  const finalizedAt = date(mrmf?.validationReportFinalizedAt);
  if (!mrmf || !finalizedAt) return { skip: "no Final Validation Report is recorded" };
  const validatorId = text(mrmf.validatorId);
  if (!validatorId) return { skip: "the Final Validation Report names no validator" };
  // Reports finalized before the outcome was kept: a FAIL always returns the
  // model to UNDER_DEVELOPMENT, so any later state means it passed.
  const recorded = mrmf.validationReportPassed;
  const passed = recorded ?? (mrmf.lifecycleState === "UNDER_DEVELOPMENT" ? null : true);
  if (passed === null) return { skip: "the report's outcome is not recorded and cannot be read from the model's state" };
  const tests: RecordedTest[] = ASSESSED_RESULTS.flatMap(({ field, code, name, category }) => {
    const status = mrmf[field];
    return status === "PASS" || status === "WATCH" || status === "FAIL" ? [{ code, name, category, outcome: OUTCOME_OF[status], field }] : [];
  });
  const preProduction = mrmf.preProductionValidation;
  if (preProduction?.status === "COMPLETED") {
    const results = [preProduction.fairnessStatus, preProduction.hallucinationStatus];
    tests.push({
      code: "FEDERIS_PRE_PRODUCTION_VALIDATION",
      name: `Pre-production validation (${preProduction.environment})`,
      category: "PERFORMANCE",
      outcome: results.includes("FAIL") ? "FAIL" : results.includes("INCONCLUSIVE") ? "INCONCLUSIVE" : "PASS",
      field: "preProductionValidation"
    });
  }
  return {
    validatorId,
    finalizedAt,
    passed,
    outcomeSource: recorded === null || recorded === undefined ? "inferred" : "recorded",
    summary:
      text(mrmf.validationReportSummary) ??
      `Final Validation Report finalized ${finalizedAt.toISOString()} by ${text(mrmf.independentValidator) ?? validatorId} (its summary was not kept on the record at the time).`,
    tests,
    openCriticalFindings: mrmf.redTeamFindingsCritical ?? 0
  };
};

export type PlannedStep = {
  requiredRole: string;
  decision: { by: string; at: Date; outcome: "APPROVED" | "REJECTED" } | null;
};

/**
 * The approval's steps: Model Factory approval by the approver, then — when
 * the tier requires the RMCB — the RMCB oversight decision, open until it is
 * recorded on the model.
 */
export const approvalStepsOf = (model: ApprovedModelRecord, facts: ApprovalFacts, requireRmcbApproval: boolean): PlannedStep[] => {
  const steps: PlannedStep[] = [{ requiredRole: MODEL_APPROVAL_ROLE, decision: { by: facts.approverId, at: facts.approvedAt, outcome: "APPROVED" } }];
  if (requireRmcbApproval) {
    const mrmf = model.mrmf;
    const by = text(mrmf?.oversightApprovedBy);
    const at = date(mrmf?.oversightApprovedAt);
    const status = mrmf?.oversightApprovalStatus;
    const decided = by && at && (status === "APPROVED" || status === "REJECTED");
    steps.push({ requiredRole: OVERSIGHT_APPROVAL_ROLE, decision: decided ? { by, at, outcome: status } : null });
  }
  return steps;
};
