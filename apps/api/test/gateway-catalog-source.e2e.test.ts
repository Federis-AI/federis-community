import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// Authoritative pull source for inference-gateway replicas
// (GET /internal/inference-gateway/model-catalog) and the revision invariant
// behind its ETag — see checkpoint.md "Gateway catalog sync — FINAL
// ARCHITECTURE". File-mode registry; the Postgres registry applies the same
// rules in writeRecord/writeOperations/initialize.
const ROUTE = "/internal/inference-gateway/model-catalog";
const TOKEN = "gateway-catalog-test-token";

describe("GET /internal/inference-gateway/model-catalog", () => {
  let stateDir: string;
  let app: ReturnType<typeof createApp>;

  const build = (overrides: Record<string, string> = {}) =>
    createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(stateDir, "approved-models.json"),
        FEDERIS_ADMIN_OPERATIONS_PATH: join(stateDir, "operations.json"),
        FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY: "test-model-api-key-encryption-key",
        FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: TOKEN,
        ...overrides
      }
    });
  const auth = { authorization: `Bearer ${TOKEN}` };
  const pull = (headers: Record<string, string> = auth) =>
    app.inject({ method: "GET", url: ROUTE, headers });
  const revisionOf = async (): Promise<number> => (await pull()).json().revision;
  const seedModel = async (id: string, extra: Record<string, unknown> = {}) => {
    const catalog = await app.platform.adminRegistry.getModelCatalog();
    const template = catalog.models[0]!;
    return app.platform.adminRegistry.upsertModel({
      ...template,
      id,
      displayName: id,
      status: "APPROVED",
      endpointUrl: undefined,
      apiKey: undefined,
      ...extra
    });
  };

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "federis-gateway-catalog-"));
    app = build();
  });

  afterEach(async () => {
    await app.close();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("returns 503 when no gateway token is configured — never an open route", async () => {
    await app.close();
    app = build({ FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN: "" });
    const response = await pull();
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("models");
  });

  it("rejects missing and wrong bearer tokens", async () => {
    expect((await pull({})).statusCode).toBe(401);
    expect((await pull({ authorization: "Bearer wrong" })).statusCode).toBe(401);
    expect((await pull({ authorization: TOKEN })).statusCode).toBe(401);
  });

  it("serves { revision, catalog } with ETag \"<revision>\" and 304 on If-None-Match", async () => {
    const first = await pull();
    expect(first.statusCode).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    const body = first.json();
    expect(Number.isInteger(body.revision) && body.revision >= 1).toBe(true);
    expect(first.headers.etag).toBe(`"${body.revision}"`);
    expect(Array.isArray(body.catalog.models)).toBe(true);

    for (const ifNoneMatch of [`"${body.revision}"`, `W/"${body.revision}"`, `"0", "${body.revision}"`, "*"]) {
      const revalidated = await pull({ ...auth, "if-none-match": ifNoneMatch });
      expect(revalidated.statusCode).toBe(304);
      expect(revalidated.headers.etag).toBe(`"${body.revision}"`);
      expect(revalidated.body).toBe("");
    }
    expect((await pull({ ...auth, "if-none-match": '"0"' })).statusCode).toBe(200);
  });

  it("every model_catalog write bumps the revision and the payload reflects it", async () => {
    const before = await revisionOf();
    // Retired with retention already elapsed, so deleteModel's purge guard allows it.
    const template = (await app.platform.adminRegistry.getModelCatalog()).models[0]!;
    await seedModel("federis-revision-test-model", {
      mrmf: {
        ...template.mrmf,
        lifecycleState: "DECOMMISSIONED",
        decommissionedAt: "2010-01-01T00:00:00.000Z",
        archivalRetainUntil: "2020-01-01T00:00:00.000Z"
      }
    });
    const afterUpsert = await pull({ ...auth, "if-none-match": `"${before}"` });
    expect(afterUpsert.statusCode).toBe(200);
    expect(afterUpsert.json().revision).toBeGreaterThan(before);
    expect(
      afterUpsert.json().catalog.models.some((m: { id: string }) => m.id === "federis-revision-test-model")
    ).toBe(true);

    const beforeDelete = afterUpsert.json().revision;
    await app.platform.adminRegistry.deleteModel("federis-revision-test-model");
    const afterDelete = await pull();
    expect(afterDelete.json().revision).toBeGreaterThan(beforeDelete);
    expect(
      afterDelete.json().catalog.models.some((m: { id: string }) => m.id === "federis-revision-test-model")
    ).toBe(false);
  });

  it("operations writes bump only when the provider projection changes", async () => {
    const before = await revisionOf();
    await app.platform.adminRegistry.recordOperationEvent(
      { actorId: "platform_admin", reason: "unrelated audit event" },
      "DEVOPS",
      "test.unrelated",
      "test",
      "t1"
    );
    expect(await revisionOf()).toBe(before);

    await seedModel("federis-provider-routed-model");
    const afterModel = await revisionOf();
    await app.platform.adminRegistry.createLlmProviderProfile(
      {
        actorId: "platform_admin",
        reason: "Attach provider for revision test",
        label: "Revision Test Engine",
        providerType: "openai_compatible_api",
        baseUrl: "https://provider.example.test/v1/chat/completions",
        modelIds: ["federis-provider-routed-model"],
        credentialMode: "platform_api_key",
        apiKey: "sk-provider-secret",
        defaultMinClearance: "SECRET",
        autoRegisterModels: false,
        licensePolicy: "ALLOWED",
        sovereigntyMode: "private_network",
        notes: []
      },
      "DEVOPS"
    );
    const afterProvider = await pull();
    expect(afterProvider.json().revision).toBeGreaterThan(afterModel);
    const routed = afterProvider
      .json()
      .catalog.models.find((m: { id: string }) => m.id === "federis-provider-routed-model");
    // Same resolveModelEndpointsFromProviders output the push always sent.
    expect(routed.endpointUrl).toBe("https://provider.example.test/v1/chat/completions");
    expect(routed.apiKey).toBe("sk-provider-secret");
  });

  it("federis-api restart bumps the revision (boot bump)", async () => {
    const before = await revisionOf();
    await app.close();
    app = build();
    expect(await revisionOf()).toBeGreaterThan(before);
  });

  it("never persists upstream credentials in plaintext, including the revision file", async () => {
    await seedModel("federis-keyed-model", {
      endpointUrl: "https://keyed.example.test/v1/chat/completions",
      apiKey: "sk-keyed-model-secret"
    });
    const catalogFile = readFileSync(join(stateDir, "approved-models.json"), "utf8");
    const revisionFile = readFileSync(join(stateDir, "approved-models.json.gateway-revision.json"), "utf8");
    expect(catalogFile).not.toContain("sk-keyed-model-secret");
    expect(revisionFile).not.toContain("sk-keyed-model-secret");
    expect(JSON.parse(revisionFile).revision).toBeGreaterThan(1);
  });
});
