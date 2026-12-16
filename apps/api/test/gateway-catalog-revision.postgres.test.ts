import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { ApprovedModelCatalogSchema } from "@federis/contracts";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresAdminRegistry } from "../src/infrastructure/admin-registry.js";

// Revision invariant for the inference gateway's authoritative catalog
// (migration 0112, admin-registry.ts writeRecord/writeOperations/initialize).
// Needs a DISPOSABLE database — initialize() runs every migration.
const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;

describe.runIf(Boolean(databaseUrl))("gateway catalog revision (PostgreSQL)", () => {
  const modelCatalog = ApprovedModelCatalogSchema.parse(
    JSON.parse(readFileSync(resolve("test/fixtures/approved-models.json"), "utf8"))
  );
  const defaults = { modelCatalog, modelApiKeyEncryptionKey: "test-model-api-key-encryption-key" };
  const newRegistry = () =>
    new PostgresAdminRegistry(
      { connectionString: databaseUrl!, sslMode: "disable", poolSize: 2, organizationTenantId: "test-governance-tenant" },
      defaults
    );
  const probe = new Pool({ connectionString: databaseUrl });
  const storedRevision = async (): Promise<number> =>
    Number(
      (await probe.query<{ revision: string }>("select revision::text from federis_gateway_catalog_revision where id = 1"))
        .rows[0]!.revision
    );
  let registry: PostgresAdminRegistry;

  beforeAll(async () => {
    registry = newRegistry();
    await registry.initialize();
  });

  afterAll(async () => {
    await probe.end();
  });

  it("initialize() bumps once per boot", async () => {
    const before = await storedRevision();
    const second = newRegistry();
    await second.initialize();
    expect(await storedRevision()).toBe(before + 1);
  });

  it("snapshot revision matches the stored counter", async () => {
    const snapshot = await registry.getGatewayCatalogSnapshot();
    expect(snapshot.revision).toBe(await storedRevision());
    expect(Array.isArray(snapshot.catalog.models)).toBe(true);
  });

  it("upsertModel and deleteModel each bump in the same transaction", async () => {
    const template = (await registry.getModelCatalog()).models[0]!;
    const before = await storedRevision();
    // Retired with retention already elapsed, so the purge guard allows the delete.
    await registry.upsertModel({
      ...template,
      id: "federis-pg-revision-model",
      displayName: "pg revision model",
      mrmf: {
        ...template.mrmf!,
        lifecycleState: "DECOMMISSIONED",
        decommissionedAt: "2010-01-01T00:00:00.000Z",
        archivalRetainUntil: "2020-01-01T00:00:00.000Z"
      }
    });
    const afterUpsert = await registry.getGatewayCatalogSnapshot();
    expect(afterUpsert.revision).toBe(before + 1);
    expect(afterUpsert.catalog.models.some((m) => m.id === "federis-pg-revision-model")).toBe(true);

    await registry.deleteModel("federis-pg-revision-model");
    const afterDelete = await registry.getGatewayCatalogSnapshot();
    expect(afterDelete.revision).toBe(before + 2);
    expect(afterDelete.catalog.models.some((m) => m.id === "federis-pg-revision-model")).toBe(false);
  });

  it("operations writes bump only on provider-projection changes", async () => {
    const before = await storedRevision();
    await registry.recordOperationEvent(
      { actorId: "platform_admin", reason: "unrelated audit event" },
      "DEVOPS",
      "test.unrelated",
      "test",
      "t1"
    );
    expect(await storedRevision()).toBe(before);

    await registry.createLlmProviderProfile(
      {
        actorId: "platform_admin",
        reason: "provider for pg revision test",
        label: "PG Revision Engine",
        providerType: "openai_compatible_api",
        baseUrl: "https://pg-provider.example.test/v1/chat/completions",
        modelIds: ["federis-pg-provider-model"],
        credentialMode: "platform_api_key",
        apiKey: "sk-pg-provider-secret",
        defaultMinClearance: "SECRET",
        autoRegisterModels: false,
        licensePolicy: "ALLOWED",
        sovereigntyMode: "private_network",
        notes: []
      },
      "DEVOPS"
    );
    expect(await storedRevision()).toBe(before + 1);

    // Stored encrypted; snapshot decrypts for the gateway.
    const raw = await probe.query<{ payload: unknown }>(
      "select payload from federis_control_plane_records where record_key = 'operations'"
    );
    expect(JSON.stringify(raw.rows[0]!.payload)).not.toContain("sk-pg-provider-secret");
    const snapshot = await registry.getGatewayCatalogSnapshot();
    expect(
      snapshot.operations.llmProviderProfiles.find((p) => p.label === "PG Revision Engine")?.apiKey
    ).toBe("sk-pg-provider-secret");
  });
});
