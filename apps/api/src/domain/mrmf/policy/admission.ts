import type { PassportAttestationType, TierControls } from "./control-profile.js";
import { isRealIdentity } from "./independence.js";

// RBI MRMF §§12(1), 18(ii), 21, 29-36 (finding F04): whether a release may be
// admitted to an environment is derived from the ledger — the validation of
// the exact model version, the approval of the release, the model passport
// attestations and the runtime policy — never from statuses a caller types.
// Pure functions; infrastructure/admission-prerequisites.ts reads the rows.

export type AdmissionEnvironment = "DEVELOPMENT" | "STAGING" | "PRODUCTION" | "DR_FAILOVER";
export type AdmissionDecision = "ALLOW" | "ALLOW_WITH_CONDITIONS" | "REQUIRE_HUMAN_REVIEW" | "DENY" | "CONTAIN";

/** Whether the role names an actor holds satisfy a required role (aliases resolved by the caller). */
export type HoldsRole = (actorRoles: readonly string[], requiredRole: string) => boolean;

const isProduction = (environment: AdmissionEnvironment): boolean =>
  environment === "PRODUCTION" || environment === "DR_FAILOVER";

// ── Approval ────────────────────────────────────────────────────────────────

export type ApprovalStepOutcome = "APPROVED" | "REJECTED" | "CONDITIONALLY_APPROVED" | "ESCALATED" | "DELEGATED";

export type ApprovalStepView = {
  stepType: "REVIEW" | "APPROVAL" | "ENDORSEMENT" | "ESCALATION" | "DELEGATION";
  requiredRole: string;
  assignedToId?: string | null;
  reviewOutcome?: ApprovalStepOutcome | null;
  /** Roles the reviewer held when they decided (recorded at completion). */
  reviewerRoles?: readonly string[] | null;
};

/** §18(ii): the authority whose approval admits a release of this tier (control profile). */
export const requiredApprovalRole = (controls: TierControls): string => controls.approvalAuthorityRole;

export type ApprovalActorCheck = { allowed: true } | { allowed: false; reason: string };

/** A step assigned to a role rather than a person: "role:<ROLE>" (the notification recipients' form). */
export const ROLE_ASSIGNEE_PREFIX = "role:";
export const roleAssignee = (role: string): string => `${ROLE_ASSIGNEE_PREFIX}${role}`;
const assignedRole = (assignedToId: string): string | null =>
  assignedToId.startsWith(ROLE_ASSIGNEE_PREFIX) ? assignedToId.slice(ROLE_ASSIGNEE_PREFIX.length) : null;

/**
 * Who may decide an approval step: someone who holds the step's required
 * role, is not the requester (maker-checker) and, if the step was assigned,
 * is the assignee or holds the role it was assigned to.
 */
export const evaluateApprovalStepActor = (input: {
  step: ApprovalStepView;
  actorId: string;
  actorRoles: readonly string[];
  requesterId: string;
  holdsRole: HoldsRole;
}): ApprovalActorCheck => {
  const { step, actorId, actorRoles, requesterId, holdsRole } = input;
  if (!isRealIdentity(actorId)) return { allowed: false, reason: "the approver is not identified" };
  if (step.reviewOutcome) return { allowed: false, reason: "the approval step is already decided" };
  if (actorId === requesterId) return { allowed: false, reason: "the requester cannot decide their own approval request" };
  const role = step.assignedToId ? assignedRole(step.assignedToId) : null;
  if (role !== null && !holdsRole(actorRoles, role)) {
    return { allowed: false, reason: `the approval step is assigned to the ${role} role` };
  }
  if (step.assignedToId && role === null && step.assignedToId !== actorId) {
    return { allowed: false, reason: `the approval step is assigned to ${step.assignedToId}` };
  }
  if (!holdsRole(actorRoles, step.requiredRole)) {
    return { allowed: false, reason: `deciding this step requires the ${step.requiredRole} role` };
  }
  return { allowed: true };
};

export type ApprovalRequestState = "PENDING_APPROVAL" | "APPROVED" | "CONDITIONALLY_APPROVED" | "REJECTED";

/** The request follows its steps: any rejection rejects it; every decisive step approved approves it. */
export const deriveApprovalRequestState = (steps: readonly ApprovalStepView[]): ApprovalRequestState => {
  if (steps.some((step) => step.reviewOutcome === "REJECTED")) return "REJECTED";
  const decisive = steps.filter((step) => step.stepType === "APPROVAL" || step.stepType === "ENDORSEMENT");
  if (decisive.length === 0) return "PENDING_APPROVAL";
  const approved = (step: ApprovalStepView) =>
    step.reviewOutcome === "APPROVED" || step.reviewOutcome === "CONDITIONALLY_APPROVED";
  if (!decisive.every(approved)) return "PENDING_APPROVAL";
  return decisive.some((step) => step.reviewOutcome === "CONDITIONALLY_APPROVED") ? "CONDITIONALLY_APPROVED" : "APPROVED";
};

export type GateApprovalStatus = "APPROVED" | "CONDITIONALLY_APPROVED" | "PENDING" | "REJECTED" | "EXPIRED";
export type DerivedStatus<S> = { status: S; unmet: string[] };

/**
 * The release's approval: the request linked to the release manifest, for the
 * manifest's model version, decided through its steps — and, where the tier
 * requires RMCB approval, an approving step decided by someone who held the
 * RMCB role at the time.
 */
export const deriveApprovalStatus = (input: {
  request: { modelVersionId?: string | null; currentState: string; expired?: boolean } | null;
  steps: readonly ApprovalStepView[];
  manifestVersionId: string;
  requiredRole: string;
  holdsRole: HoldsRole;
}): DerivedStatus<GateApprovalStatus> => {
  const { request, steps, manifestVersionId, requiredRole, holdsRole } = input;
  if (!request) return { status: "PENDING", unmet: ["no approval request is linked to the release manifest"] };
  if (request.modelVersionId !== manifestVersionId) {
    return { status: "PENDING", unmet: ["the approval request is not for the release's model version"] };
  }
  if (request.expired || request.currentState === "EXPIRED") return { status: "EXPIRED", unmet: ["the approval has expired"] };
  const state = deriveApprovalRequestState(steps);
  if (state === "REJECTED") return { status: "REJECTED", unmet: ["the release was rejected by an approver"] };
  if (state === "PENDING_APPROVAL") return { status: "PENDING", unmet: ["the approval request is not decided"] };
  const authorised = steps.some(
    (step) =>
      (step.stepType === "APPROVAL" || step.stepType === "ENDORSEMENT") &&
      (step.reviewOutcome === "APPROVED" || step.reviewOutcome === "CONDITIONALLY_APPROVED") &&
      step.requiredRole === requiredRole &&
      holdsRole(step.reviewerRoles ?? [], requiredRole)
  );
  if (!authorised) {
    return { status: "PENDING", unmet: [`no approving step was decided by the ${requiredRole} authority this tier requires`] };
  }
  return { status: state, unmet: [] };
};

// ── Validation ──────────────────────────────────────────────────────────────

export type GateValidationStatus = "VALID" | "INVALID" | "STALE" | "EXPIRED" | "NOT_REQUIRED";

const IN_PROGRESS = new Set(["PLANNED", "IN_PROGRESS", "FINDINGS_REVIEW", "REPORT_DRAFTING", "SUBMISSION_READY", "SUBMITTED"]);

/**
 * §§29-31: production needs a validation accepted for the release's exact
 * model version (a conditional acceptance admits only with conditions);
 * staging needs that version's validation to be under way.
 */
export const deriveValidationStatus = (input: {
  cases: ReadonlyArray<{ modelVersionId?: string | null; status: string }>;
  manifestVersionId: string;
  environment: AdmissionEnvironment;
}): DerivedStatus<GateValidationStatus> & { conditional: boolean } => {
  const forVersion = input.cases.filter((entry) => entry.modelVersionId === input.manifestVersionId);
  if (forVersion.some((entry) => entry.status === "ACCEPTED")) return { status: "VALID", conditional: false, unmet: [] };
  if (forVersion.some((entry) => entry.status === "CONDITIONAL_ACCEPTANCE")) return { status: "VALID", conditional: true, unmet: [] };
  if (input.environment === "DEVELOPMENT") return { status: "NOT_REQUIRED", conditional: false, unmet: [] };
  if (input.environment === "STAGING" && forVersion.some((entry) => IN_PROGRESS.has(entry.status))) {
    return { status: "NOT_REQUIRED", conditional: false, unmet: [] };
  }
  return {
    status: "INVALID",
    conditional: false,
    unmet: [
      input.environment === "STAGING"
        ? "no validation of the release's model version is under way"
        : "no accepted validation of the release's model version"
    ]
  };
};

// ── Attestation ─────────────────────────────────────────────────────────────

export type GateAttestationStatus = "COMPLETE" | "PARTIAL" | "MISSING" | "EXPIRED";

/** Every required passport attestation must be VALID and inside its validity window. */
export const deriveAttestationStatus = (input: {
  attestations: ReadonlyArray<{ attestationType: string; status: string; validFrom: Date; validUntil?: Date | null }>;
  required: readonly PassportAttestationType[];
  now: Date;
}): DerivedStatus<GateAttestationStatus> => {
  const current = (type: string) =>
    input.attestations.some(
      (entry) =>
        entry.attestationType === type &&
        entry.status === "VALID" &&
        entry.validFrom <= input.now &&
        (!entry.validUntil || entry.validUntil > input.now)
    );
  const missing = input.required.filter((type) => !current(type));
  if (missing.length === 0) return { status: "COMPLETE", unmet: [] };
  const unmet = missing.map((type) => `attestation ${type} is missing or not current`);
  if (missing.length === input.required.length) {
    const expiredOnly = missing.every((type) => input.attestations.some((entry) => entry.attestationType === type));
    return { status: expiredOnly ? "EXPIRED" : "MISSING", unmet };
  }
  return { status: "PARTIAL", unmet };
};

// ── Decision ────────────────────────────────────────────────────────────────

export type GatePolicyStatus = "COMPLIANT" | "VIOLATION_DETECTED" | "ERROR" | "UNKNOWN";

export type GateReadinessStatus = "COMPLETE" | "INCOMPLETE" | "NOT_EVALUATED";

export type AdmissionPrerequisites = {
  environment: AdmissionEnvironment;
  validation: DerivedStatus<GateValidationStatus> & { conditional: boolean };
  approval: DerivedStatus<GateApprovalStatus>;
  attestation: DerivedStatus<GateAttestationStatus>;
  policy: DerivedStatus<GatePolicyStatus>;
  /** Production readiness (lifecycle-gates.ts evaluateProductionReadiness); evaluated for production only. */
  readiness: DerivedStatus<GateReadinessStatus>;
};

export type AdmissionEvaluation = { decision: "ALLOW" | "ALLOW_WITH_CONDITIONS" | "DENY"; unmet: string[] };

/**
 * PRODUCTION / DR_FAILOVER: validation, approval, attestation, policy and
 * production readiness all satisfied. STAGING: validation under way and attestations complete.
 * DEVELOPMENT: no prerequisites (not used to serve anyone).
 */
export const evaluateAdmission = (prerequisites: AdmissionPrerequisites): AdmissionEvaluation => {
  const { environment, validation, approval, attestation, policy, readiness } = prerequisites;
  if (environment === "DEVELOPMENT") return { decision: "ALLOW", unmet: [] };
  const unmet = [...validation.unmet, ...attestation.unmet];
  if (isProduction(environment)) unmet.push(...approval.unmet, ...policy.unmet, ...readiness.unmet);
  if (unmet.length > 0) return { decision: "DENY", unmet };
  const conditional = isProduction(environment) && (validation.conditional || approval.status === "CONDITIONALLY_APPROVED");
  return { decision: conditional ? "ALLOW_WITH_CONDITIONS" : "ALLOW", unmet: [] };
};

/** Whether an approver may record `requested` given the evaluation (DENY/CONTAIN are always allowed). */
export const admissionDecisionPermitted = (
  requested: AdmissionDecision,
  evaluation: AdmissionEvaluation
): { permitted: true } | { permitted: false; reason: string } => {
  if (requested === "DENY" || requested === "CONTAIN" || requested === "REQUIRE_HUMAN_REVIEW") return { permitted: true };
  if (evaluation.decision === "DENY") {
    return { permitted: false, reason: `admission prerequisites are not met: ${evaluation.unmet.join("; ")}` };
  }
  if (requested === "ALLOW" && evaluation.decision === "ALLOW_WITH_CONDITIONS") {
    return { permitted: false, reason: "the validation or approval is conditional; admit with conditions" };
  }
  return { permitted: true };
};

// ── Passport attestations ───────────────────────────────────────────────────

/**
 * Who may make an attestation: owner accountability only by the model's
 * owner (§8, §15 first line); validator independence by neither its owner
 * nor its developer (§15 second line).
 */
export const evaluateAttestationParty = (input: {
  attestationType: PassportAttestationType;
  attesterId: string;
  ownerId: string | null | undefined;
  developerId: string | null | undefined;
}): ApprovalActorCheck => {
  const { attestationType, attesterId, ownerId, developerId } = input;
  if (!isRealIdentity(attesterId)) return { allowed: false, reason: "the attester is not identified" };
  if (attestationType === "OWNER_ACCOUNTABILITY" && attesterId !== ownerId) {
    return { allowed: false, reason: "owner accountability is attested by the model owner" };
  }
  if (attestationType === "VALIDATOR_INDEPENDENCE" && (attesterId === ownerId || attesterId === developerId)) {
    return { allowed: false, reason: "validator independence cannot be attested by the model owner or developer" };
  }
  return { allowed: true };
};
