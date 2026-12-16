import { randomUUID } from "node:crypto";

import type { ApprovedModelRecord } from "@federis/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";

import { PostgresModelFactoryGovernance } from "../src/infrastructure/model-factory-governance.js";
import { getMrmfRuntimeGate } from "../src/infrastructure/mrmf-runtime-gate.js";
import { createMrmfPgContext, describeIfPg, type MrmfPgContext } from "./helpers/mrmf-pg.js";

// The ledger side of the Model Factory path, as the restricted app role: the
// request's business case, the attestations a deploy needs and the release
// manifest a deploy leaves (RBI MRMF §§26, 36), each scoped to the tenant.
// BDD: bdd-specs/mrmf/lifecycle-workflows.feature, admission.feature.

const businessCase = {
  rationale: "Requested by Retail Banking for: answer product questions",
  objectives: "Answer product questions",
  scope: "Retail Banking, advisory only",
  alternativesConsidered: "Keep the FAQ search.",
  costBenefit: "Saves first-line time for one GPU node.",
  fairnessEthicsAssessment: "Answers do not depend on demographics."
};

describeIfPg("Model Factory governance (PostgreSQL)", () => {
  let context: MrmfPgContext;
  let governance: PostgresModelFactoryGovernance;
  // A second organisation with a model of the same logical id.
  let other: MrmfPgContext;

  beforeAll(() => {
    context = createMrmfPgContext("mf-governance");
    other = createMrmfPgContext("mf-governance-other");
    governance = new PostgresModelFactoryGovernance(context.appPool, "private-cloud");
  });

  afterAll(async () => {
    await context?.close();
    await other?.close();
  });

  const requiredAt = (tenantId: string, tier: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL") =>
    [...getMrmfRuntimeGate().tierControlsFor(tenantId, tier).requiredAttestations];

  it("proposes the request's business case once, and refuses to read another organisation's", async () => {
    const model = await context.seedMrmfModel({ ownerUserId: "owner-1", approvedBusinessCase: false });
    const first = await governance.proposeBusinessCase(context.tenantId, model.logicalId, businessCase, "owner-1");
    expect(first).toMatchObject({ recorded: true, created: true });
    // A second request for the same model does not add another open case.
    const second = await governance.proposeBusinessCase(context.tenantId, model.logicalId, businessCase, "owner-1");
    expect(second).toMatchObject({ recorded: true, created: false });
    expect(await governance.businessCaseStatuses(context.tenantId, model.logicalId)).toEqual(["PROPOSED"]);

    // Another organisation sees no case, and cannot propose one for this model.
    expect(await governance.businessCaseStatuses(other.tenantId, model.logicalId)).toEqual([]);
    expect(await governance.proposeBusinessCase(other.tenantId, model.logicalId, businessCase, "intruder")).toEqual({
      recorded: false,
      reason: "the model has no inventory record"
    });
    const rows = await context.adminPool.query("SELECT proposed_by_id FROM federis_business_cases WHERE tenant_id = $1", [other.tenantId]);
    expect(rows.rowCount).toBe(0);
  });

  const statement = {
    datasetName: "Retail FAQ v2",
    source: "Exported from the bank's FAQ system",
    legalBasis: "Legitimate interest",
    licence: "Proprietary",
    qualityChecks: [{ description: "Duplicates removed" }],
    representativenessNotes: "All retail products"
  };

  it("records the request's dataset lineage once, by the requester, and never across organisations (§28)", async () => {
    const model = await context.seedMrmfModel({ ownerUserId: "owner-1" });
    const first = await governance.recordDatasetLineage(context.tenantId, model.logicalId, statement, "owner-1");
    expect(first).toMatchObject({ recorded: true, created: true });
    const again = await governance.recordDatasetLineage(context.tenantId, model.logicalId, statement, "owner-1");
    expect(again).toMatchObject({ recorded: true, created: false });
    const rows = (await context.adminPool.query(
      "SELECT dataset_name, source, licence, quality_checks, recorded_by_id, model_version_id FROM federis_dataset_lineage WHERE tenant_id = $1 AND model_id = $2 AND dataset_name = 'Retail FAQ v2'",
      [context.tenantId, model.modelId]
    )).rows;
    expect(rows).toEqual([
      { dataset_name: "Retail FAQ v2", source: statement.source, licence: "Proprietary", quality_checks: statement.qualityChecks, recorded_by_id: "owner-1", model_version_id: null }
    ]);
    // A different dataset for the same model is a second record.
    expect(await governance.recordDatasetLineage(context.tenantId, model.logicalId, { ...statement, datasetName: "Retail FAQ v3" }, "owner-1")).toMatchObject({ recorded: true, created: true });

    // The view names the latest lineage; another organisation sees none and cannot record one.
    expect((await governance.view(context.tenantId, model.logicalId, "HIGH")).datasetLineage).toMatchObject({ datasetName: "Retail FAQ v3" });
    expect((await governance.view(other.tenantId, model.logicalId, "HIGH")).datasetLineage).toBeNull();
    expect(await governance.recordDatasetLineage(other.tenantId, model.logicalId, statement, "intruder")).toEqual({
      recorded: false,
      reason: "the model has no inventory record"
    });
    const foreign = await context.adminPool.query("SELECT 1 FROM federis_dataset_lineage WHERE tenant_id = $1", [other.tenantId]);
    expect(foreign.rowCount).toBe(0);
  });

  it("reports a model with no inventory record as having no business case and every attestation missing", async () => {
    const view = await governance.view(context.tenantId, `unknown-${randomUUID()}`, "HIGH");
    expect(view).toMatchObject({ ledgerModelId: null, businessCase: null });
    expect(view.attestations.missing).toEqual(requiredAt(context.tenantId, "HIGH"));
  });

  it("counts only current, valid attestations held in the model's own organisation", async () => {
    const model = await context.seedMrmfModel({ ownerUserId: "owner-1" });
    const required = requiredAt(context.tenantId, "HIGH");
    expect(required.length).toBeGreaterThan(0);
    expect((await governance.missingAttestations(context.tenantId, model.logicalId, "HIGH")).missing).toEqual(required);

    // An expired attestation does not count (dates are fixed: the suite runs on a fixed clock).
    await context.adminPool.query(
      `INSERT INTO federis_model_passport_attestations (tenant_id, model_id, attestation_type, attested_by_id, attested_by, valid_from, valid_until)
       VALUES ($1, $2, $3, 'owner-1', 'owner-1', '2025-01-01', '2026-01-01')`,
      [context.tenantId, model.modelId, required[0]]
    );
    expect((await governance.missingAttestations(context.tenantId, model.logicalId, "HIGH")).missing).toEqual(required);

    // A current one counts for its type only.
    await context.adminPool.query(
      `INSERT INTO federis_model_passport_attestations (tenant_id, model_id, attestation_type, attested_by_id, attested_by, valid_from)
       VALUES ($1, $2, $3, 'owner-1', 'owner-1', '2026-01-01')`,
      [context.tenantId, model.modelId, "OWNER_ACCOUNTABILITY"]
    );
    const after = await governance.missingAttestations(context.tenantId, model.logicalId, "HIGH");
    expect(after.hasInventoryRecord).toBe(true);
    expect(after.missing).toEqual(required.filter((type) => type !== "OWNER_ACCOUNTABILITY"));

    // The other organisation, for a model of the same id, has nothing: every type is missing.
    const foreign = await governance.missingAttestations(other.tenantId, model.logicalId, "HIGH");
    expect(foreign).toEqual({ hasInventoryRecord: false, missing: requiredAt(other.tenantId, "HIGH") });
  });

  it("records a release manifest from the deploy's facts with no digest when none is known, and never across organisations", async () => {
    const model = await context.seedMrmfModel({ ownerUserId: "owner-1" });
    const versionId = randomUUID();
    await context.adminPool.query(
      "INSERT INTO federis_model_versions (version_id, model_id, version_number) VALUES ($1, $2, '1.0.0')",
      [versionId, model.modelCatalogId]
    );
    const record = {
      id: model.logicalId,
      displayName: model.logicalId,
      status: "APPROVED",
      modelVersionId: versionId,
      approvedBy: "platform-admin",
      mrmf: { datasetRef: "dataset://retail-faq-v2" }
    } as unknown as ApprovedModelRecord;
    const facts = {
      model: record,
      artifactUri: "http://vllm.example/v1/chat/completions",
      artifactDigest: null,
      runtime: { runtimeTarget: "vllm", providerModelId: "org/model" },
      createdBy: "devops-1"
    };

    const recorded = await governance.recordReleaseManifest(context.tenantId, facts);
    expect(recorded).toMatchObject({ recorded: true, created: true, rollbackToVersionId: null });
    const row = (
      await context.adminPool.query(
        `SELECT manifest_ref, artifact_digest, release_type, data_manifest, rollback_plan, created_by
           FROM federis_release_manifests WHERE tenant_id = $1 AND model_id = $2`,
        [context.tenantId, model.modelId]
      )
    ).rows;
    expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({
      artifact_digest: null,
      release_type: "INITIAL_RELEASE",
      data_manifest: { datasetRef: "dataset://retail-faq-v2" },
      rollback_plan: null,
      created_by: "devops-1"
    });
    expect(row[0].manifest_ref).toMatch(/^REL-\d{4}-\d{3}$/u);

    // Another organisation has no inventory record for this model, so records nothing for it.
    expect(await governance.recordReleaseManifest(other.tenantId, facts)).toEqual({ recorded: false, reason: "the model has no inventory record" });
    expect((await context.adminPool.query("SELECT 1 FROM federis_release_manifests WHERE tenant_id = $1", [other.tenantId])).rowCount).toBe(0);

    // A later release of another version is an UPDATE whose rollback plan names the previous version.
    const nextVersionId = randomUUID();
    await context.adminPool.query(
      "INSERT INTO federis_model_versions (version_id, model_id, version_number) VALUES ($1, $2, '1.1.0')",
      [nextVersionId, model.modelCatalogId]
    );
    const update = await governance.recordReleaseManifest(context.tenantId, {
      ...facts,
      model: { ...record, modelVersionId: nextVersionId } as ApprovedModelRecord
    });
    expect(update).toMatchObject({ recorded: true, created: true, rollbackToVersionId: versionId });
  });
});
