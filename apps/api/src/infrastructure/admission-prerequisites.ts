import type { PoolClient } from "pg";

import {
  deriveApprovalStatus,
  deriveAttestationStatus,
  deriveValidationStatus,
  evaluateAdmission,
  evaluateProductionReadiness,
  requiredApprovalRole,
  toCatalogTier,
  type AdmissionEnvironment,
  type AdmissionEvaluation,
  type AdmissionPrerequisites,
  type AnyTier,
  type ApprovalStepView,
  type ContinuityPlanView,
  type CatalogTier,
  type ControlProfile,
  type DerivedStatus,
  type GatePolicyStatus,
  type HoldsRole,
  type PassportAttestationType
} from "../domain/mrmf/policy/index.js";
import { MrmfInvariantViolation } from "../domain/mrmf/policy/invariant-error.js";

// Reads every admission prerequisite of a release from the v2 ledger inside
// the caller's transaction, with the manifest and model rows share-locked,
// and evaluates them with the policy kernel (F04). Nothing here trusts a
// status a caller supplied.

export type PolicyStatusLookup = (catalogModelId: string, tenantId: string) => Promise<DerivedStatus<GatePolicyStatus>>;

export type AdmissionPrerequisiteResult = {
  modelId: string;
  modelVersionId: string;
  tier: CatalogTier;
  /** No confirmed risk assessment: evaluated as CRITICAL (fail closed). */
  tierAssumed: boolean;
  prerequisites: AdmissionPrerequisites;
  exceptionStatus: "NONE" | "ACTIVE";
  evaluation: AdmissionEvaluation;
};

/** What approval and admission decisions are evaluated against. */
export type AdmissionGovernance = {
  /** The tenant's control profile (cached runtime governance view). */
  profileFor: (tenantId: string) => ControlProfile;
  /** Role aliases resolved as everywhere else (routes/access-control.ts). */
  holdsRole: HoldsRole;
  /** Runtime policy: whether the linked catalog model passes the runtime eligibility gate. */
  policyStatusFor: PolicyStatusLookup;
  now?: () => Date;
};

export class AdmissionPrerequisiteReader {
  constructor(private readonly deps: AdmissionGovernance) {}

  async read(
    client: PoolClient,
    tenantId: string,
    releaseManifestId: string,
    environment: AdmissionEnvironment
  ): Promise<AdmissionPrerequisiteResult> {
    const now = this.deps.now?.() ?? new Date();
    const manifest = (
      await client.query<{ model_id: string; model_version_id: string; approval_request_id: string | null; rollback_plan: { procedure?: unknown } | null }>(
        `SELECT model_id, model_version_id, approval_request_id, rollback_plan
           FROM federis_release_manifests
          WHERE id = $1 AND tenant_id = $2
          FOR SHARE`,
        [releaseManifestId, tenantId]
      )
    ).rows[0];
    if (!manifest) throw new MrmfInvariantViolation("the release manifest is not in this tenant's ledger");

    const model = (
      await client.query<{ logical_id: string; origin: string; owner_user_id: string | null; developer_user_id: string | null }>(
        `SELECT logical_id, origin, owner_user_id, developer_user_id FROM federis_mrmf_models WHERE id = $1 AND tenant_id = $2 FOR SHARE`,
        [manifest.model_id, tenantId]
      )
    ).rows[0];
    if (!model) throw new MrmfInvariantViolation("the release's model is not in this tenant's inventory");

    const confirmed = (
      await client.query<{ confirmed_tier: AnyTier }>(
        `SELECT confirmed_tier FROM federis_risk_assessments
          WHERE model_id = $1 AND tenant_id = $2 AND confirmed_tier IS NOT NULL
          ORDER BY confirmed_at DESC LIMIT 1`,
        [manifest.model_id, tenantId]
      )
    ).rows[0];
    const tier = confirmed ? toCatalogTier(confirmed.confirmed_tier) : "CRITICAL";
    const profile = this.deps.profileFor(tenantId);
    const controls = profile.byTier[tier];

    const cases = (
      await client.query<{ model_version_id: string | null; status: string }>(
        `SELECT model_version_id, status FROM federis_validation_cases WHERE model_id = $1 AND tenant_id = $2`,
        [manifest.model_id, tenantId]
      )
    ).rows.map((row) => ({ modelVersionId: row.model_version_id, status: row.status }));

    let request: { modelVersionId: string | null; currentState: string } | null = null;
    let steps: ApprovalStepView[] = [];
    if (manifest.approval_request_id) {
      const row = (
        await client.query<{ model_version_id: string | null; current_state: string }>(
          `SELECT model_version_id, current_state FROM federis_approval_requests WHERE id = $1 AND tenant_id = $2`,
          [manifest.approval_request_id, tenantId]
        )
      ).rows[0];
      if (row) {
        request = { modelVersionId: row.model_version_id, currentState: row.current_state };
        steps = (
          await client.query<{
            step_type: ApprovalStepView["stepType"];
            required_role: string;
            assigned_to_id: string | null;
            review_outcome: ApprovalStepView["reviewOutcome"];
            reviewer_roles: string[] | null;
          }>(
            `SELECT step_type, required_role, assigned_to_id, review_outcome, reviewer_roles
               FROM federis_approval_steps WHERE request_id = $1 AND tenant_id = $2 ORDER BY step_number`,
            [manifest.approval_request_id, tenantId]
          )
        ).rows.map((step) => ({
          stepType: step.step_type,
          requiredRole: step.required_role,
          assignedToId: step.assigned_to_id,
          reviewOutcome: step.review_outcome,
          reviewerRoles: step.reviewer_roles
        }));
      }
    }

    const attestations = (
      await client.query<{ attestation_type: string; status: string; valid_from: Date; valid_until: Date | null }>(
        `SELECT attestation_type, status, valid_from, valid_until
           FROM federis_model_passport_attestations WHERE model_id = $1 AND tenant_id = $2`,
        [manifest.model_id, tenantId]
      )
    ).rows.map((row) => ({ attestationType: row.attestation_type, status: row.status, validFrom: row.valid_from, validUntil: row.valid_until }));
    const requiredAttestations: PassportAttestationType[] = [...controls.requiredAttestations];
    // §§47-48: a vendor model also needs its due-diligence attestation.
    const vendor = profile.vendorDueDiligence;
    if (vendor.origins.includes(model.origin) && !requiredAttestations.includes(vendor.attestation)) {
      requiredAttestations.push(vendor.attestation);
    }

    const production = environment === "PRODUCTION" || environment === "DR_FAILOVER";
    const policy: DerivedStatus<GatePolicyStatus> = production
      ? await this.deps.policyStatusFor(model.logical_id, tenantId)
      : { status: "UNKNOWN", unmet: [] };

    const activeExceptions = Number(
      (
        await client.query<{ n: string }>(
          `SELECT count(*) AS n FROM federis_model_exception_approvals
            WHERE tenant_id = $1 AND model_id IN ($2, $3) AND status = 'ACTIVE' AND expires_at > $4`,
          [tenantId, manifest.model_id, model.logical_id, now]
        )
      ).rows[0]?.n ?? 0
    );

    // §§21-22, 36, 43: production readiness.
    let readiness: AdmissionPrerequisites["readiness"] = { status: "NOT_EVALUATED", unmet: [] };
    if (production) {
      const plans = controls.requireExercisedContinuityPlan
        ? (
            await client.query<{ id: string; plan_status: string; has_fallback: boolean; exercised_at: Date | null; objectives_met: boolean | null }>(
              `SELECT p.id, p.plan_status,
                      (p.fallback_model_id IS NOT NULL OR btrim(p.fallback_strategy) <> '') AS has_fallback,
                      e.exercise_date AS exercised_at, e.objectives_met
                 FROM federis_continuity_plans p
                 LEFT JOIN federis_continuity_exercises e ON e.plan_id = p.id AND e.tenant_id = p.tenant_id
                WHERE p.tenant_id = $1 AND p.scope_models ? $2::text`,
              [tenantId, manifest.model_id]
            )
          ).rows
        : [];
      const byPlan = new Map<string, ContinuityPlanView & { exercises: Array<{ exercisedAt: Date; objectivesMet: boolean | null }> }>();
      for (const row of plans) {
        const plan = byPlan.get(row.id) ?? { status: row.plan_status, hasFallback: row.has_fallback, exercises: [] };
        if (row.exercised_at) plan.exercises.push({ exercisedAt: new Date(row.exercised_at), objectivesMet: row.objectives_met });
        byPlan.set(row.id, plan);
      }
      const unmet = evaluateProductionReadiness({
        ownerUserId: model.owner_user_id,
        developerUserId: model.developer_user_id,
        rollbackPlan: manifest.rollback_plan,
        requireExercisedContinuityPlan: controls.requireExercisedContinuityPlan,
        continuityExerciseMaxAgeDays: profile.continuityExerciseMaxAgeDays,
        continuityPlans: [...byPlan.values()],
        now
      });
      readiness = { status: unmet.length === 0 ? "COMPLETE" : "INCOMPLETE", unmet };
    }

    const prerequisites: AdmissionPrerequisites = {
      environment,
      validation: deriveValidationStatus({ cases, manifestVersionId: manifest.model_version_id, environment }),
      approval: deriveApprovalStatus({
        request,
        steps,
        manifestVersionId: manifest.model_version_id,
        requiredRole: requiredApprovalRole(controls),
        holdsRole: this.deps.holdsRole
      }),
      attestation: deriveAttestationStatus({ attestations, required: requiredAttestations, now }),
      policy,
      readiness
    };

    return {
      modelId: manifest.model_id,
      modelVersionId: manifest.model_version_id,
      tier,
      tierAssumed: !confirmed,
      prerequisites,
      exceptionStatus: activeExceptions > 0 ? "ACTIVE" : "NONE",
      evaluation: evaluateAdmission(prerequisites)
    };
  }
}

/** The gate row's checklist: the derived statuses and every unmet prerequisite. */
export const admissionChecklist = (result: AdmissionPrerequisiteResult): Record<string, unknown> => ({
  derivedAt: new Date().toISOString(),
  tier: result.tier,
  tierAssumed: result.tierAssumed,
  modelVersionId: result.modelVersionId,
  validation: result.prerequisites.validation,
  approval: result.prerequisites.approval,
  attestation: result.prerequisites.attestation,
  policy: result.prerequisites.policy,
  readiness: result.prerequisites.readiness,
  evaluation: result.evaluation
});
