import type { ValidationCase, ValidationFinding, ValidationReport } from "../validation.js";
import { evaluateIndependence, isRealIdentity, sameIdentity } from "./independence.js";

// Validation independence and substance on the v2 ledger (MRMF §§7(8), 15,
// 29-32; F02). A validation case is assigned to, and moved by, someone
// independent of the model's owner and developers, and it is accepted only
// on evidence: an independently drafted report, an executed test and no
// uncovered open critical finding. Migration 0122's triggers mirror the
// assignment, acceptance and model-parties rules for direct writes.

type CaseStatus = ValidationCase["status"];

export const VALIDATION_ACCEPTANCE_STATUSES: readonly CaseStatus[] = ["ACCEPTED", "CONDITIONAL_ACCEPTANCE"];
/** No evidence is recorded against a case in these statuses. */
export const CLOSED_VALIDATION_STATUSES: readonly CaseStatus[] = ["ACCEPTED", "REJECTED", "WITHDRAWN"];
/**
 * Closing a case without accepting it. These skip the independence re-check
 * so a non-independent (e.g. legacy) case can still be closed; who may act
 * is unchanged.
 */
export const VALIDATION_CLOSING_STATUSES: readonly CaseStatus[] = ["WITHDRAWN", "REJECTED"];
/** Report statuses that count as validation evidence. */
export const VALIDATION_EVIDENCE_REPORT_STATUSES: readonly ValidationReport["reportStatus"][] = ["APPROVED", "SUBMITTED"];
/** A finding still being worked on is as unresolved as an untouched one. */
export const UNRESOLVED_FINDING_STATUSES: readonly ValidationFinding["remediationStatus"][] = ["OPEN", "IN_PROGRESS"];

const includes = <T extends string>(list: readonly T[], value: string): value is T =>
  (list as readonly string[]).includes(value);

export type ValidationParties = {
  validatorId: string | null;
  ownerId: string | null;
  developerIds: ReadonlyArray<string | null>;
  /** Who created (requested) the case. */
  creatorId: string | null;
};

export type ValidationActor = {
  actorId: string;
  /** The actor holds PLATFORM_ADMIN (may stand in for the validator, with a reason). */
  actingAsPlatformAdmin: boolean;
  /** The actor holds COMPLIANCE (may only withdraw a case, with a reason). */
  actingAsCompliance?: boolean;
  /** The status reason recorded with the change. */
  reason?: string | null;
};

/** federis_model_exception_approvals row cited by a finding's waiver_exception_id. */
export type FindingWaiverException = {
  id: string;
  status: string;
  expiresAt: string | Date | null;
  approvedById: string | null;
  /** The catalog or inventory model id. */
  modelId: string;
};

export type ValidationEvidence = {
  reports: ReadonlyArray<{ status: string; draftAuthorId: string | null }>;
  testExecutionCount: number;
  /** Unresolved CRITICAL findings of the case, each with the exception it cites (null when none). */
  openCriticalFindings: ReadonlyArray<{ findingCode: string; waiver: FindingWaiverException | null }>;
};

export type ValidationDecision = { allowed: true } | { allowed: false; reason: string };

const ALLOWED: ValidationDecision = { allowed: true };
const deny = (reason: string): ValidationDecision => ({ allowed: false, reason });

const isIndependentOfModel = (person: string | null, parties: ValidationParties): boolean =>
  isRealIdentity(person)
  && !sameIdentity(person, parties.ownerId)
  && !parties.developerIds.some((developer) => sameIdentity(person, developer));

/** The assigned validator must be a real person independent of owner, developers and the case creator. */
export const evaluateValidationAssignment = (parties: ValidationParties): ValidationDecision => {
  const result = evaluateIndependence({
    validatorId: parties.validatorId,
    ownerId: parties.ownerId,
    developerIds: parties.developerIds,
    requesterId: parties.creatorId
  });
  if (result.conflicts.length > 0) return deny(result.conflicts.join("; "));
  if (result.unassigned.length > 0) {
    return deny(`validation independence cannot be established: no ${result.unassigned.join(", ")} recorded`);
  }
  return ALLOWED;
};

/**
 * Who may act on a case: the assigned validator, or a PLATFORM_ADMIN who
 * records a reason and is independent in the same way. The assignment is
 * re-checked because the model's owner or developers may have changed.
 */
export const evaluateValidationActor = (parties: ValidationParties, actor: ValidationActor): ValidationDecision =>
  evaluateActor(parties, actor, true);

const evaluateActor = (
  parties: ValidationParties,
  actor: ValidationActor,
  reasonRequired: boolean
): ValidationDecision => {
  const assignment = evaluateValidationAssignment(parties);
  if (!assignment.allowed) return assignment;
  if (sameIdentity(actor.actorId, parties.validatorId)) return ALLOWED;
  if (!actor.actingAsPlatformAdmin) {
    return deny(`only the assigned validator ${parties.validatorId} may act on this validation case`);
  }
  if (reasonRequired && !actor.reason?.trim()) {
    return deny("a PLATFORM_ADMIN acting for the assigned validator must record a reason");
  }
  const result = evaluateIndependence({
    validatorId: actor.actorId,
    ownerId: parties.ownerId,
    developerIds: parties.developerIds,
    requesterId: parties.creatorId
  });
  if (result.conflicts.length > 0) {
    return deny(result.conflicts.map((conflict) => conflict.replace(/^validator /, "acting user ")).join("; "));
  }
  return ALLOWED;
};

/** Withdrawing or rejecting: the validator, or a stand-in with a reason; no independence re-check. */
const evaluateClosingActor = (
  parties: ValidationParties,
  actor: ValidationActor,
  targetStatus: CaseStatus
): ValidationDecision => {
  if (sameIdentity(actor.actorId, parties.validatorId)) return ALLOWED;
  const standIn = actor.actingAsPlatformAdmin
    ? "PLATFORM_ADMIN"
    : targetStatus === "WITHDRAWN" && actor.actingAsCompliance ? "COMPLIANCE user" : null;
  if (standIn === null) {
    return deny(`only the assigned validator ${parties.validatorId} may act on this validation case`);
  }
  if (!actor.reason?.trim()) return deny(`a ${standIn} acting for the assigned validator must record a reason`);
  return ALLOWED;
};

const coversFinding = (
  waiver: FindingWaiverException | null,
  parties: ValidationParties,
  modelIds: readonly string[],
  now: Date
): boolean => {
  if (!waiver || waiver.status !== "ACTIVE") return false;
  // Exceptions are time-bound: one without an expiry never covers.
  const expiresAt = waiver.expiresAt === null ? Number.NaN : new Date(waiver.expiresAt).getTime();
  if (!(expiresAt > now.getTime())) return false;
  if (!modelIds.includes(waiver.modelId)) return false;
  return isIndependentOfModel(waiver.approvedById, parties) && !sameIdentity(waiver.approvedById, parties.validatorId);
};

/** Substance required to enter ACCEPTED / CONDITIONAL_ACCEPTANCE; every unmet condition is reported. */
export const evaluateValidationAcceptance = (input: {
  parties: ValidationParties;
  evidence: ValidationEvidence;
  /** Every id the model is known by (inventory id and catalog id). */
  modelIds: readonly string[];
  now: Date;
}): ValidationDecision => {
  const { parties, evidence } = input;
  const unmet: string[] = [];

  const independentReport = evidence.reports.some((report) =>
    includes(VALIDATION_EVIDENCE_REPORT_STATUSES, report.status)
    && isIndependentOfModel(report.draftAuthorId, parties)
  );
  if (!independentReport) {
    unmet.push("no APPROVED or SUBMITTED validation report authored independently of the model owner and developers");
  }
  if (!(evidence.testExecutionCount > 0)) unmet.push("no test execution recorded for this validation case");
  for (const finding of evidence.openCriticalFindings) {
    if (!coversFinding(finding.waiver, parties, input.modelIds, input.now)) {
      unmet.push(
        `open CRITICAL finding ${finding.findingCode} is not covered by an ACTIVE, unexpired exception for this model approved independently of the model owner, developers and validator`
      );
    }
  }
  return unmet.length > 0 ? deny(unmet.join("; ")) : ALLOWED;
};

/** Every status change: actor rules, then acceptance substance when entering an acceptance status. */
export const evaluateValidationStatusChange = (input: {
  targetStatus: CaseStatus;
  parties: ValidationParties;
  actor: ValidationActor;
  /** Required when the target is an acceptance status; absent evidence never passes. */
  evidence?: ValidationEvidence;
  modelIds: readonly string[];
  now: Date;
}): ValidationDecision => {
  if (includes(VALIDATION_CLOSING_STATUSES, input.targetStatus)) {
    return evaluateClosingActor(input.parties, input.actor, input.targetStatus);
  }
  const actor = evaluateValidationActor(input.parties, input.actor);
  if (!actor.allowed) return actor;
  if (!includes(VALIDATION_ACCEPTANCE_STATUSES, input.targetStatus)) return ALLOWED;
  if (!input.evidence) return deny("validation evidence was not loaded; acceptance is refused");
  return evaluateValidationAcceptance({
    parties: input.parties,
    evidence: input.evidence,
    modelIds: input.modelIds,
    now: input.now
  });
};

/**
 * Recording a test execution or report: same actor rules, on a case that is
 * still open. The row itself names the executor or author, so no separate
 * reason is asked of a PLATFORM_ADMIN here.
 */
export const evaluateValidationEvidenceRecording = (input: {
  caseStatus: CaseStatus;
  parties: ValidationParties;
  actor: ValidationActor;
}): ValidationDecision => {
  if (includes(CLOSED_VALIDATION_STATUSES, input.caseStatus)) {
    return deny(`validation case is ${input.caseStatus}; no further evidence can be recorded`);
  }
  return evaluateActor(input.parties, input.actor, false);
};

/**
 * Recording or correcting a model's owner / developer of record. Neither may
 * be a placeholder ("nobody" is never a party), a reason is required, and the
 * change may not make the validator of an open case the owner or developer.
 */
export const evaluateModelPartiesChange = (input: {
  current: { ownerId: string | null; developerId: string | null };
  next: { ownerId?: string; developerId?: string };
  reason: string;
  /** Cases of this model not in CLOSED_VALIDATION_STATUSES. */
  openCases: ReadonlyArray<{ caseRef: string; validatorId: string }>;
}): ValidationDecision => {
  const { next } = input;
  if (next.ownerId === undefined && next.developerId === undefined) {
    return deny("a parties change must set the owner, the developer or both");
  }
  for (const [role, value] of [["owner", next.ownerId], ["developer", next.developerId]] as const) {
    if (value !== undefined && !isRealIdentity(value)) {
      return deny(`${role} must name a real person or organisation; placeholders such as Unassigned are not accepted`);
    }
  }
  if (!input.reason.trim()) return deny("a change to the model's owner or developer must record a reason");

  const ownerId = next.ownerId ?? input.current.ownerId;
  const developerId = next.developerId ?? input.current.developerId;
  for (const openCase of input.openCases) {
    const validator = openCase.validatorId.trim();
    if (sameIdentity(validator, ownerId)) {
      return deny(`validator ${validator} of open validation case ${openCase.caseRef} would become the model owner`);
    }
    if (sameIdentity(validator, developerId)) {
      return deny(`validator ${validator} of open validation case ${openCase.caseRef} would become the model developer`);
    }
  }
  return ALLOWED;
};

/** Report statuses a reviewer may still decide. */
export const REVIEWABLE_REPORT_STATUSES: readonly ValidationReport["reportStatus"][] = ["DRAFT", "UNDER_REVIEW", "REVIEWED", "SUBMITTED"];

/**
 * Reviewing a validation report (approving it, or sending it back): someone
 * other than its author, independent of the model's owner and developers,
 * on a case that is still open and a report not yet decided.
 */
export const evaluateValidationReportReview = (input: {
  caseStatus: CaseStatus;
  reportStatus: ValidationReport["reportStatus"];
  draftAuthorId: string | null;
  parties: ValidationParties;
  reviewerId: string;
}): ValidationDecision => {
  if (includes(CLOSED_VALIDATION_STATUSES, input.caseStatus)) {
    return deny(`validation case is ${input.caseStatus}; its reports can no longer be reviewed`);
  }
  if (!includes(REVIEWABLE_REPORT_STATUSES, input.reportStatus)) {
    return deny(`a ${input.reportStatus} report is already decided`);
  }
  if (!isRealIdentity(input.reviewerId)) return deny("the reviewer is not identified");
  if (sameIdentity(input.reviewerId, input.draftAuthorId)) return deny("the author of a report cannot review it");
  if (!isIndependentOfModel(input.reviewerId, input.parties)) {
    return deny("the reviewer must be independent of the model owner and developers");
  }
  return ALLOWED;
};
