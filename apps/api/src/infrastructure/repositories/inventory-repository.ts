import type { Pool } from "pg";
import { BaseRepository, type PaginationOptions, type PaginatedResult } from "../base-repository.js";
import type { MRMFModel, ModelUseCase, GovernedDeployment, UseCaseChange } from "../../domain/mrmf/inventory.js";
import { firstFreeCode, recordCodeFromName } from "../../domain/mrmf/record-codes.js";
import {
  CLOSED_VALIDATION_STATUSES,
  evaluateAttestationParty,
  evaluateModelPartiesChange,
  MrmfInvariantViolation,
  type PassportAttestationType
} from "../../domain/mrmf/policy/index.js";

export type PassportAttestation = {
  id: string;
  tenantId: string;
  modelId: string;
  attestationType: PassportAttestationType;
  attestedById: string;
  attestedBy: string;
  attestedAt: Date;
  validFrom: Date;
  validUntil: Date | null;
  evidenceRefs: Record<string, unknown>[];
  status: "VALID" | "EXPIRED" | "REVOKED" | "SUPERSEDED";
  rowVersion: number;
};

export type NewPassportAttestation = {
  attestationType: PassportAttestationType;
  attestedById: string;
  attestedBy: string;
  validFrom: Date;
  validUntil?: Date;
  evidenceRefs: Record<string, unknown>[];
};

export type UpdateModelPartiesInput = {
  ownerUserId?: string;
  developerUserId?: string;
  reason: string;
  expectedRowVersion: number;
};

/** A model version as the ledger forms offer it. */
export type ModelVersionSummary = {
  id: string;
  versionNumber: string;
  versionTag: string | null;
  status: string;
  modelUri: string;
  createdAt: Date;
  isCurrent: boolean;
};

/** Why a use case could not be changed or retired. */
export class UseCaseError extends Error {
  constructor(
    readonly code: "NOT_FOUND" | "RETIRED" | "STALE",
    message: string
  ) {
    super(message);
    this.name = "UseCaseError";
  }
}

// Editable use-case fields and their columns; JSON columns are compared and
// written as JSON. The code, model and registration never change.
const USE_CASE_COLUMNS: Record<keyof UseCaseChange, { column: string; json?: true }> = {
  name: { column: "name" },
  description: { column: "description" },
  decisionType: { column: "decision_type" },
  customerFacing: { column: "customer_facing" },
  approvedChannels: { column: "approved_channels", json: true },
  permittedUsers: { column: "permitted_users", json: true },
  permittedRoles: { column: "permitted_roles", json: true },
  humanOversightMode: { column: "human_oversight_mode" },
  confirmationRequired: { column: "confirmation_required" }
};

export class InventoryRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  async getModel(tenantId: string, id: string): Promise<MRMFModel | null> {
    const result = await this.readQuery<MRMFModel>(tenantId, 
      `SELECT * FROM federis_mrmf_models WHERE id = $1 AND tenant_id::text = $2`,
      [id, tenantId]
    );
    return result.rows[0] || null;
  }

  async getModelByLogicalId(tenantId: string, logicalId: string): Promise<MRMFModel | null> {
    const result = await this.readQuery<MRMFModel>(tenantId, 
      `SELECT * FROM federis_mrmf_models WHERE logical_id = $1 AND tenant_id::text = $2`,
      [logicalId, tenantId]
    );
    return result.rows[0] || null;
  }

  async listModels(
    tenantId: string,
    options?: PaginationOptions & { lifecycleState?: string; modelType?: string }
  ): Promise<PaginatedResult<MRMFModel>> {
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    const conditions = ["tenant_id::text = $1"];
    const values: (string | number)[] = [tenantId];
    let paramCount = 1;

    if (options?.lifecycleState) {
      paramCount++;
      conditions.push(`lifecycle_state = $${paramCount}`);
      values.push(options.lifecycleState);
    }

    if (options?.modelType) {
      paramCount++;
      conditions.push(`model_type = $${paramCount}`);
      values.push(options.modelType);
    }

    const whereClause = conditions.join(" AND ");

    const countResult = await this.readQuery<{ total: number }>(tenantId, 
      `SELECT COUNT(*) as total FROM federis_mrmf_models WHERE ${whereClause}`,
      values
    );

    const result = await this.readQuery<MRMFModel>(tenantId, 
      `SELECT * FROM federis_mrmf_models
       WHERE ${whereClause}
       ORDER BY created_at DESC
       LIMIT $${paramCount + 1} OFFSET $${paramCount + 2}`,
      [...values, limit, offset]
    );

    return {
      items: result.rows,
      total: countResult.rows[0]!.total,
      limit,
      offset
    };
  }

  async updateModelLifecycleState(
    tenantId: string,
    id: string,
    lifecycleState: MRMFModel["lifecycleState"],
    governanceStatus: MRMFModel["governanceStatus"] | undefined,
    expectedRowVersion: number,
    allowedCurrentStates: MRMFModel["lifecycleState"][],
    actorId: string
  ): Promise<MRMFModel | null> {
    return this.withTransaction(tenantId, async (client) => {
      const now = this.now();
      const result = await client.query<MRMFModel>(
        `UPDATE federis_mrmf_models
         SET lifecycle_state = $3,
             governance_status = COALESCE($4, governance_status),
             updated_at = $5,
             row_version = row_version + 1
         WHERE id = $1 AND tenant_id = $2
           AND row_version = $6
           AND lifecycle_state = ANY($7::text[])
         RETURNING *`,
        [id, tenantId, lifecycleState, governanceStatus, now, expectedRowVersion, allowedCurrentStates]
      );

      return result.rows[0] || null;
    }, actorId);
  }

  /**
   * Records or corrects the model's owner / developer of record. Returns null
   * when the model is missing or the row version is stale; throws
   * MrmfInvariantViolation when the kernel refuses. The reason and the
   * previous and new parties go into the audit event.
   */
  async updateModelParties(
    tenantId: string,
    id: string,
    input: UpdateModelPartiesInput,
    actorId: string
  ): Promise<MRMFModel | null> {
    const audit: Record<string, unknown> = { change: "MODEL_PARTIES", reason: input.reason.trim() };
    return this.withTransaction(tenantId, async (client) => {
      const current = await client.query<{ ownerId: string; developerId: string | null; rowVersion: number }>(
        `SELECT owner_user_id AS "ownerId", developer_user_id AS "developerId", row_version AS "rowVersion"
           FROM federis_mrmf_models
          WHERE id = $1 AND tenant_id = $2
          FOR UPDATE`,
        [id, tenantId]
      );
      const model = current.rows[0];
      if (!model || model.rowVersion !== input.expectedRowVersion) return null;
      // Open cases are share-locked so none is created or reassigned meanwhile.
      const openCases = await client.query<{ caseRef: string; validatorId: string }>(
        `SELECT case_ref AS "caseRef", assigned_validator_id AS "validatorId"
           FROM federis_validation_cases
          WHERE tenant_id = $1 AND model_id = $2 AND NOT (status = ANY($3::text[]))
          FOR SHARE`,
        [tenantId, id, CLOSED_VALIDATION_STATUSES]
      );
      const decision = evaluateModelPartiesChange({
        current: { ownerId: model.ownerId, developerId: model.developerId },
        next: {
          ...(input.ownerUserId !== undefined ? { ownerId: input.ownerUserId } : {}),
          ...(input.developerUserId !== undefined ? { developerId: input.developerUserId } : {})
        },
        reason: input.reason,
        openCases: openCases.rows
      });
      if (!decision.allowed) throw new MrmfInvariantViolation(decision.reason);

      const result = await client.query<MRMFModel>(
        `UPDATE federis_mrmf_models
         SET owner_user_id = COALESCE($3, owner_user_id),
             developer_user_id = COALESCE($4, developer_user_id),
             updated_at = $5,
             row_version = row_version + 1
         WHERE id = $1 AND tenant_id = $2 AND row_version = $6
         RETURNING *`,
        [id, tenantId, input.ownerUserId?.trim() ?? null, input.developerUserId?.trim() ?? null, this.now(),
         input.expectedRowVersion]
      );
      // `audit` is read by withTransaction after this operation returns.
      audit.previous = { ownerUserId: model.ownerId, developerUserId: model.developerId };
      audit.next = {
        ownerUserId: input.ownerUserId?.trim() ?? model.ownerId,
        developerUserId: input.developerUserId?.trim() ?? model.developerId
      };
      return result.rows[0] || null;
    }, actorId, audit);
  }

  /**
   * Records a model passport attestation (§§21-22, admission prerequisite).
   * Who may attest what is the policy kernel's rule; a newer attestation of
   * the same type supersedes the current one.
   */
  async createPassportAttestation(
    tenantId: string,
    modelId: string,
    input: NewPassportAttestation
  ): Promise<PassportAttestation | null> {
    return this.withTransaction(tenantId, async (client) => {
      const model = (
        await client.query<{ ownerId: string; developerId: string | null }>(
          `SELECT owner_user_id AS "ownerId", developer_user_id AS "developerId"
             FROM federis_mrmf_models WHERE id = $1 AND tenant_id = $2 FOR SHARE`,
          [modelId, tenantId]
        )
      ).rows[0];
      if (!model) return null;
      const check = evaluateAttestationParty({
        attestationType: input.attestationType,
        attesterId: input.attestedById,
        ownerId: model.ownerId,
        developerId: model.developerId
      });
      if (!check.allowed) throw new MrmfInvariantViolation(check.reason);
      await client.query(
        `UPDATE federis_model_passport_attestations
            SET status = 'SUPERSEDED', row_version = row_version + 1
          WHERE tenant_id = $1 AND model_id = $2 AND attestation_type = $3 AND status = 'VALID'`,
        [tenantId, modelId, input.attestationType]
      );
      const result = await client.query<PassportAttestation>(
        `INSERT INTO federis_model_passport_attestations
           (id, tenant_id, model_id, attestation_type, attested_by_id, attested_by, valid_from, valid_until, evidence_refs)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
         RETURNING *`,
        [this.generateId(), tenantId, modelId, input.attestationType, input.attestedById, input.attestedBy,
         input.validFrom, input.validUntil ?? null, JSON.stringify(input.evidenceRefs)]
      );
      return result.rows[0] || null;
    }, input.attestedById);
  }

  async listPassportAttestations(tenantId: string, modelId: string): Promise<PassportAttestation[]> {
    const result = await this.readQuery<PassportAttestation>(tenantId,
      `SELECT * FROM federis_model_passport_attestations
        WHERE tenant_id = $1 AND model_id = $2
        ORDER BY attested_at DESC`,
      [tenantId, modelId]
    );
    return result.rows;
  }

  /**
   * Registers a use case. Its use case ID (use case code) is derived from its
   * name and unique in the organisation, retired use cases included, so an
   * ID never names two use cases; allocation is serialised per tenant.
   */
  async createUseCase(
    tenantId: string,
    input: Omit<ModelUseCase, "id" | "createdAt" | "updatedAt" | "rowVersion" | "useCaseCode">
  ): Promise<ModelUseCase> {
    return this.withTransaction(tenantId, async (client) => {
      const id = this.generateId();
      const now = this.now();
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`use-case-code:${tenantId}`]);
      const taken = await client.query<{ code: string }>(
        "SELECT use_case_code AS code FROM federis_model_use_cases WHERE tenant_id = $1",
        [tenantId]
      );
      const useCaseCode = firstFreeCode(recordCodeFromName(input.name, "USE-CASE"), taken.rows.map((row) => row.code));

      const result = await client.query<ModelUseCase>(
        `INSERT INTO federis_model_use_cases (
          id, tenant_id, model_id, use_case_code, name, description, decision_type,
          customer_facing, approved_channels, permitted_users, permitted_roles,
          human_oversight_mode, confirmation_required, created_at, created_by, updated_at, row_version
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 1)
        RETURNING *`,
        [
          id, input.tenantId, input.modelId, useCaseCode, input.name, input.description,
          input.decisionType, input.customerFacing, JSON.stringify(input.approvedChannels),
          JSON.stringify(input.permittedUsers), JSON.stringify(input.permittedRoles),
          input.humanOversightMode, input.confirmationRequired, now, input.createdBy, now
        ]
      );

      return result.rows[0]!;
    });
  }

  /** The model's use cases, active first, newest first; retired ones stay listed as history. */
  async listUseCasesForModel(tenantId: string, modelId: string): Promise<ModelUseCase[]> {
    const result = await this.readQuery<ModelUseCase>(tenantId, 
      `SELECT * FROM federis_model_use_cases
       WHERE model_id = $1 AND tenant_id::text = $2
       ORDER BY (retired_at IS NOT NULL), created_at DESC`,
      [modelId, tenantId]
    );
    return result.rows;
  }

  /**
   * Corrects an active use case. `expectedRowVersion` is the version the
   * editor started from: a concurrent change is refused. The audit event
   * records each changed field before and after.
   */
  async updateUseCase(tenantId: string, id: string, change: UseCaseChange, expectedRowVersion: number, actorId: string): Promise<ModelUseCase> {
    const before = await this.getUseCase(tenantId, id);
    if (!before) throw new UseCaseError("NOT_FOUND", "No such use case.");
    if (before.retiredAt) throw new UseCaseError("RETIRED", "A retired use case cannot change; register the use case again instead.");
    const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
    const changes = Object.fromEntries(
      (Object.keys(USE_CASE_COLUMNS) as Array<keyof UseCaseChange>)
        .filter((field) => !same(before[field], change[field]))
        .map((field) => [field, { before: before[field] ?? null, after: change[field] ?? null }])
    );
    return this.withTransaction(
      tenantId,
      async (client) => {
        const fields = Object.entries(USE_CASE_COLUMNS) as Array<[keyof UseCaseChange, { column: string; json?: true }]>;
        const values = fields.map(([field, { json }]) => (json ? JSON.stringify(change[field]) : (change[field] ?? null)));
        const result = await client.query<ModelUseCase>(
          `UPDATE federis_model_use_cases
              SET ${fields.map(([, { column, json }], index) => `${column} = $${index + 4}${json ? "::jsonb" : ""}`).join(", ")},
                  updated_at = NOW(), row_version = row_version + 1
            WHERE tenant_id = $1 AND id = $2 AND row_version = $3 AND retired_at IS NULL
            RETURNING *`,
          [tenantId, id, expectedRowVersion, ...values]
        );
        if (!result.rows[0]) throw new UseCaseError("STALE", "Someone else changed this use case since you opened it; reload and edit again.");
        return result.rows[0];
      },
      actorId,
      { action: "use_case.edited", useCaseCode: before.useCaseCode, changes }
    );
  }

  /**
   * Retires an active use case: it stays as history but no longer decides
   * how the model's answers are overseen. Answers already held for review
   * stay in the queue until a reviewer decides them.
   */
  async retireUseCase(tenantId: string, id: string, reason: string, expectedRowVersion: number, actorId: string): Promise<ModelUseCase> {
    const before = await this.getUseCase(tenantId, id);
    if (!before) throw new UseCaseError("NOT_FOUND", "No such use case.");
    if (before.retiredAt) throw new UseCaseError("RETIRED", "This use case is already retired.");
    return this.withTransaction(
      tenantId,
      async (client) => {
        const result = await client.query<ModelUseCase>(
          `UPDATE federis_model_use_cases
              SET retired_at = NOW(), retired_by = $4, retirement_reason = $5, updated_at = NOW(), row_version = row_version + 1
            WHERE tenant_id = $1 AND id = $2 AND row_version = $3 AND retired_at IS NULL
            RETURNING *`,
          [tenantId, id, expectedRowVersion, actorId, reason]
        );
        if (!result.rows[0]) throw new UseCaseError("STALE", "Someone else changed this use case since you opened it; reload and try again.");
        return result.rows[0];
      },
      actorId,
      { action: "use_case.retired", useCaseCode: before.useCaseCode, reason, humanOversightMode: before.humanOversightMode }
    );
  }

  /**
   * The versions of a ledger model (the catalogue versions of its catalogue
   * entry), newest first; empty when the model is not this tenant's.
   */
  async listModelVersions(tenantId: string, modelId: string): Promise<ModelVersionSummary[]> {
    const result = await this.readQuery<ModelVersionSummary>(
      tenantId,
      `SELECT v.version_id AS id, v.version_number, v.version_tag, v.status, v.model_uri, v.created_at,
              (v.version_id = m.current_version_id) AS is_current
         FROM federis_mrmf_models m
         JOIN federis_model_versions v ON v.model_id = m.model_catalog_id
        WHERE m.tenant_id = $1 AND m.id = $2
        ORDER BY v.created_at DESC`,
      [tenantId, modelId]
    );
    return result.rows;
  }

  /** Whether `versionId` is a version of this tenant's ledger model `modelId`. */
  async isModelVersion(tenantId: string, modelId: string, versionId: string): Promise<boolean> {
    return (await this.listModelVersions(tenantId, modelId)).some((version) => version.id === versionId);
  }

  async getUseCase(tenantId: string, id: string): Promise<ModelUseCase | null> {
    const result = await this.readQuery<ModelUseCase>(tenantId, "SELECT * FROM federis_model_use_cases WHERE tenant_id = $1 AND id = $2", [tenantId, id]);
    return result.rows[0] ?? null;
  }

  async createDeployment(
    tenantId: string,
    input: Omit<GovernedDeployment, "id" | "createdAt" | "updatedAt" | "rowVersion">
  ): Promise<GovernedDeployment> {
    return this.withTransaction(tenantId, async (client) => {
      const id = this.generateId();
      const now = this.now();

      const result = await client.query<GovernedDeployment>(
        `INSERT INTO federis_governed_deployments (
          id, tenant_id, model_version_id, use_case_id, environment, deployment_manifest,
          release_manifest_ref, deployed_at, deployed_by_id, rollout_strategy,
          rollback_target_id, current_status, termination_at, created_at, created_by, updated_at, row_version
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 1)
        RETURNING *`,
        [
          id, input.tenantId, input.modelVersionId, input.useCaseId, input.environment,
          JSON.stringify(input.deploymentManifest), input.releaseManifestRef, input.deployedAt,
          input.deployedById, input.rolloutStrategy, input.rollbackTargetId, input.currentStatus,
          input.terminationAt, now, input.createdBy, now
        ]
      );

      return result.rows[0]!;
    });
  }

  async listDeploymentsForVersion(tenantId: string, modelVersionId: string): Promise<GovernedDeployment[]> {
    const result = await this.readQuery<GovernedDeployment>(tenantId, 
      `SELECT * FROM federis_governed_deployments
       WHERE model_version_id = $1 AND tenant_id::text = $2
       ORDER BY created_at DESC`,
      [modelVersionId, tenantId]
    );
    return result.rows;
  }
}
