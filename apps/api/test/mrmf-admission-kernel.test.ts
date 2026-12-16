import { describe, expect, it } from "vitest";

import {
  BASELINE_CONTROL_PROFILE,
  admissionDecisionPermitted,
  deriveApprovalRequestState,
  deriveApprovalStatus,
  deriveAttestationStatus,
  deriveValidationStatus,
  evaluateAdmission,
  evaluateApprovalStepActor,
  requiredApprovalRole,
  type ApprovalStepView,
  type HoldsRole
} from "../src/domain/mrmf/policy/index.js";

// F04 (D03): admission is derived from the ledger. BDD: bdd-specs/mrmf/admission.feature.

const holds: HoldsRole = (roles, required) => roles.includes(required);
const now = new Date("2026-10-19T00:00:00.000Z");
const V1 = "11111111-1111-4111-8111-111111111111";
const V2 = "22222222-2222-4222-8222-222222222222";

const rmcbApproved: ApprovalStepView = { stepType: "APPROVAL", requiredRole: "RMCB_ADMIN", reviewOutcome: "APPROVED", reviewerRoles: ["RMCB_ADMIN"] };
const request = (extra: Record<string, unknown> = {}) => ({ modelVersionId: V1, currentState: "APPROVED", ...extra });

const complete = BASELINE_CONTROL_PROFILE.byTier.HIGH.requiredAttestations.map((attestationType) => ({
  attestationType,
  status: "VALID",
  validFrom: new Date("2026-01-01T00:00:00.000Z"),
  validUntil: new Date("2027-01-01T00:00:00.000Z")
}));

describe("approval authority and steps", () => {
  it("HIGH/CRITICAL need RMCB approval; LOW/MEDIUM delegated authority", () => {
    expect(requiredApprovalRole(BASELINE_CONTROL_PROFILE.byTier.CRITICAL)).toBe("RMCB_ADMIN");
    expect(requiredApprovalRole(BASELINE_CONTROL_PROFILE.byTier.MEDIUM)).toBe("COMPLIANCE");
  });

  it("only a holder of the step's role who is not the requester may decide it", () => {
    const step: ApprovalStepView = { stepType: "APPROVAL", requiredRole: "RMCB_ADMIN" };
    const base = { step, requesterId: "maker", holdsRole: holds };
    expect(evaluateApprovalStepActor({ ...base, actorId: "rmcb-1", actorRoles: ["RMCB_ADMIN"] })).toEqual({ allowed: true });
    expect(evaluateApprovalStepActor({ ...base, actorId: "c-1", actorRoles: ["COMPLIANCE"] })).toMatchObject({ allowed: false, reason: expect.stringMatching(/RMCB_ADMIN role/) });
    expect(evaluateApprovalStepActor({ ...base, actorId: "maker", actorRoles: ["RMCB_ADMIN"] })).toMatchObject({ allowed: false, reason: expect.stringMatching(/requester/) });
    expect(
      evaluateApprovalStepActor({ ...base, step: { ...step, assignedToId: "rmcb-2" }, actorId: "rmcb-1", actorRoles: ["RMCB_ADMIN"] })
    ).toMatchObject({ allowed: false, reason: expect.stringMatching(/assigned to rmcb-2/) });
    expect(
      evaluateApprovalStepActor({ ...base, step: { ...step, reviewOutcome: "APPROVED" }, actorId: "rmcb-1", actorRoles: ["RMCB_ADMIN"] })
    ).toMatchObject({ allowed: false });
  });

  it("the request follows its steps", () => {
    expect(deriveApprovalRequestState([])).toBe("PENDING_APPROVAL");
    expect(deriveApprovalRequestState([{ stepType: "APPROVAL", requiredRole: "COMPLIANCE" }])).toBe("PENDING_APPROVAL");
    expect(deriveApprovalRequestState([rmcbApproved])).toBe("APPROVED");
    expect(deriveApprovalRequestState([{ ...rmcbApproved, reviewOutcome: "CONDITIONALLY_APPROVED" }])).toBe("CONDITIONALLY_APPROVED");
    expect(deriveApprovalRequestState([rmcbApproved, { stepType: "REVIEW", requiredRole: "COMPLIANCE", reviewOutcome: "REJECTED" }])).toBe("REJECTED");
  });

  it("approval must be for the manifest's version and decided by the required authority", () => {
    const derive = (overrides: Partial<Parameters<typeof deriveApprovalStatus>[0]>) =>
      deriveApprovalStatus({ request: request(), steps: [rmcbApproved], manifestVersionId: V1, requiredRole: "RMCB_ADMIN", holdsRole: holds, ...overrides });
    expect(derive({})).toEqual({ status: "APPROVED", unmet: [] });
    expect(derive({ request: null }).unmet[0]).toMatch(/no approval request/);
    expect(derive({ manifestVersionId: V2 }).unmet[0]).toMatch(/not for the release's model version/);
    expect(derive({ steps: [{ ...rmcbApproved, reviewerRoles: ["COMPLIANCE"] }]}).unmet[0]).toMatch(/RMCB_ADMIN authority/);
    expect(derive({ steps: [{ ...rmcbApproved, requiredRole: "COMPLIANCE", reviewerRoles: ["RMCB_ADMIN"] }] }).status).toBe("PENDING");
    expect(derive({ steps: [{ stepType: "APPROVAL", requiredRole: "RMCB_ADMIN" }] }).status).toBe("PENDING");
    expect(derive({ request: request({ expired: true }) }).status).toBe("EXPIRED");
  });
});

describe("validation and attestation", () => {
  it("production needs an accepted validation of the exact version", () => {
    const derive = (cases: Array<{ modelVersionId: string; status: string }>, environment: "PRODUCTION" | "STAGING" = "PRODUCTION") =>
      deriveValidationStatus({ cases, manifestVersionId: V1, environment });
    expect(derive([{ modelVersionId: V1, status: "ACCEPTED" }])).toEqual({ status: "VALID", conditional: false, unmet: [] });
    expect(derive([{ modelVersionId: V1, status: "CONDITIONAL_ACCEPTANCE" }])).toMatchObject({ status: "VALID", conditional: true });
    expect(derive([{ modelVersionId: V2, status: "ACCEPTED" }])).toMatchObject({ status: "INVALID", unmet: [expect.stringMatching(/no accepted validation/)] });
    expect(derive([{ modelVersionId: V1, status: "IN_PROGRESS" }])).toMatchObject({ status: "INVALID" });
    expect(derive([{ modelVersionId: V1, status: "IN_PROGRESS" }], "STAGING")).toMatchObject({ status: "NOT_REQUIRED", unmet: [] });
    expect(derive([], "STAGING")).toMatchObject({ status: "INVALID", unmet: [expect.stringMatching(/under way/)] });
  });

  it("every required attestation must be valid and current", () => {
    const required = BASELINE_CONTROL_PROFILE.byTier.HIGH.requiredAttestations;
    expect(deriveAttestationStatus({ attestations: complete, required, now })).toEqual({ status: "COMPLETE", unmet: [] });
    expect(deriveAttestationStatus({ attestations: [], required, now }).status).toBe("MISSING");
    expect(deriveAttestationStatus({ attestations: complete.slice(1), required, now }).status).toBe("PARTIAL");
    const expired = complete.map((entry) => ({ ...entry, validUntil: new Date("2026-06-01T00:00:00.000Z") }));
    expect(deriveAttestationStatus({ attestations: expired, required, now }).status).toBe("EXPIRED");
    const revoked = complete.map((entry) => ({ ...entry, status: "REVOKED" }));
    expect(deriveAttestationStatus({ attestations: revoked, required, now }).status).toBe("EXPIRED");
  });
});

describe("admission decision (D03)", () => {
  const ok = {
    validation: { status: "VALID" as const, conditional: false, unmet: [] },
    approval: { status: "APPROVED" as const, unmet: [] },
    attestation: { status: "COMPLETE" as const, unmet: [] },
    policy: { status: "COMPLIANT" as const, unmet: [] },
    readiness: { status: "COMPLETE" as const, unmet: [] }
  };

  it("production also needs readiness: an unrecorded owner or no rollback plan denies it", () => {
    const evaluation = evaluateAdmission({
      environment: "PRODUCTION",
      ...ok,
      readiness: { status: "INCOMPLETE", unmet: ["the release has no rollback plan (§36)"] }
    });
    expect(evaluation).toEqual({ decision: "DENY", unmet: ["the release has no rollback plan (§36)"] });
    // Staging does not need production readiness.
    expect(evaluateAdmission({ environment: "STAGING", ...ok, readiness: { status: "NOT_EVALUATED", unmet: [] } }).decision).toBe("ALLOW");
  });

  it("D03: PENDING approval, MISSING attestation and UNKNOWN policy deny production", () => {
    const evaluation = evaluateAdmission({
      environment: "PRODUCTION",
      validation: ok.validation,
      approval: { status: "PENDING", unmet: ["the approval request is not decided"] },
      attestation: { status: "MISSING", unmet: ["attestation OWNER_ACCOUNTABILITY is missing or not current"] },
      policy: { status: "UNKNOWN", unmet: ["runtime policy could not be evaluated"] },
      readiness: ok.readiness
    });
    expect(evaluation.decision).toBe("DENY");
    expect(evaluation.unmet).toHaveLength(3);
    expect(admissionDecisionPermitted("ALLOW", evaluation)).toMatchObject({ permitted: false });
    expect(admissionDecisionPermitted("DENY", evaluation)).toEqual({ permitted: true });
  });

  it("allows production only when everything is met; conditions carry through", () => {
    expect(evaluateAdmission({ environment: "PRODUCTION", ...ok })).toEqual({ decision: "ALLOW", unmet: [] });
    const conditional = evaluateAdmission({ environment: "PRODUCTION", ...ok, approval: { status: "CONDITIONALLY_APPROVED", unmet: [] } });
    expect(conditional.decision).toBe("ALLOW_WITH_CONDITIONS");
    expect(admissionDecisionPermitted("ALLOW", conditional)).toMatchObject({ permitted: false });
    expect(admissionDecisionPermitted("ALLOW_WITH_CONDITIONS", conditional)).toEqual({ permitted: true });
  });

  it("staging needs validation under way and attestations, not approval or policy", () => {
    const evaluation = evaluateAdmission({
      environment: "STAGING",
      ...ok,
      validation: { status: "NOT_REQUIRED", conditional: false, unmet: [] },
      approval: { status: "PENDING", unmet: ["the approval request is not decided"] },
      policy: { status: "UNKNOWN", unmet: ["runtime policy could not be evaluated"] }
    });
    expect(evaluation).toEqual({ decision: "ALLOW", unmet: [] });
  });
});
