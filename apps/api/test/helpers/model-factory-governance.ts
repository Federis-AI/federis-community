import type { ModelRiskTier } from "@federis/contracts";

import {
  governingBusinessCase,
  missingAttestations,
  type AttestationRow,
  type BusinessCaseStatus
} from "../../src/domain/mrmf/model-factory.js";
import type { DatasetLineageStatement } from "../../src/domain/mrmf/model-factory.js";
import type { BusinessCaseInput, PassportAttestationType } from "../../src/domain/mrmf/policy/index.js";
import type {
  ModelFactoryGovernance,
  ModelFactoryGovernanceView,
  RecordedManifest,
  ReleaseManifestFacts
} from "../../src/infrastructure/model-factory-governance.js";
import { getMrmfRuntimeGate } from "../../src/infrastructure/mrmf-runtime-gate.js";

// The ledger side of Model Factory for file-backed tests (no PostgreSQL):
// the same contract as PostgresModelFactoryGovernance, kept per tenant and
// model. The tier's required attestations come from the runtime gate's
// profile in force, as in production. Nothing is approved or attested
// unless the test says so.

type Case = { id: string; status: BusinessCaseStatus; input: BusinessCaseInput; proposedById: string; proposedAt: Date };

export class InMemoryModelFactoryGovernance implements ModelFactoryGovernance {
  readonly cases = new Map<string, Case[]>();
  readonly attestations = new Map<string, AttestationRow[]>();
  readonly lineage = new Map<string, Array<{ input: DatasetLineageStatement; recordedById: string }>>();
  readonly manifests: Array<{ tenantId: string } & ReleaseManifestFacts> = [];
  /** Models with an inventory record (every model a business case was proposed for, plus any the test adds). */
  readonly inventory = new Set<string>();

  constructor(private readonly gates: { rmcbApprovesEveryCase: boolean; everyAttestationHeld: boolean } = { rmcbApprovesEveryCase: false, everyAttestationHeld: false }) {}

  /** For tests about something else: the RMCB approves every business case and every model holds its attestations. */
  static allGatesMet(): InMemoryModelFactoryGovernance {
    return new InMemoryModelFactoryGovernance({ rmcbApprovesEveryCase: true, everyAttestationHeld: true });
  }

  private key = (tenantId: string, logicalId: string) => `${tenantId}\u0000${logicalId}`;

  /** The RMCB admin's decision on the model's open business case. */
  decide(tenantId: string, logicalId: string, status: "APPROVED" | "REJECTED"): void {
    const open = (this.cases.get(this.key(tenantId, logicalId)) ?? []).find((entry) => entry.status === "PROPOSED");
    if (!open) throw new Error(`no business case awaiting a decision for ${logicalId}`);
    open.status = status;
  }

  /** Records current, valid attestations of these types. */
  attest(tenantId: string, logicalId: string, types: readonly string[]): void {
    this.inventory.add(this.key(tenantId, logicalId));
    const rows = this.attestations.get(this.key(tenantId, logicalId)) ?? [];
    rows.push(...types.map((attestationType) => ({ attestationType, status: "VALID", validFrom: new Date(Date.now() - 60_000), validUntil: null })));
    this.attestations.set(this.key(tenantId, logicalId), rows);
  }

  /** Every attestation the tier requires under the profile in force. */
  attestAllRequired(tenantId: string, logicalId: string, tier: ModelRiskTier): void {
    this.attest(tenantId, logicalId, getMrmfRuntimeGate().tierControlsFor(tenantId, tier).requiredAttestations);
  }

  lineageOf(tenantId: string, logicalId: string) {
    return this.lineage.get(this.key(tenantId, logicalId)) ?? [];
  }

  async recordDatasetLineage(tenantId: string, logicalId: string, input: DatasetLineageStatement, recorderId: string) {
    const key = this.key(tenantId, logicalId);
    this.inventory.add(key);
    const recorded = this.lineage.get(key) ?? [];
    if (recorded.some((entry) => entry.input.datasetName === input.datasetName)) return { recorded: true as const, id: `dl-${recorded.length}`, created: false };
    this.lineage.set(key, [...recorded, { input, recordedById: recorderId }]);
    return { recorded: true as const, id: `dl-${recorded.length + 1}`, created: true };
  }

  casesOf(tenantId: string, logicalId: string): Case[] {
    return this.cases.get(this.key(tenantId, logicalId)) ?? [];
  }

  async proposeBusinessCase(tenantId: string, logicalId: string, input: BusinessCaseInput, proposerId: string) {
    const key = this.key(tenantId, logicalId);
    this.inventory.add(key);
    const cases = this.cases.get(key) ?? [];
    const open = cases.find((entry) => entry.status === "APPROVED" || entry.status === "PROPOSED");
    if (open) return { recorded: true as const, id: open.id, created: false };
    const entry: Case = { id: `bc-${cases.length + 1}`, status: this.gates.rmcbApprovesEveryCase ? "APPROVED" : "PROPOSED", input, proposedById: proposerId, proposedAt: new Date() };
    this.cases.set(key, [...cases, entry]);
    return { recorded: true as const, id: entry.id, created: true };
  }

  async businessCaseStatuses(tenantId: string, logicalId: string): Promise<BusinessCaseStatus[]> {
    return this.casesOf(tenantId, logicalId).map((entry) => entry.status);
  }

  async missingAttestations(tenantId: string, logicalId: string, tier: ModelRiskTier) {
    const required = [...getMrmfRuntimeGate().tierControlsFor(tenantId, tier).requiredAttestations] as PassportAttestationType[];
    const key = this.key(tenantId, logicalId);
    if (!this.inventory.has(key)) return { hasInventoryRecord: false, missing: required };
    if (this.gates.everyAttestationHeld) return { hasInventoryRecord: true, missing: [] };
    return { hasInventoryRecord: true, missing: missingAttestations(required, this.attestations.get(key) ?? [], new Date()) };
  }

  async view(tenantId: string, logicalId: string, tier: ModelRiskTier): Promise<ModelFactoryGovernanceView> {
    const { missing, hasInventoryRecord } = await this.missingAttestations(tenantId, logicalId, tier);
    const governing = governingBusinessCase(this.casesOf(tenantId, logicalId));
    return {
      ledgerModelId: hasInventoryRecord ? logicalId : null,
      businessCase: governing
        ? {
            id: governing.id,
            status: governing.status,
            proposedById: governing.proposedById,
            proposedAt: governing.proposedAt.toISOString(),
            decidedById: null,
            decidedAt: null,
            decisionRationale: null,
            rowVersion: 1
          }
        : null,
      datasetLineage: this.lineageOf(tenantId, logicalId).at(-1)?.input.datasetName
        ? { datasetName: this.lineageOf(tenantId, logicalId).at(-1)!.input.datasetName, source: this.lineageOf(tenantId, logicalId).at(-1)!.input.source, licence: this.lineageOf(tenantId, logicalId).at(-1)!.input.licence, recordedAt: new Date().toISOString() }
        : null,
      attestations: { tier, required: [...getMrmfRuntimeGate().tierControlsFor(tenantId, tier).requiredAttestations], missing }
    };
  }

  async recordReleaseManifest(tenantId: string, facts: ReleaseManifestFacts): Promise<RecordedManifest> {
    if (!this.inventory.has(this.key(tenantId, facts.model.id))) return { recorded: false, reason: "the model has no inventory record" };
    this.manifests.push({ tenantId, ...facts });
    return { recorded: true, id: `rel-${this.manifests.length}`, created: true, rollbackToVersionId: null };
  }
}
