import { describe, expect, it } from "vitest";
import type { RegisteredModel, ModelRoleAssignment } from "@federis/contracts";
import { ModelRegistryService } from "../src/infrastructure/model-registry/model-registry-service.js";
import type { ModelRegistryRepository } from "../src/infrastructure/model-registry/model-registry-repository.js";
import type { ModelRoleAssignmentRepository } from "../src/infrastructure/model-registry/model-role-assignment-repository.js";

const makeModel = (overrides: Partial<RegisteredModel>): RegisteredModel => ({
  id: `id-${overrides.modelId}`,
  tenantId: "tenant_1",
  modelId: "model-a",
  displayName: "Model A",
  capability: "chat_completion",
  description: "",
  status: "active",
  rowVersion: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides
});

const fakeRepos = (models: RegisteredModel[]) => {
  const byModelId = new Map(models.map((m) => [m.modelId, m]));
  let assignment: ModelRoleAssignment | undefined;

  const registryRepository = {
    getByModelId: async (_tenantId: string, modelId: string) => byModelId.get(modelId),
    list: async () => [...byModelId.values()],
    register: async () => {
      throw new Error("not used in these tests");
    },
    update: async () => undefined,
    deactivate: async () => undefined
  } as unknown as ModelRegistryRepository;

  const roleAssignmentRepository = {
    get: async () => assignment,
    upsert: async (tenantId: string, patch: Record<string, unknown>) => {
      assignment = {
        tenantId,
        ...(assignment ?? {}),
        ...(patch.intentClassificationModelId !== undefined
          ? { intentClassificationModelId: patch.intentClassificationModelId ?? undefined }
          : {}),
        ...(patch.embeddingModelId !== undefined ? { embeddingModelId: patch.embeddingModelId ?? undefined } : {}),
        ...(patch.searchModelId !== undefined ? { searchModelId: patch.searchModelId ?? undefined } : {}),
        updatedAt: new Date().toISOString()
      } as ModelRoleAssignment;
      return assignment;
    }
  } as unknown as ModelRoleAssignmentRepository;

  return { registryRepository, roleAssignmentRepository };
};

describe("ModelRegistryService.setRoleAssignment", () => {
  it("accepts a chat_completion model for intent_classification and search, and an embedding model for embedding", async () => {
    const chatModel = makeModel({ modelId: "chat-1", capability: "chat_completion" });
    const embedModel = makeModel({ modelId: "embed-1", capability: "embedding" });
    const { registryRepository, roleAssignmentRepository } = fakeRepos([chatModel, embedModel]);
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository);

    const result = await service.setRoleAssignment("tenant_1", {
      intentClassificationModelId: "chat-1",
      embeddingModelId: "embed-1",
      searchModelId: "chat-1"
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.assignment.intentClassificationModelId).toBe("chat-1");
      expect(result.assignment.embeddingModelId).toBe("embed-1");
      expect(result.assignment.searchModelId).toBe("chat-1");
    }
  });

  it("rejects assigning an embedding model to intent_classification", async () => {
    const embedModel = makeModel({ modelId: "embed-1", capability: "embedding" });
    const { registryRepository, roleAssignmentRepository } = fakeRepos([embedModel]);
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository);

    const result = await service.setRoleAssignment("tenant_1", { intentClassificationModelId: "embed-1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toMatch(/capability/i);
  });

  it("rejects assigning an embedding model to search", async () => {
    const embedModel = makeModel({ modelId: "embed-1", capability: "embedding" });
    const { registryRepository, roleAssignmentRepository } = fakeRepos([embedModel]);
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository);

    const result = await service.setRoleAssignment("tenant_1", { searchModelId: "embed-1" });
    expect(result.ok).toBe(false);
  });

  it("rejects assigning a chat_completion model to embedding", async () => {
    const chatModel = makeModel({ modelId: "chat-1", capability: "chat_completion" });
    const { registryRepository, roleAssignmentRepository } = fakeRepos([chatModel]);
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository);

    const result = await service.setRoleAssignment("tenant_1", { embeddingModelId: "chat-1" });
    expect(result.ok).toBe(false);
  });

  it("rejects an unregistered model id", async () => {
    const { registryRepository, roleAssignmentRepository } = fakeRepos([]);
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository);

    const result = await service.setRoleAssignment("tenant_1", { intentClassificationModelId: "does-not-exist" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toMatch(/not deployed/i);
  });

  it("rejects an inactive model", async () => {
    const inactiveModel = makeModel({ modelId: "chat-1", capability: "chat_completion", status: "inactive" });
    const { registryRepository, roleAssignmentRepository } = fakeRepos([inactiveModel]);
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository);

    const result = await service.setRoleAssignment("tenant_1", { intentClassificationModelId: "chat-1" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toMatch(/inactive/i);
  });

  it("allows clearing a role assignment with null without validation", async () => {
    const { registryRepository, roleAssignmentRepository } = fakeRepos([]);
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository);

    const result = await service.setRoleAssignment("tenant_1", { searchModelId: null });
    expect(result.ok).toBe(true);
  });

  it("accepts a model found only in the real deployed-model catalog for intent_classification/search, no federis_model_registry row required", async () => {
    const { registryRepository, roleAssignmentRepository } = fakeRepos([]);
    const deployedModelLookup = async (_tenantId: string, modelId: string, capability: string) =>
      modelId === "deployed-chat-1" && capability === "chat_completion";
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository, deployedModelLookup);

    const result = await service.setRoleAssignment("tenant_1", {
      intentClassificationModelId: "deployed-chat-1",
      searchModelId: "deployed-chat-1"
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.assignment.intentClassificationModelId).toBe("deployed-chat-1");
      expect(result.assignment.searchModelId).toBe("deployed-chat-1");
    }
  });

  it("accepts an embedding model found only in the real deployed-model catalog for the embedding role, no federis_model_registry row required", async () => {
    const { registryRepository, roleAssignmentRepository } = fakeRepos([]);
    const deployedModelLookup = async (_tenantId: string, modelId: string, capability: string) =>
      modelId === "deployed-embed-1" && capability === "embedding";
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository, deployedModelLookup);

    const result = await service.setRoleAssignment("tenant_1", { embeddingModelId: "deployed-embed-1" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.assignment.embeddingModelId).toBe("deployed-embed-1");
  });

  it("rejects when the deployed-model lookup reports a capability mismatch (e.g. an embedding-only model offered for a chat_completion role)", async () => {
    const { registryRepository, roleAssignmentRepository } = fakeRepos([]);
    const deployedModelLookup = async (_tenantId: string, modelId: string, capability: string) =>
      modelId === "deployed-embed-1" && capability === "embedding";
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository, deployedModelLookup);

    const result = await service.setRoleAssignment("tenant_1", { intentClassificationModelId: "deployed-embed-1" });
    expect(result.ok).toBe(false);
  });

  it("still rejects a model the deployed-model lookup doesn't recognize and that isn't in federis_model_registry either", async () => {
    const { registryRepository, roleAssignmentRepository } = fakeRepos([]);
    const deployedModelLookup = async () => false;
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository, deployedModelLookup);

    const result = await service.setRoleAssignment("tenant_1", { intentClassificationModelId: "unknown-model" });
    expect(result.ok).toBe(false);
  });
});

describe("ModelRegistryService.resolveModelForRole", () => {
  it("returns undefined (no default) when no tenantId is given", async () => {
    const { registryRepository, roleAssignmentRepository } = fakeRepos([]);
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository);
    const result = await service.resolveModelForRole(undefined, "intent_classification");
    expect(result).toBeUndefined();
  });

  it("returns undefined (no default) when nothing is assigned for the role", async () => {
    const { registryRepository, roleAssignmentRepository } = fakeRepos([]);
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository);
    const result = await service.resolveModelForRole("tenant_1", "search");
    expect(result).toBeUndefined();
  });

  it("returns the assigned model once one is set", async () => {
    const chatModel = makeModel({ modelId: "chat-1", capability: "chat_completion" });
    const { registryRepository, roleAssignmentRepository } = fakeRepos([chatModel]);
    const service = new ModelRegistryService(registryRepository, roleAssignmentRepository);

    await service.setRoleAssignment("tenant_1", { intentClassificationModelId: "chat-1" });
    const result = await service.resolveModelForRole("tenant_1", "intent_classification");
    expect(result).toBe("chat-1");
  });
});
