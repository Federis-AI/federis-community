import Fastify from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { DocumentRecord } from "@federis/contracts";
import { dummyDocuments } from "@federis/test-data";
import {
  KnowledgeEmbeddingService,
  KnowledgeEmbeddingStateRepository,
  knowledgeIndexName,
  type KnowledgeIndexStore
} from "../src/infrastructure/knowledge-embedding.js";
import { ModelRegistryService } from "../src/infrastructure/model-registry/model-registry-service.js";
import { ModelRegistryRepository } from "../src/infrastructure/model-registry/model-registry-repository.js";
import { ModelRoleAssignmentRepository } from "../src/infrastructure/model-registry/model-role-assignment-repository.js";
import { modelRegistryAdminRoutes } from "../src/routes/model-registry-admin.js";
import { knowledgeEmbeddingAdminRoutes } from "../src/routes/knowledge-embedding-admin.js";
import { createOrgPg, describeIfOrgPg, type OrgPg } from "./helpers/org-pg.js";

describeIfOrgPg("Knowledge embedding state and admin routes", () => {
  let pg: OrgPg;
  beforeAll(() => {
    pg = createOrgPg();
  });
  afterAll(async () => {
    await pg.close();
  });

  const fixture = () => {
    const repository = new KnowledgeEmbeddingStateRepository(pg.appPool);
    const documents = new Map<string, DocumentRecord[]>();
    const key = (index: string, tenant: string) =>
      JSON.stringify([index, tenant]);
    const adapter = {
      generateEmbeddings: vi.fn(async (texts: string[]) =>
        texts.map(() => [0.5, 0.5])
      )
    };
    const store: KnowledgeIndexStore = {
      listTenantDocuments: async (index, tenant) =>
        documents.get(key(index, tenant)) ?? [],
      indexDocuments: async (target, docs) => {
        await target.adapter.generateEmbeddings(docs.map((doc) => doc.body));
        for (const doc of docs) {
          const k = key(target.index, doc.tenantId!);
          documents.set(k, [
            ...(documents.get(k) ?? []).filter((old) => old.id !== doc.id),
            doc
          ]);
        }
      },
      deleteTenantDocuments: async (index, tenant) => {
        documents.delete(key(index, tenant));
      }
    };
    const service = new KnowledgeEmbeddingService({
      repository,
      store,
      baseIndex: "kb",
      models: async () => ({ adapter, declaredDimensions: 2 }),
      logger: { warn: vi.fn(), error: vi.fn() }
    });
    const seed = (tenant: string, index = "kb") =>
      documents.set(
        key(index, tenant),
        [1, 2].map((chunk) => ({
          ...dummyDocuments[0]!,
          tenantId: tenant,
          id: `shared-parent-chunk-${chunk}`
        }))
      );
    return { repository, service, adapter, store, seed, documents, key };
  };

  it("probes, rebuilds and confirms a switch without changing another tenant's state or vectors", async () => {
    const f = fixture();
    const a = await pg.newTenant("kb-a"),
      b = await pg.newTenant("kb-b");
    f.seed(a);
    f.seed(b);
    expect(await f.service.probe(a, "model-a")).toBe(2);
    await f.service.selectModel(b, "model-a", 2);
    await f.service.whenSettled(b);
    await f.service.confirm(b);
    const bState = await f.service.getState(b);
    expect((await f.service.selectModel(a, "model-a", 2)).switchStatus).toBe(
      "REINDEXING"
    );
    await f.service.whenSettled(a);
    expect(await f.service.getState(a)).toMatchObject({
      switchStatus: "READY",
      activeModelId: null,
      sourceDocuments: 1,
      sourceChunks: 2,
      indexedChunks: 2
    });
    await f.service.confirm(a);
    const old = knowledgeIndexName("kb", "model-a", 2);
    await f.service.selectModel(a, "model-new", 2);
    await f.service.whenSettled(a);
    expect((await f.service.resolve(a)).read?.modelId).toBe("model-a");
    const state = await f.service.confirm(a);
    expect(state).toMatchObject({
      switchStatus: "IDLE",
      activeModelId: "model-new",
      activeDimensions: 2,
      sourceChunks: 2
    });
    expect(await f.store.listTenantDocuments(old, a)).toHaveLength(0);
    expect(
      await f.store.listTenantDocuments(state.activeIndex!, a)
    ).toHaveLength(2);
    expect(await f.store.listTenantDocuments(old, b)).toHaveLength(2);
    expect(await f.service.getState(b)).toEqual(bState);
    const crossRead = await pg.inTenant(b, (client) =>
      client.query(
        "SELECT * FROM federis_knowledge_embedding_state WHERE tenant_id = $1",
        [a]
      )
    );
    const crossWrite = await pg.inTenant(b, (client) =>
      client.query(
        "UPDATE federis_knowledge_embedding_state SET selected_model_id = 'intruder' WHERE tenant_id = $1",
        [a]
      )
    );
    expect(crossRead.rowCount).toBe(0);
    expect(crossWrite.rowCount).toBe(0);
  });

  it("keeps the active model on failure, drops partial target vectors and supports retry/cancel", async () => {
    const f = fixture();
    const tenant = await pg.newTenant();
    f.seed(tenant);
    await f.service.selectModel(tenant, "old", 2);
    await f.service.whenSettled(tenant);
    await f.service.confirm(tenant);
    f.adapter.generateEmbeddings.mockRejectedValueOnce(
      new Error("model offline")
    );
    await f.service.selectModel(tenant, "new", 2);
    await f.service.whenSettled(tenant);
    expect(await f.service.getState(tenant)).toMatchObject({
      activeModelId: "old",
      switchStatus: "FAILED",
      switchError: "model offline"
    });
    expect(
      await f.store.listTenantDocuments(
        knowledgeIndexName("kb", "new", 2),
        tenant
      )
    ).toHaveLength(0);
    expect((await f.service.resolve(tenant)).read?.modelId).toBe("old");
    await f.service.retry(tenant);
    await f.service.whenSettled(tenant);
    expect((await f.service.getState(tenant)).switchStatus).toBe("READY");
    expect(await f.service.cancel(tenant)).toMatchObject({
      selectedModelId: "old",
      activeModelId: "old",
      switchStatus: "IDLE"
    });
  });

  it("refuses a count mismatch and serializes a confirmation with ingestion writes", async () => {
    const f = fixture();
    const tenant = await pg.newTenant();
    f.seed(tenant);
    await f.service.selectModel(tenant, "new", 2);
    await f.service.whenSettled(tenant);
    const target = knowledgeIndexName("kb", "new", 2);
    f.documents.set(f.key(target, tenant), []);
    await expect(f.service.confirm(tenant)).rejects.toMatchObject({
      code: "COUNT_MISMATCH"
    });
    expect((await f.service.getState(tenant)).activeModelId).toBeNull();
    await f.service.retry(tenant);
    await f.service.whenSettled(tenant);
    const secondProcess = new KnowledgeEmbeddingStateRepository(pg.appPool);
    let unblock!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const write = secondProcess.exclusive(tenant, async () => {
      started();
      await gate;
    });
    await entered;
    let confirmed = false;
    const confirm = f.service.confirm(tenant).then(() => {
      confirmed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(confirmed).toBe(false);
    unblock();
    await write;
    await confirm;
    expect(confirmed).toBe(true);
  });

  it("guards routes, rejects a probe before saving and restores the registry selection on cancel", async () => {
    const f = fixture();
    const tenant = await pg.newTenant();
    const other = await pg.newTenant();
    f.seed(tenant);
    const registry = new ModelRegistryService(
      new ModelRegistryRepository(pg.appPool, "on-prem"),
      new ModelRoleAssignmentRepository(pg.appPool),
      async () => true
    );
    const app = Fastify();
    app.decorate("config", { FEDERIS_AUTH_MODE: "keycloak" } as never);
    app.decorate("platform", {
      knowledgeEmbedding: f.service,
      modelRegistryModule: { service: registry }
    } as never);
    app.addHook("onRequest", async (request) => {
      request.authPrincipal = {
        subject: "admin",
        userId: "admin",
        tenantId: String(request.headers["x-tenant"] ?? tenant),
        roles: [String(request.headers["x-role"] ?? "PLATFORM_ADMIN")]
      };
    });
    await app.register(modelRegistryAdminRoutes);
    await app.register(knowledgeEmbeddingAdminRoutes);
    try {
      const save = (embeddingModelId: string) =>
        app.inject({
          method: "PUT",
          url: "/api/admin/model-registry/role-assignment",
          payload: { embeddingModelId }
        });
      f.adapter.generateEmbeddings.mockResolvedValueOnce([[1], [1]]);
      const refused = await save("bad");
      expect(refused.statusCode).toBe(400);
      expect(await registry.getRoleAssignment(tenant)).toBeUndefined();
      f.adapter.generateEmbeddings.mockClear();
      expect((await save("old")).statusCode).toBe(200);
      await f.service.whenSettled(tenant);
      expect(f.adapter.generateEmbeddings).toHaveBeenCalledTimes(2); // One probe and one document batch.
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/admin/knowledge/embedding/confirm"
          })
        ).statusCode
      ).toBe(200);
      expect((await save("new")).statusCode).toBe(200);
      await f.service.whenSettled(tenant);
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/admin/knowledge/embedding/cancel"
          })
        ).statusCode
      ).toBe(200);
      expect((await registry.getRoleAssignment(tenant))?.embeddingModelId).toBe(
        "old"
      );
      const otherState = await app.inject({
        url: "/api/admin/knowledge/embedding",
        headers: { "x-tenant": other }
      });
      expect(otherState.json().state.activeModelId).toBeNull();
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/admin/knowledge/embedding/confirm"
          })
        ).statusCode
      ).toBe(409);
      expect(
        (
          await app.inject({
            url: "/api/admin/knowledge/embedding",
            headers: { "x-role": "DEVELOPER" }
          })
        ).statusCode
      ).toBe(403);
    } finally {
      await app.close();
    }
  });
});
