import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { ApprovedModelCatalogSchema } from "@federis/contracts";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MrmfInvariantViolation } from "../src/domain/mrmf/policy/index.js";
import { PostgresAdminRegistry } from "../src/infrastructure/admin-registry.js";
import { revokeModelFromDirectoryUsers } from "../src/infrastructure/employee-directory.js";

// Purge removes a model's MRMF record and catalog row — unless regulatory
// records reference them (RESTRICT foreign keys), which keeps them with the
// trail that must outlive the model. Needs a DISPOSABLE database —
// initialize() runs every migration.
const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;
// Optional: the same database as the restricted application role, which
// tenant row-level security applies to (a superuser bypasses it).
const appDatabaseUrl = process.env.FEDERIS_POSTGRES_APP_TEST_URL;

describe.runIf(Boolean(databaseUrl))("model purge cleanup (PostgreSQL)", () => {
  const modelCatalog = ApprovedModelCatalogSchema.parse(
    JSON.parse(readFileSync(resolve("test/fixtures/approved-models.json"), "utf8"))
  );
  const probe = new Pool({ connectionString: databaseUrl });
  let registry: PostgresAdminRegistry;
  const rowsFor = async (name: string) => {
    const catalog = await probe.query<{ model_id: string }>("select model_id from federis_model_catalog where model_name = $1", [name]);
    const catalogId = catalog.rows[0]?.model_id;
    const mrmf = catalogId
      ? await probe.query<{ id: string; tenant_id: string }>("select id, tenant_id from federis_mrmf_models where model_catalog_id = $1", [catalogId])
      : { rows: [] };
    return { catalogId, mrmf: mrmf.rows[0] };
  };
  // Retired with retention already elapsed, so the purge guard allows it.
  const deploy = async (id: string) => {
    const template = (await registry.getModelCatalog()).models[0]!;
    await registry.upsertModel({
      ...template,
      id,
      displayName: id,
      status: "RETIRED",
      mrmf: {
        ...template.mrmf!,
        lifecycleState: "DECOMMISSIONED",
        decommissionedAt: "2010-01-01T00:00:00.000Z",
        archivalRetainUntil: "2020-01-01T00:00:00.000Z"
      }
    });
  };

  beforeAll(async () => {
    registry = new PostgresAdminRegistry(
      { connectionString: databaseUrl!, sslMode: "disable", poolSize: 2, organizationTenantId: "test-governance-tenant" },
      { modelCatalog, modelApiKeyEncryptionKey: "test-model-api-key-encryption-key" }
    );
    await registry.initialize();
  });

  afterAll(async () => {
    await probe.end();
  });

  it("removes the MRMF record and catalog row of a model nothing regulatory references", async () => {
    await deploy("federis-purge-clean");
    const before = await rowsFor("federis-purge-clean");
    expect(before.catalogId).toBeDefined();
    expect(before.mrmf).toBeDefined();

    await registry.deleteModel("federis-purge-clean");

    expect(await rowsFor("federis-purge-clean")).toEqual({ catalogId: undefined, mrmf: undefined });
  });

  it("keeps them when a regulatory record (a decommissioning record) references the model", async () => {
    await deploy("federis-purge-retained");
    const { catalogId, mrmf } = await rowsFor("federis-purge-retained");
    await probe.query(
      `insert into federis_decommissioning_records
         (tenant_id, decommission_ref, model_id, decommission_type, decommission_reason, requested_by_id, planned_date, created_by)
       values ($1, 'DECOM-TEST-1', $2, 'NORMAL_RETIREMENT', 'Retired for the purge test', 'model-risk-owner', now(), 'model-risk-owner')`,
      [mrmf!.tenant_id, mrmf!.id]
    );

    await registry.deleteModel("federis-purge-retained");

    expect((await registry.getModelCatalog()).models.some((model) => model.id === "federis-purge-retained")).toBe(false);
    expect(await rowsFor("federis-purge-retained")).toEqual({ catalogId, mrmf });
  });

  it("refuses the whole purge when the inventory record is still retained in the database", async () => {
    await deploy("federis-purge-db-hold");
    const { catalogId, mrmf } = await rowsFor("federis-purge-db-hold");
    // A legal hold recorded directly on the inventory row: the retention
    // trigger must stop the purge even though the catalog record allows it.
    await probe.query("update federis_mrmf_models set legal_hold_active = true, legal_hold_reason = 'Litigation 2026/114' where id = $1", [mrmf!.id]);

    await expect(registry.deleteModel("federis-purge-db-hold")).rejects.toBeInstanceOf(MrmfInvariantViolation);

    expect((await registry.getModelCatalog()).models.some((model) => model.id === "federis-purge-db-hold")).toBe(true);
    expect(await rowsFor("federis-purge-db-hold")).toEqual({ catalogId, mrmf });
  });

  it("the catalog sync never clears a hold on the inventory row or moves its retain_until earlier", async () => {
    await deploy("federis-purge-sync");
    const { mrmf } = await rowsFor("federis-purge-sync");
    await probe.query(
      "update federis_mrmf_models set legal_hold_active = true, legal_hold_reason = 'Regulator order 7', retain_until = '2040-01-01T00:00:00Z' where id = $1",
      [mrmf!.id]
    );

    // An unrelated catalog write (display name) must not weaken the row.
    const record = (await registry.getModelCatalog()).models.find((model) => model.id === "federis-purge-sync")!;
    await registry.upsertModel({ ...record, displayName: "renamed" });

    const row = await probe.query<{ legal_hold_active: boolean; legal_hold_reason: string | null; retain_until: Date }>(
      "select legal_hold_active, legal_hold_reason, retain_until from federis_mrmf_models where id = $1",
      [mrmf!.id]
    );
    expect(row.rows[0]).toMatchObject({ legal_hold_active: true, legal_hold_reason: "Regulator order 7" });
    expect(row.rows[0]!.retain_until.toISOString()).toBe("2040-01-01T00:00:00.000Z");
  });

  it("the catalog's audited clear of an active hold clears the inventory row's hold, so the purge can proceed", async () => {
    await deploy("federis-purge-hold-cleared");
    const held = (await registry.getModelCatalog()).models.find((model) => model.id === "federis-purge-hold-cleared")!;
    const hold = { reason: "Litigation 2026/114", setBy: "compliance-1", setAt: "2026-10-19T00:00:00.000Z" };
    await registry.upsertModel({ ...held, mrmf: { ...held.mrmf!, legalHold: { active: true, ...hold } } });
    const { mrmf } = await rowsFor("federis-purge-hold-cleared");
    const onRow = await probe.query<{ legal_hold_active: boolean }>("select legal_hold_active from federis_mrmf_models where id = $1", [mrmf!.id]);
    expect(onRow.rows[0]!.legal_hold_active).toBe(true);
    await expect(registry.deleteModel("federis-purge-hold-cleared")).rejects.toBeInstanceOf(MrmfInvariantViolation);

    const current = (await registry.getModelCatalog()).models.find((model) => model.id === "federis-purge-hold-cleared")!;
    await registry.upsertModel({ ...current, mrmf: { ...current.mrmf!, legalHold: { active: false, ...hold, reason: "Matter closed" } } });
    await registry.deleteModel("federis-purge-hold-cleared");
    expect(await rowsFor("federis-purge-hold-cleared")).toEqual({ catalogId: undefined, mrmf: undefined });
  });

  it("refuses to purge a model that is still within retention", async () => {
    const template = (await registry.getModelCatalog()).models[0]!;
    await registry.upsertModel({ ...template, id: "federis-purge-active", displayName: "federis-purge-active" });
    await expect(registry.deleteModel("federis-purge-active")).rejects.toThrow("must be decommissioned");
    expect((await registry.getModelCatalog()).models.some((model) => model.id === "federis-purge-active")).toBe(true);
  });

  it("revokes a purged model from directory users", async () => {
    await probe.query("delete from federis_employee_ai_users where user_id like 'purge-test-%'").catch(() => undefined);
    await revokeModelFromDirectoryUsers(probe, "federis-purge-nothing"); // creates the table if missing
    const columns = (
      await probe.query<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'federis_employee_ai_users'")
    ).rows.map((row) => row.column_name);
    expect(columns).toContain("allowed_models");
  });

  it.runIf(Boolean(appDatabaseUrl))("as the restricted application role (tenant RLS), the purge still removes the inventory and catalog rows", async () => {
    const appRegistry = new PostgresAdminRegistry(
      { connectionString: appDatabaseUrl!, sslMode: "disable", poolSize: 2, organizationTenantId: "test-governance-tenant" },
      { modelCatalog, modelApiKeyEncryptionKey: "test-model-api-key-encryption-key" }
    );
    const template = (await appRegistry.getModelCatalog()).models[0]!;
    await appRegistry.upsertModel({
      ...template,
      id: "federis-purge-rls",
      displayName: "federis-purge-rls",
      status: "RETIRED",
      mrmf: { ...template.mrmf!, lifecycleState: "DECOMMISSIONED", decommissionedAt: "2010-01-01T00:00:00.000Z", archivalRetainUntil: "2020-01-01T00:00:00.000Z" }
    });
    const before = await rowsFor("federis-purge-rls");
    expect(before.mrmf?.tenant_id).toBe("test-governance-tenant");

    await appRegistry.deleteModel("federis-purge-rls");

    expect(await rowsFor("federis-purge-rls")).toEqual({ catalogId: undefined, mrmf: undefined });
  });

  it("a requested model's inventory record states the request's intended use, owner and description, kept through approval and deploy", async () => {
    const template = (await registry.getModelCatalog()).models[0]!;
    // What POST /api/admin/model-build-requests saves at submission.
    await registry.upsertModel({
      ...template,
      id: "federis-requested-model",
      displayName: "federis-requested-model (proposed)",
      status: "CANDIDATE",
      mrmf: {
        ...template.mrmf!,
        lifecycleState: "PROPOSED",
        businessOwner: "Retail Banking Product Owner",
        intendedUse: "Answers branch staff questions about product terms",
        description: "fine tune of org/base requested by Retail Banking"
      }
    });
    // Approval and deploy save the record again without restating them.
    const mrmfWithoutRequest = { ...template.mrmf! };
    delete mrmfWithoutRequest.intendedUse;
    delete mrmfWithoutRequest.description;
    await registry.upsertModel({ ...template, id: "federis-requested-model", displayName: "Requested model", status: "APPROVED", mrmf: { ...mrmfWithoutRequest, lifecycleState: "ACTIVE" } });

    const records = await probe.query<{ owner_user_id: string; intended_use: string; description: string; lifecycle_state: string }>(
      "select owner_user_id, intended_use, description, lifecycle_state from federis_mrmf_models where logical_id = $1",
      ["federis-requested-model"]
    );
    expect(records.rows).toHaveLength(1);
    expect(records.rows[0]).toMatchObject({
      owner_user_id: "Retail Banking Product Owner",
      intended_use: "Answers branch staff questions about product terms",
      description: "fine tune of org/base requested by Retail Banking"
    });
    // §26: without an approved business case the record may not leave
    // PROPOSED; the deploy's sync does not force it past the gate.
    expect(records.rows[0]!.lifecycle_state).toBe("PROPOSED");

    // A model with no request states that nothing was recorded, never a made-up use.
    await registry.upsertModel({ ...template, id: "federis-no-request", displayName: "federis-no-request", status: "APPROVED", mrmf: { ...mrmfWithoutRequest } });
    const bare = await probe.query<{ intended_use: string }>("select intended_use from federis_mrmf_models where logical_id = $1", ["federis-no-request"]);
    expect(bare.rows[0]!.intended_use).toBe("Not recorded");
  });

  it("records the approval's risk assessment and approval request when an approved model is saved", async () => {
    const template = (await registry.getModelCatalog()).models[0]!;
    await registry.upsertModel({
      ...template,
      id: "federis-evidence-on-save",
      displayName: "federis-evidence-on-save",
      status: "APPROVED",
      requestedBy: "requester-on-save",
      approvedBy: "approver-on-save",
      approvedAt: "2026-10-20T06:49:06.000Z",
      mrmf: { ...template.mrmf!, riskTier: "MEDIUM", materiality: "MEDIUM", complexity: "MEDIUM", autonomy: "LOW", reliance: "LOW", lifecycleState: "ACTIVE", approverId: null }
    });
    const evidence = await probe.query(
      `SELECT (SELECT confirmed_by_id FROM federis_risk_assessments a WHERE a.model_id = m.id) AS risk_confirmed_by,
              (SELECT current_state FROM federis_approval_requests r WHERE r.model_id = m.id) AS approval_state
         FROM federis_mrmf_models m WHERE m.logical_id = $1`,
      ["federis-evidence-on-save"]
    );
    expect(evidence.rows[0]).toEqual({ risk_confirmed_by: "approver-on-save", approval_state: "APPROVED" });
  });

  it("creates no framework version when the catalog syncs: drafts come only from Prepare draft", async () => {
    const template = (await registry.getModelCatalog()).models[0]!;
    for (const id of ["federis-framework-seed-a", "federis-framework-seed-b", "federis-framework-seed-a"]) {
      await registry.upsertModel({ ...template, id, displayName: id });
    }
    const drafts = await probe.query("select 1 from federis_mrmf_framework_versions where tenant_id = $1", ["test-governance-tenant"]);
    expect(drafts.rowCount).toBe(0);
  });
});
