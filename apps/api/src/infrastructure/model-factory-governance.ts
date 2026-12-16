import type { ApprovedModelRecord, ModelRiskTier } from "@federis/contracts";
import type { Pool } from "pg";

import { approvalFactsOf, evidenceKeys } from "../domain/mrmf/ledger-evidence.js";
import {
  governingBusinessCase,
  type DatasetLineageStatement,
  missingAttestations,
  rollbackPlanFor,
  type AttestationRow,
  type BusinessCaseStatus
} from "../domain/mrmf/model-factory.js";
import type { BusinessCaseInput, PassportAttestationType } from "../domain/mrmf/policy/index.js";
import { BaseRepository } from "./base-repository.js";
import { getMrmfRuntimeGate } from "./mrmf-runtime-gate.js";
import { DeploymentRepository } from "./repositories/deployment-repository.js";
import { LifecycleRecordRepository } from "./repositories/lifecycle-record-repository.js";

// The ledger side of the Model Factory path (domain/mrmf/model-factory.ts):
// the request's business case, the attestations a deploy needs and the
// release manifest a deploy leaves. Writes go through the ledger's own
// repositories, so each is audited and notified like one made by hand.

export type BusinessCaseSummary = {
  id: string;
  status: BusinessCaseStatus;
  proposedById: string;
  proposedAt: string;
  decidedById: string | null;
  decidedAt: string | null;
  decisionRationale: string | null;
  rowVersion: number;
};

export type AttestationChecklist = {
  tier: ModelRiskTier;
  required: PassportAttestationType[];
  missing: PassportAttestationType[];
};

export type DatasetLineageSummary = {
  datasetName: string;
  source: string;
  licence: string;
  recordedAt: string;
};

export type ModelFactoryGovernanceView = {
  /** The inventory record's id (Lifecycle Gates and Ledger Records select the model by it); null without one. */
  ledgerModelId: string | null;
  businessCase: BusinessCaseSummary | null;
  /** The latest §28 lineage recorded for the model (from its request); null when none. */
  datasetLineage: DatasetLineageSummary | null;
  attestations: AttestationChecklist;
};

export type ReleaseManifestFacts = {
  /** The ledger gives the next REL-YYYY-NNN when none is named; a named one is recorded once. */
  manifestRef?: string | undefined;
  model: ApprovedModelRecord;
  artifactUri: string;
  artifactDigest: string | null;
  runtime: Record<string, unknown>;
  createdBy: string;
};

export type RecordedManifest =
  | { recorded: true; id: string; created: boolean; rollbackToVersionId: string | null }
  | { recorded: false; reason: string };

export interface ModelFactoryGovernance {
  /** Proposes the request's business case, unless the model already has one awaiting a decision or approved. */
  proposeBusinessCase(
    tenantId: string,
    logicalId: string,
    input: BusinessCaseInput,
    proposerId: string
  ): Promise<{ recorded: true; id: string; created: boolean } | { recorded: false; reason: string }>;
  businessCaseStatuses(tenantId: string, logicalId: string): Promise<BusinessCaseStatus[]>;
  /** Records the request's §28 dataset lineage, unless the model already has one for that dataset. */
  recordDatasetLineage(
    tenantId: string,
    logicalId: string,
    input: DatasetLineageStatement,
    recorderId: string
  ): Promise<{ recorded: true; id: string; created: boolean } | { recorded: false; reason: string }>;
  missingAttestations(tenantId: string, logicalId: string, tier: ModelRiskTier): Promise<{ hasInventoryRecord: boolean; missing: PassportAttestationType[] }>;
  view(tenantId: string, logicalId: string, tier: ModelRiskTier): Promise<ModelFactoryGovernanceView>;
  recordReleaseManifest(tenantId: string, facts: ReleaseManifestFacts): Promise<RecordedManifest>;
}

type BusinessCaseRow = BusinessCaseSummary & { proposedAt: Date; decidedAt: Date | null };

class ModelFactoryLedgerReads extends BaseRepository {
  async ledgerModelId(tenantId: string, logicalId: string): Promise<string | null> {
    const { rows } = await this.readQuery<{ id: string }>(
      tenantId,
      "SELECT id FROM federis_mrmf_models WHERE tenant_id = $1 AND logical_id = $2",
      [tenantId, logicalId]
    );
    return rows[0]?.id ?? null;
  }

  async latestLineage(tenantId: string, modelId: string): Promise<DatasetLineageSummary | null> {
    const { rows } = await this.readQuery<{ datasetName: string; source: string; licence: string; recordedAt: Date }>(
      tenantId,
      `SELECT dataset_name, source, licence, recorded_at FROM federis_dataset_lineage
        WHERE tenant_id = $1 AND model_id = $2 ORDER BY recorded_at DESC LIMIT 1`,
      [tenantId, modelId]
    );
    const row = rows[0];
    return row ? { datasetName: row.datasetName, source: row.source, licence: row.licence, recordedAt: new Date(row.recordedAt).toISOString() } : null;
  }

  async attestations(tenantId: string, modelId: string): Promise<AttestationRow[]> {
    const { rows } = await this.readQuery<AttestationRow>(
      tenantId,
      `SELECT attestation_type, status, valid_from, valid_until
         FROM federis_model_passport_attestations WHERE tenant_id = $1 AND model_id = $2`,
      [tenantId, modelId]
    );
    return rows.map((row) => ({ ...row, validFrom: new Date(row.validFrom), validUntil: row.validUntil ? new Date(row.validUntil) : null }));
  }

  async manifestByRef(tenantId: string, manifestRef: string): Promise<{ id: string; rollbackPlan: { rollbackToVersionId?: string } | null } | null> {
    const { rows } = await this.readQuery<{ id: string; rollbackPlan: { rollbackToVersionId?: string } | null }>(
      tenantId,
      "SELECT id, rollback_plan FROM federis_release_manifests WHERE tenant_id = $1 AND manifest_ref = $2",
      [tenantId, manifestRef]
    );
    return rows[0] ?? null;
  }

  /** The model's latest release before this one, if any. */
  async previousRelease(tenantId: string, modelId: string): Promise<{ modelVersionId: string } | null> {
    const { rows } = await this.readQuery<{ modelVersionId: string }>(
      tenantId,
      `SELECT model_version_id FROM federis_release_manifests
        WHERE tenant_id = $1 AND model_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [tenantId, modelId]
    );
    return rows[0] ?? null;
  }

  async approvalRequestId(tenantId: string, requestRef: string): Promise<string | null> {
    const { rows } = await this.readQuery<{ id: string }>(
      tenantId,
      "SELECT id FROM federis_approval_requests WHERE tenant_id = $1 AND request_ref = $2",
      [tenantId, requestRef]
    );
    return rows[0]?.id ?? null;
  }

  /** The model's use case when it has exactly one in force; none is chosen among several. */
  async onlyUseCaseId(tenantId: string, modelId: string): Promise<string | null> {
    const { rows } = await this.readQuery<{ id: string }>(
      tenantId,
      "SELECT id FROM federis_model_use_cases WHERE tenant_id = $1 AND model_id = $2 AND retired_at IS NULL",
      [tenantId, modelId]
    );
    return rows.length === 1 ? rows[0]!.id : null;
  }
}

const NO_INVENTORY_RECORD = "the model has no inventory record";

export class PostgresModelFactoryGovernance implements ModelFactoryGovernance {
  private readonly reads: ModelFactoryLedgerReads;
  private readonly lifecycle: LifecycleRecordRepository;
  private readonly deployments: DeploymentRepository;

  constructor(pool: Pool, deploymentProfile: string) {
    this.reads = new ModelFactoryLedgerReads(pool, deploymentProfile);
    this.lifecycle = new LifecycleRecordRepository(pool, deploymentProfile);
    this.deployments = new DeploymentRepository(pool, deploymentProfile);
  }

  private async businessCases(tenantId: string, logicalId: string): Promise<{ modelId: string | null; cases: BusinessCaseRow[] }> {
    const modelId = await this.reads.ledgerModelId(tenantId, logicalId);
    if (!modelId) return { modelId: null, cases: [] };
    const cases = (await this.lifecycle.listBusinessCases(tenantId, modelId)) as unknown as BusinessCaseRow[];
    return { modelId, cases };
  }

  async proposeBusinessCase(tenantId: string, logicalId: string, input: BusinessCaseInput, proposerId: string) {
    const { modelId, cases } = await this.businessCases(tenantId, logicalId);
    if (!modelId) return { recorded: false as const, reason: NO_INVENTORY_RECORD };
    const open = cases.find((entry) => entry.status === "APPROVED" || entry.status === "PROPOSED");
    if (open) return { recorded: true as const, id: open.id, created: false };
    const proposed = await this.lifecycle.proposeBusinessCase(tenantId, modelId, input, proposerId);
    return { recorded: true as const, id: proposed.id, created: true };
  }

  async recordDatasetLineage(tenantId: string, logicalId: string, input: DatasetLineageStatement, recorderId: string) {
    const modelId = await this.reads.ledgerModelId(tenantId, logicalId);
    if (!modelId) return { recorded: false as const, reason: NO_INVENTORY_RECORD };
    const existing = (await this.lifecycle.listDatasetLineage(tenantId, modelId)).find((entry) => entry.datasetName === input.datasetName);
    if (existing) return { recorded: true as const, id: existing.id, created: false };
    const recorded = await this.lifecycle.recordDatasetLineage(tenantId, { ...input, modelId }, recorderId);
    return { recorded: true as const, id: recorded.id, created: true };
  }

  async businessCaseStatuses(tenantId: string, logicalId: string): Promise<BusinessCaseStatus[]> {
    return (await this.businessCases(tenantId, logicalId)).cases.map((entry) => entry.status);
  }

  async missingAttestations(tenantId: string, logicalId: string, tier: ModelRiskTier) {
    const required = [...getMrmfRuntimeGate().tierControlsFor(tenantId, tier).requiredAttestations];
    const modelId = await this.reads.ledgerModelId(tenantId, logicalId);
    if (!modelId) return { hasInventoryRecord: false, missing: required };
    return { hasInventoryRecord: true, missing: missingAttestations(required, await this.reads.attestations(tenantId, modelId), new Date()) };
  }

  async view(tenantId: string, logicalId: string, tier: ModelRiskTier): Promise<ModelFactoryGovernanceView> {
    const { modelId, cases } = await this.businessCases(tenantId, logicalId);
    const required = [...getMrmfRuntimeGate().tierControlsFor(tenantId, tier).requiredAttestations];
    const missing = modelId ? missingAttestations(required, await this.reads.attestations(tenantId, modelId), new Date()) : required;
    const governing = governingBusinessCase(cases);
    return {
      ledgerModelId: modelId,
      businessCase: governing
        ? {
            id: governing.id,
            status: governing.status,
            proposedById: governing.proposedById,
            proposedAt: new Date(governing.proposedAt).toISOString(),
            decidedById: governing.decidedById,
            decidedAt: governing.decidedAt ? new Date(governing.decidedAt).toISOString() : null,
            decisionRationale: governing.decisionRationale,
            rowVersion: governing.rowVersion
          }
        : null,
      datasetLineage: modelId ? await this.reads.latestLineage(tenantId, modelId) : null,
      attestations: { tier, required, missing }
    };
  }

  async recordReleaseManifest(tenantId: string, facts: ReleaseManifestFacts): Promise<RecordedManifest> {
    const modelId = await this.reads.ledgerModelId(tenantId, facts.model.id);
    if (!modelId) return { recorded: false, reason: NO_INVENTORY_RECORD };
    if (!facts.model.modelVersionId) return { recorded: false, reason: "the model has no version record" };
    const existing = facts.manifestRef ? await this.reads.manifestByRef(tenantId, facts.manifestRef) : null;
    if (existing) {
      return { recorded: true, id: existing.id, created: false, rollbackToVersionId: existing.rollbackPlan?.rollbackToVersionId ?? null };
    }
    const previous = await this.reads.previousRelease(tenantId, modelId);
    const previousVersionId = previous && previous.modelVersionId !== facts.model.modelVersionId ? previous.modelVersionId : null;
    const approval = approvalFactsOf(facts.model);
    const approvalRef = "skip" in approval ? null : evidenceKeys(facts.model.id, approval.approvedAt, null).approval;
    const approvalRequestId = approvalRef ? await this.reads.approvalRequestId(tenantId, approvalRef) : null;
    const useCaseId = await this.reads.onlyUseCaseId(tenantId, modelId);
    const manifest = await this.deployments.createReleaseManifest(tenantId, {
      tenantId,
      ...(facts.manifestRef ? { manifestRef: facts.manifestRef } : {}),
      modelId,
      modelVersionId: facts.model.modelVersionId,
      ...(useCaseId ? { useCaseId } : {}),
      releaseType: previous ? "UPDATE" : "INITIAL_RELEASE",
      artifactDigest: facts.artifactDigest,
      artifactUri: facts.artifactUri,
      runtimeManifest: facts.runtime,
      dependencyManifest: {},
      configurationManifest: {},
      securityManifest: {},
      dataManifest: facts.model.mrmf?.datasetRef ? { datasetRef: facts.model.mrmf.datasetRef } : {},
      attestationBundle: {},
      rollbackPlan: rollbackPlanFor(previousVersionId),
      ...(approvalRequestId ? { approvalRequestId } : {}),
      createdBy: facts.createdBy
    });
    return { recorded: true, id: manifest.id, created: true, rollbackToVersionId: previousVersionId };
  }
}
