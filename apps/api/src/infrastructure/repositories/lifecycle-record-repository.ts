import type { Pool } from "pg";

import {
  evaluateBusinessCaseDecision,
  missingBusinessCaseParts,
  MrmfInvariantViolation,
  type BusinessCaseInput
} from "../../domain/mrmf/policy/index.js";
import { BaseRepository } from "../base-repository.js";

// RBI MRMF lifecycle records (finding F12, migration 0131): a model's
// business case (§26), decided by someone other than its proposer, and its
// dataset lineage (§28). Every write is audited and notified (BaseRepository).

export type BusinessCase = BusinessCaseInput & {
  id: string;
  tenantId: string;
  modelId: string;
  proposedById: string;
  proposedAt: Date;
  status: "PROPOSED" | "APPROVED" | "REJECTED" | "WITHDRAWN";
  decidedById: string | null;
  decidedAt: Date | null;
  decisionRationale: string | null;
  /** Set when its proposer withdrew it before any decision (migration 0142). */
  withdrawnById: string | null;
  withdrawnAt: Date | null;
  withdrawalReason: string | null;
  rowVersion: number;
};

export type DatasetLineageInput = {
  modelId: string;
  modelVersionId?: string;
  datasetName: string;
  source: string;
  legalBasis: string;
  licence: string;
  qualityChecks: Array<Record<string, unknown>>;
  representativenessNotes: string;
};

export type DatasetLineage = DatasetLineageInput & {
  id: string;
  tenantId: string;
  recordedById: string;
  recordedAt: Date;
};

export class LifecycleRecordRepository extends BaseRepository {
  constructor(pool: Pool, deploymentProfile: string) {
    super(pool, deploymentProfile);
  }

  async proposeBusinessCase(
    tenantId: string,
    modelId: string,
    input: BusinessCaseInput,
    proposerId: string
  ): Promise<BusinessCase> {
    const missing = missingBusinessCaseParts(input);
    if (missing.length > 0)
      throw new MrmfInvariantViolation(
        `the business case is missing: ${missing.join(", ")}`
      );
    return this.withTransaction(
      tenantId,
      async (client) =>
        (
          await client.query<BusinessCase>(
            `INSERT INTO federis_business_cases
               (id, tenant_id, model_id, rationale, objectives, scope, alternatives_considered, cost_benefit,
                fairness_ethics_assessment, proposed_by_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING *`,
            [
              this.generateId(),
              tenantId,
              modelId,
              input.rationale,
              input.objectives,
              input.scope,
              input.alternativesConsidered,
              input.costBenefit,
              input.fairnessEthicsAssessment,
              proposerId
            ]
          )
        ).rows[0]!,
      proposerId
    );
  }

  /** Approves or rejects a PROPOSED business case; null when it is not PROPOSED or the version is stale. */
  async decideBusinessCase(
    tenantId: string,
    id: string,
    decision: "APPROVED" | "REJECTED",
    rationale: string,
    deciderId: string,
    expectedRowVersion: number
  ): Promise<BusinessCase | null> {
    return this.withTransaction(
      tenantId,
      async (client) => {
        const current = (
          await client.query<{ proposed_by_id: string }>(
            `SELECT proposed_by_id FROM federis_business_cases WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [id, tenantId]
          )
        ).rows[0];
        if (!current) return null;
        const errors = evaluateBusinessCaseDecision(
          current.proposed_by_id,
          deciderId
        );
        if (errors.length > 0)
          throw new MrmfInvariantViolation(errors.join("; "));
        return (
          (
            await client.query<BusinessCase>(
              `UPDATE federis_business_cases
                  SET status = $3, decided_by_id = $4, decided_at = now(), decision_rationale = $5, row_version = row_version + 1
                WHERE id = $1 AND tenant_id = $2 AND status = 'PROPOSED' AND row_version = $6
                RETURNING *`,
              [id, tenantId, decision, deciderId, rationale, expectedRowVersion]
            )
          ).rows[0] ?? null
        );
      },
      deciderId
    );
  }

  /**
   * Withdraws a PROPOSED business case: only its proposer, with a reason, and
   * only before a decision. Null when it is not this tenant's, not PROPOSED or
   * the version is stale; refused (invariant) when the caller is not its proposer.
   */
  async withdrawBusinessCase(
    tenantId: string,
    id: string,
    reason: string,
    actorId: string,
    expectedRowVersion: number
  ): Promise<BusinessCase | null> {
    return this.withTransaction(
      tenantId,
      async (client) => {
        const current = (
          await client.query<{ proposed_by_id: string }>(
            `SELECT proposed_by_id FROM federis_business_cases WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
            [id, tenantId]
          )
        ).rows[0];
        if (!current) return null;
        if (current.proposed_by_id.trim().toLowerCase() !== actorId.trim().toLowerCase()) {
          throw new MrmfInvariantViolation("only its proposer may withdraw a business case");
        }
        return (
          (
            await client.query<BusinessCase>(
              `UPDATE federis_business_cases
                  SET status = 'WITHDRAWN', withdrawn_by_id = $3, withdrawn_at = now(), withdrawal_reason = $4,
                      row_version = row_version + 1
                WHERE id = $1 AND tenant_id = $2 AND status = 'PROPOSED' AND row_version = $5
                RETURNING *`,
              [id, tenantId, actorId, reason, expectedRowVersion]
            )
          ).rows[0] ?? null
        );
      },
      actorId,
      { action: "business_case.withdrawn", reason }
    );
  }

  async listBusinessCases(
    tenantId: string,
    modelId: string
  ): Promise<BusinessCase[]> {
    return (
      await this.readQuery<BusinessCase>(
        tenantId,
        `SELECT * FROM federis_business_cases WHERE tenant_id = $1 AND model_id = $2 ORDER BY proposed_at DESC`,
        [tenantId, modelId]
      )
    ).rows;
  }

  async recordDatasetLineage(
    tenantId: string,
    input: DatasetLineageInput,
    recorderId: string
  ): Promise<DatasetLineage> {
    return this.withTransaction(
      tenantId,
      async (client) =>
        (
          await client.query<DatasetLineage>(
            `INSERT INTO federis_dataset_lineage
               (id, tenant_id, model_id, model_version_id, dataset_name, source, legal_basis, licence,
                quality_checks, representativeness_notes, recorded_by_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING *`,
            [
              this.generateId(),
              tenantId,
              input.modelId,
              input.modelVersionId ?? null,
              input.datasetName,
              input.source,
              input.legalBasis,
              input.licence,
              JSON.stringify(input.qualityChecks),
              input.representativenessNotes,
              recorderId
            ]
          )
        ).rows[0]!,
      recorderId
    );
  }

  async listDatasetLineage(
    tenantId: string,
    modelId: string
  ): Promise<DatasetLineage[]> {
    return (
      await this.readQuery<DatasetLineage>(
        tenantId,
        `SELECT * FROM federis_dataset_lineage WHERE tenant_id = $1 AND model_id = $2 ORDER BY recorded_at DESC`,
        [tenantId, modelId]
      )
    ).rows;
  }
}
