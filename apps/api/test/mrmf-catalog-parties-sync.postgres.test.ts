import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  ApprovedModelCatalogSchema,
  type ApprovedModelRecord
} from "@federis/contracts";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresAdminRegistry } from "../src/infrastructure/admin-registry.js";

// The catalog → v2 inventory sync and the model's parties (§§29-32): the
// ledger's owner and developer, once recorded (PATCH .../parties, with its
// independence checks), are never overwritten by a catalog write; the
// catalog only fills a party the ledger lacks, and a fill the independence
// trigger (migration 0122) refuses never stops the rest of the sync.
// Needs a DISPOSABLE database — initialize() runs every migration.
const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;
const tenantId = "parties-sync-tenant";
// Unique per run: the database is shared across runs.
const runId = randomUUID().slice(0, 8);
const id = (name: string): string => `${name}-${runId}`;

describe.runIf(Boolean(databaseUrl))(
  "MRMF catalog parties sync (PostgreSQL)",
  () => {
    const modelCatalog = ApprovedModelCatalogSchema.parse(
      JSON.parse(
        readFileSync(
          resolve("test/fixtures/approved-models.json"),
          "utf8"
        )
      )
    );
    const probe = new Pool({ connectionString: databaseUrl });
    let registry: PostgresAdminRegistry;

    const ledgerRow = async (logicalId: string) =>
      (
        await probe.query<{
          id: string;
          owner_user_id: string | null;
          developer_user_id: string | null;
          retain_until: Date | null;
          origin: string;
        }>(
          "select id, owner_user_id, developer_user_id, retain_until, origin from federis_mrmf_models where tenant_id = $1 and logical_id = $2",
          [tenantId, logicalId]
        )
      ).rows[0]!;

    const upsert = async (
      id: string,
      mrmf: Partial<NonNullable<ApprovedModelRecord["mrmf"]>>,
      record: Partial<Pick<ApprovedModelRecord, "runtimeTarget" | "license">> = {}
    ) => {
      const template = modelCatalog.models[0]!;
      const current = (await registry.getModelCatalog()).models.find(
        (model) => model.id === id
      );
      await registry.upsertModel({
        ...template,
        id,
        displayName: id,
        tenantId,
        ...record,
        mrmf: { ...(current?.mrmf ?? template.mrmf!), ...mrmf }
      } as ApprovedModelRecord);
    };

    beforeAll(async () => {
      registry = new PostgresAdminRegistry(
        {
          connectionString: databaseUrl!,
          sslMode: "disable",
          poolSize: 2,
          organizationTenantId: "test-organization"
        },
        {
          modelCatalog,
          modelApiKeyEncryptionKey: "test-model-api-key-encryption-key"
        }
      );
      await registry.initialize();
    });

    afterAll(async () => {
      await probe.end();
    });

    // The MRMF reports count a tenant's models from the registry catalog.
    it("files the registry catalog row under the model's tenant, claiming a tenant-less one", async () => {
      await probe.query(
        "insert into federis_model_catalog (model_name, model_type) values ($1, 'CUSTOM')",
        [id("registry-tenant")]
      );
      await upsert(id("registry-tenant"), { businessOwner: "owner-a" });
      const rows = await probe.query<{ tenant_id: string | null }>(
        "select tenant_id from federis_model_catalog where model_name = $1",
        [id("registry-tenant")]
      );
      expect(rows.rows).toEqual([{ tenant_id: tenantId }]);
      const ledger = await probe.query<{ covered: boolean }>(
        `select exists (select 1 from federis_mrmf_models m join federis_model_catalog c on c.model_id = m.model_catalog_id
                         where m.tenant_id = $1 and m.logical_id = $2 and c.tenant_id = $1) as covered`,
        [tenantId, id("registry-tenant")]
      );
      expect(ledger.rows[0]!.covered).toBe(true);
    });

    it("records the catalog's owner and developer for a new ledger row", async () => {
      await upsert(id("parties-new"), {
        businessOwner: "owner-a",
        modelDeveloper: "Model Engineering",
        developerId: "dev-a"
      });
      expect(await ledgerRow(id("parties-new"))).toMatchObject({
        owner_user_id: "owner-a",
        developer_user_id: "dev-a"
      });
    });

    it("never overwrites parties the ledger already records", async () => {
      await upsert(id("parties-kept"), {
        businessOwner: "owner-a",
        developerId: "dev-a"
      });
      await probe.query(
        "update federis_mrmf_models set developer_user_id = 'dev-ledger' where tenant_id = $1 and logical_id = $2",
        [tenantId, id("parties-kept")]
      );
      await upsert(id("parties-kept"), {
        businessOwner: "owner-b",
        developerId: "dev-b"
      });
      expect(await ledgerRow(id("parties-kept"))).toMatchObject({
        owner_user_id: "owner-a",
        developer_user_id: "dev-ledger"
      });
    });

    it("fills a party the ledger lacks", async () => {
      await upsert(id("parties-filled"), {
        businessOwner: "Unassigned",
        developerId: "dev-a"
      });
      expect((await ledgerRow(id("parties-filled"))).owner_user_id).toBe(
        "Unassigned"
      );
      await upsert(id("parties-filled"), { businessOwner: "owner-x" });
      expect((await ledgerRow(id("parties-filled"))).owner_user_id).toBe(
        "owner-x"
      );
    });

    it("a catalog owner change that would break validation independence leaves the ledger's parties, and still syncs the rest", async () => {
      await upsert(id("parties-conflict"), {
        businessOwner: "owner-1",
        developerId: "dev-a"
      });
      const row = await ledgerRow(id("parties-conflict"));
      await probe.query(
        `insert into federis_validation_cases
         (tenant_id, case_ref, model_id, validation_purpose, scope_description, validation_method,
          assigned_validator_id, start_date, target_completion_date, created_by)
       values ($1, $3, $2, 'Initial validation', 'Full scope', 'INDEPENDENT', 'val-1', now(), now() + interval '30 days', 'dev-a')`,
        [tenantId, row.id, `VC-${id("parties-conflict")}`]
      );

      // The catalog now names the case's validator as owner, and retires the model.
      await upsert(id("parties-conflict"), {
        businessOwner: "val-1",
        lifecycleState: "DECOMMISSIONED",
        decommissionedAt: "2026-10-01T00:00:00.000Z",
        archivalRetainUntil: "2036-10-01T00:00:00.000Z"
      });
      const after = await ledgerRow(id("parties-conflict"));
      expect(after.owner_user_id).toBe("owner-1");
      expect(after.retain_until?.toISOString()).toBe(
        "2036-10-01T00:00:00.000Z"
      );
    });

    // Model Factory records a downloaded model as the third party's (BDD:
    // third-party.feature); the inventory never files it as INTERNAL.
    it("files a third-party model as OPEN_SOURCE for open weights served here, VENDOR for a provider's API or a vendor licence", async () => {
      await upsert(id("origin-open"), { origin: "THIRD_PARTY" }, { runtimeTarget: "vllm", license: "apache-2.0" });
      expect((await ledgerRow(id("origin-open"))).origin).toBe("OPEN_SOURCE");
      await upsert(id("origin-api"), { origin: "THIRD_PARTY" }, { runtimeTarget: "external_openai", license: "apache-2.0" });
      expect((await ledgerRow(id("origin-api"))).origin).toBe("VENDOR");
      await upsert(id("origin-vendor-licence"), { origin: "THIRD_PARTY" }, { runtimeTarget: "vllm", license: "llama3.1" });
      expect((await ledgerRow(id("origin-vendor-licence"))).origin).toBe("VENDOR");
    });

    it("keeps the ledger origin in step with the catalog on every save, and leaves INTERNAL and HYBRID as they are", async () => {
      await upsert(id("origin-follows"), { origin: "INTERNAL" });
      expect((await ledgerRow(id("origin-follows"))).origin).toBe("INTERNAL");
      await upsert(id("origin-follows"), { origin: "THIRD_PARTY" }, { runtimeTarget: "external_anthropic" });
      expect((await ledgerRow(id("origin-follows"))).origin).toBe("VENDOR");
      await upsert(id("origin-follows"), { origin: "HYBRID" });
      expect((await ledgerRow(id("origin-follows"))).origin).toBe("HYBRID");
    });
  }
);
