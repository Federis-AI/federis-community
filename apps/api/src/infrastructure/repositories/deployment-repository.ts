import type { Pool, PoolClient } from "pg";
import { BaseRepository } from "../base-repository.js";
import type { AdmissionGate, ReleaseManifest } from "../../domain/mrmf/deployment.js";
import { admissionDecisionPermitted, MrmfInvariantViolation } from "../../domain/mrmf/policy/index.js";
import { admissionChecklist, type AdmissionPrerequisiteResult } from "../admission-prerequisites.js";
import { allocateReference } from "./record-references.js";

/** Derives a release's prerequisites inside the repository's transaction. */
export type DeriveAdmission = (
  client: PoolClient,
  releaseManifestId: string,
  environment: AdmissionGate["environment"]
) => Promise<AdmissionPrerequisiteResult>;

const gateStatuses = (result: AdmissionPrerequisiteResult) => ({
  validationStatus: result.prerequisites.validation.status,
  approvalStatus: result.prerequisites.approval.status,
  attestationStatus: result.prerequisites.attestation.status,
  exceptionStatus: result.exceptionStatus,
  policyStatus: result.prerequisites.policy.status,
  readinessStatus: result.prerequisites.readiness.status
});

export class DeploymentRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  /** Records a release manifest; without a `manifestRef` the next REL-YYYY-NNN is given. */
  async createReleaseManifest(
    tenantId: string,
    input: Omit<ReleaseManifest, "id" | "createdAt" | "rowVersion" | "manifestRef"> & { manifestRef?: string | undefined }
  ): Promise<ReleaseManifest> {
    return this.withTransaction(tenantId, async (client) => {
      const id = this.generateId();
      const now = this.now();
      const manifestRef = input.manifestRef ?? (await allocateReference(client, tenantId, "releaseManifest", now));
      const result = await client.query<ReleaseManifest>(
        `INSERT INTO federis_release_manifests (
          id, tenant_id, manifest_ref, model_id, model_version_id, use_case_id, release_type,
          artifact_digest, artifact_uri, runtime_manifest, dependency_manifest,
          configuration_manifest, security_manifest, data_manifest, attestation_bundle,
          approval_request_id, approved_at, approved_by_id, approval_digest, created_at, created_by, row_version,
          rollback_plan
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, 1, $22)
        RETURNING *`,
        [id, input.tenantId, manifestRef, input.modelId, input.modelVersionId, input.useCaseId,
         input.releaseType, input.artifactDigest, input.artifactUri, JSON.stringify(input.runtimeManifest),
         JSON.stringify(input.dependencyManifest), JSON.stringify(input.configurationManifest),
         JSON.stringify(input.securityManifest), JSON.stringify(input.dataManifest),
         JSON.stringify(input.attestationBundle), input.approvalRequestId, input.approvedAt,
         input.approvedById, input.approvalDigest, now, input.createdBy,
         input.rollbackPlan ? JSON.stringify(input.rollbackPlan) : null]
      );
      return result.rows[0]!;
    });
  }

  /** A model's release manifests, newest first. */
  async listReleaseManifestsForModel(tenantId: string, modelId: string): Promise<ReleaseManifest[]> {
    const result = await this.readQuery<ReleaseManifest>(
      tenantId,
      "SELECT * FROM federis_release_manifests WHERE tenant_id::text = $1 AND model_id = $2 ORDER BY created_at DESC",
      [tenantId, modelId]
    );
    return result.rows;
  }

  async getReleaseManifest(tenantId: string, id: string): Promise<ReleaseManifest | null> {
    const result = await this.readQuery<ReleaseManifest>(tenantId, 
      `SELECT * FROM federis_release_manifests WHERE id = $1 AND tenant_id::text = $2`,
      [id, tenantId]
    );
    return result.rows[0] || null;
  }

  async approveReleaseManifest(tenantId: string, id: string, approvedById: string, approvalDigest: string): Promise<ReleaseManifest | null> {
    return this.withTransaction(tenantId, async (client) => {
      const now = this.now();
      const result = await client.query<ReleaseManifest>(
        `UPDATE federis_release_manifests 
         SET approved_at = $3, approved_by_id = $4, approval_digest = $5
         WHERE id = $1 AND tenant_id::text = $2
         RETURNING *`,
        [id, tenantId, now, approvedById, approvalDigest]
      );
      return result.rows[0] || null;
    }, approvedById);
  }

  /**
   * Opens a gate for human review with its prerequisite statuses derived
   * from the ledger at creation (F04: never typed by the caller).
   */
  async createAdmissionGate(
    tenantId: string,
    base: Omit<
      AdmissionGate,
      "id" | "createdAt" | "rowVersion" | "validationStatus" | "approvalStatus" | "attestationStatus" | "exceptionStatus" | "policyStatus"
    >,
    derive: DeriveAdmission
  ): Promise<AdmissionGate> {
    return this.withTransaction(tenantId, async (client) => {
      const id = this.generateId();
      const now = this.now();
      const derived = await derive(client, base.releaseManifestId, base.environment);
      const input = {
        ...base,
        ...gateStatuses(derived),
        gateChecklist: { ...base.gateChecklist, prerequisites: admissionChecklist(derived) }
      };
      const result = await client.query<AdmissionGate>(
        `INSERT INTO federis_admission_gates (
          id, tenant_id, gate_ref, release_manifest_id, deployment_id, environment,
          admission_snapshot_id, gate_checklist, validation_status, approval_status,
          attestation_status, exception_status, policy_status, admission_decision,
          decision_rationale, decision_timestamp, decision_by_id, restrictions,
          conditions, monitoring_requirements, human_review_required, human_review_case_id,
          valid_from, valid_until, revoked_at, revocation_reason, evidence_refs, created_at, row_version,
          readiness_status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, 1, $29)
        RETURNING *`,
        [id, input.tenantId, input.gateRef, input.releaseManifestId, input.deploymentId, input.environment,
         input.admissionSnapshotId, JSON.stringify(input.gateChecklist), input.validationStatus,
         input.approvalStatus, input.attestationStatus, input.exceptionStatus, input.policyStatus,
         input.admissionDecision, input.decisionRationale, input.decisionTimestamp, input.decisionById,
         JSON.stringify(input.restrictions), JSON.stringify(input.conditions),
         JSON.stringify(input.monitoringRequirements), input.humanReviewRequired, input.humanReviewCaseId,
         input.validFrom, input.validUntil, input.revokedAt, input.revocationReason,
         JSON.stringify(input.evidenceRefs), now, input.readinessStatus]
      );
      return result.rows[0]!;
    });
  }

  async getAdmissionGate(tenantId: string, id: string): Promise<AdmissionGate | null> {
    const result = await this.readQuery<AdmissionGate>(tenantId, 
      `SELECT * FROM federis_admission_gates WHERE id = $1 AND tenant_id::text = $2`,
      [id, tenantId]
    );
    return result.rows[0] || null;
  }

  async getActiveAdmissionGateForResource(tenantId: string, manifestId: string): Promise<AdmissionGate | null> {
    const result = await this.readQuery<AdmissionGate>(tenantId, 
      `SELECT * FROM federis_admission_gates 
       WHERE release_manifest_id = $1 AND tenant_id::text = $2 
         AND valid_from <= NOW() 
         AND (valid_until IS NULL OR valid_until > NOW())
         AND revoked_at IS NULL
         AND admission_decision IN ('ALLOW', 'ALLOW_WITH_CONDITIONS')
       ORDER BY decision_timestamp DESC 
       LIMIT 1`,
      [manifestId, tenantId]
    );
    return result.rows[0] || null;
  }

  /**
   * The checker's decision (maker-checker): prerequisites are re-derived in
   * the same transaction, and ALLOW / ALLOW_WITH_CONDITIONS is refused (409,
   * listing what is unmet) unless the policy kernel permits it. The derived
   * statuses are stored with the decision.
   */
  async decideAdmissionGate(
    tenantId: string,
    id: string,
    decision: AdmissionGate["admissionDecision"],
    rationale: string,
    actorId: string,
    expectedRowVersion: number,
    derive: DeriveAdmission
  ): Promise<AdmissionGate | null> {
    return this.withTransaction(tenantId, async (client) => {
      const now = this.now();
      const gate = (
        await client.query<{ release_manifest_id: string; environment: AdmissionGate["environment"]; gate_checklist: Record<string, unknown> }>(
          `SELECT release_manifest_id, environment, gate_checklist FROM federis_admission_gates
            WHERE id = $1 AND tenant_id = $2
              AND decision_by_id <> $3
              AND human_review_required = TRUE
              AND revoked_at IS NULL
              AND row_version = $4
            FOR UPDATE`,
          [id, tenantId, actorId, expectedRowVersion]
        )
      ).rows[0];
      if (!gate) return null;

      const derived = await derive(client, gate.release_manifest_id, gate.environment);
      const permitted = admissionDecisionPermitted(decision, derived.evaluation);
      if (!permitted.permitted) throw new MrmfInvariantViolation(permitted.reason);
      const statuses = gateStatuses(derived);

      const result = await client.query<AdmissionGate>(
        `UPDATE federis_admission_gates
         SET admission_decision = $3,
             decision_rationale = $4,
             decision_timestamp = $5,
             decision_by_id = $6,
             human_review_required = FALSE,
             validation_status = $7,
             approval_status = $8,
             attestation_status = $9,
             exception_status = $10,
             policy_status = $11,
             gate_checklist = $12::jsonb,
             readiness_status = $13,
             row_version = row_version + 1
         WHERE id = $1 AND tenant_id = $2
         RETURNING *`,
        [
          id, tenantId, decision, rationale, now, actorId,
          statuses.validationStatus, statuses.approvalStatus, statuses.attestationStatus,
          statuses.exceptionStatus, statuses.policyStatus,
          JSON.stringify({ ...gate.gate_checklist, prerequisites: admissionChecklist(derived) }),
          statuses.readinessStatus
        ]
      );
      return result.rows[0] || null;
    }, actorId);
  }

  async revokeAdmissionGate(
    tenantId: string,
    id: string,
    reason: string,
    actorId: string,
    expectedRowVersion: number
  ): Promise<AdmissionGate | null> {
    return this.withTransaction(tenantId, async (client) => {
      const now = this.now();
      const result = await client.query<AdmissionGate>(
        `UPDATE federis_admission_gates 
         SET revoked_at = $3, revocation_reason = $4, row_version = row_version + 1
         WHERE id = $1 AND tenant_id = $2
           AND revoked_at IS NULL
           AND row_version = $5
         RETURNING *`,
        [id, tenantId, now, reason, expectedRowVersion]
      );
      return result.rows[0] || null;
    }, actorId);
  }
}
