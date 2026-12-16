import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";

import { ModelRegistryRepository } from "../src/infrastructure/model-registry/model-registry-repository.js";
import { ModelRoleAssignmentRepository } from "../src/infrastructure/model-registry/model-role-assignment-repository.js";
import { ModelRegistryService } from "../src/infrastructure/model-registry/model-registry-service.js";

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;

describe.runIf(Boolean(databaseUrl))("Model Registry against PostgreSQL", () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const suffix = randomUUID().replace(/-/g, "_").slice(0, 12);
  const tenantA = `tenant_modelreg_a_${suffix}`;
  const tenantB = `tenant_modelreg_b_${suffix}`;

  const service = new ModelRegistryService(
    new ModelRegistryRepository(pool, "on-prem"),
    new ModelRoleAssignmentRepository(pool)
  );

  afterAll(async () => {
    await pool.end();
  });

  it("registers a model, assigns it to a role, and resolves it", async () => {
    const model = await service.registerModel(tenantA, {
      modelId: "chat-model-1",
      displayName: "Chat Model 1",
      capability: "chat_completion",
      description: "test model"
    });
    expect(model.status).toBe("active");

    const result = await service.setRoleAssignment(tenantA, { intentClassificationModelId: "chat-model-1" });
    expect(result.ok).toBe(true);

    const resolved = await service.resolveModelForRole(tenantA, "intent_classification");
    expect(resolved).toBe("chat-model-1");
  });

  it("re-registering the same modelId upserts rather than duplicating", async () => {
    await service.registerModel(tenantA, {
      modelId: "chat-model-1",
      displayName: "Chat Model 1 (renamed)",
      capability: "chat_completion",
      description: "updated"
    });
    const models = await service.listModels(tenantA);
    const matches = models.filter((m) => m.modelId === "chat-model-1");
    expect(matches).toHaveLength(1);
    expect(matches[0]?.displayName).toBe("Chat Model 1 (renamed)");
  });

  it("rejects assigning an embedding model to the intent_classification role", async () => {
    await service.registerModel(tenantA, {
      modelId: "embed-model-1",
      displayName: "Embed Model 1",
      capability: "embedding",
      description: "",
      embeddingDimensions: 768
    });
    const result = await service.setRoleAssignment(tenantA, { intentClassificationModelId: "embed-model-1" });
    expect(result.ok).toBe(false);
  });

  it("enforces RLS: tenant B cannot see or assign tenant A's models", async () => {
    const modelsForB = await service.listModels(tenantB);
    expect(modelsForB.find((m) => m.modelId === "chat-model-1")).toBeUndefined();

    const result = await service.setRoleAssignment(tenantB, { intentClassificationModelId: "chat-model-1" });
    expect(result.ok).toBe(false);

    const resolved = await service.resolveModelForRole(tenantB, "intent_classification");
    expect(resolved).toBeUndefined();
  });

  it("deactivating a model makes it unassignable", async () => {
    await service.deactivateModel(tenantA, "chat-model-1");
    const result = await service.setRoleAssignment(tenantA, { searchModelId: "chat-model-1" });
    expect(result.ok).toBe(false);
  });

});
