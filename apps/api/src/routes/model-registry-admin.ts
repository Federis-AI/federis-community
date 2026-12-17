import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod/v3";
import { ModelRegisterRequestSchema, ModelUpdateRequestSchema, ModelRoleAssignmentUpdateRequestSchema, writesText } from "@federis/contracts";
import { requireRoles } from "./access-control.js";
import { KnowledgeEmbeddingError } from "../infrastructure/knowledge-embedding.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";

// Admin surface for the Model Registry (spec: admin-configurable model
// roles — intent classification, embeddings generation, search/reranking —
// surfaced in the Knowledge Base tab). Only present when
// FEDERIS_MODEL_REGISTRY_ENABLED + a Postgres control-plane pool are both
// configured; every handler checks app.platform.modelRegistryModule so a
// stale registration can never call into an undefined service.
const ADMIN_ROLES = ["PLATFORM_ADMIN", "DEVOPS"] as const;

export const tenantIdFor = (request: FastifyRequest): string => {
  const tenantId = request.user?.tenantId ?? request.user?.tenant_id;
  if (tenantId) return tenantId;
  return installationTenant(request.server.config);
};

const notConfigured = (reply: FastifyReply) =>
  reply.status(503).send({
    productName: "Federis AI",
    error: "The Model Registry is not enabled on this deployment (FEDERIS_MODEL_REGISTRY_ENABLED / Postgres control-plane pool)."
  });

const ListQuerySchema = z.object({
  capability: z.enum(["chat_completion", "embedding"]).optional(),
  status: z.enum(["active", "inactive"]).optional()
});

export async function modelRegistryAdminRoutes(app: FastifyInstance) {
  const authGuard = requireRoles([...ADMIN_ROLES], "model registry administration");

  app.post("/api/admin/model-registry", { preHandler: authGuard }, async (request, reply) => {
    const module = app.platform.modelRegistryModule;
    if (!module) return notConfigured(reply);

    const tenantId = tenantIdFor(request);
    const parsed = ModelRegisterRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ productName: "Federis AI", error: parsed.error.message });
    }

    const model = await module.service.registerModel(tenantId, parsed.data, request.user?.id);
    return reply.status(201).send({ productName: "Federis AI", model });
  });

  app.get("/api/admin/model-registry", { preHandler: authGuard }, async (request, reply) => {
    const module = app.platform.modelRegistryModule;
    if (!module) return notConfigured(reply);

    const tenantId = tenantIdFor(request);
    const query = ListQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.status(400).send({ productName: "Federis AI", error: query.error.message });
    }

    const models = await module.service.listModels(tenantId, query.data);
    return reply.send({ productName: "Federis AI", models });
  });

  app.patch<{ Params: { modelId: string } }>(
    "/api/admin/model-registry/:modelId",
    { preHandler: authGuard },
    async (request, reply) => {
      const module = app.platform.modelRegistryModule;
      if (!module) return notConfigured(reply);

      const tenantId = tenantIdFor(request);
      const parsed = ModelUpdateRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ productName: "Federis AI", error: parsed.error.message });
      }

      const model = await module.service.updateModel(tenantId, request.params.modelId, parsed.data, request.user?.id);
      if (!model) return reply.status(404).send({ productName: "Federis AI", error: "Model not found." });
      return reply.send({ productName: "Federis AI", model });
    }
  );

  app.post<{ Params: { modelId: string } }>(
    "/api/admin/model-registry/:modelId/deactivate",
    { preHandler: authGuard },
    async (request, reply) => {
      const module = app.platform.modelRegistryModule;
      if (!module) return notConfigured(reply);

      const tenantId = tenantIdFor(request);
      await module.service.deactivateModel(tenantId, request.params.modelId, request.user?.id);
      return reply.send({ productName: "Federis AI", success: true });
    }
  );

  // The deployed models that can be chosen as guard model (guard models
  // only, recognised from their chat template).
  app.get("/api/admin/model-registry/guard-models", { preHandler: authGuard }, async (request, reply) => {
    const module = app.platform.modelRegistryModule;
    if (!module) return notConfigured(reply);
    const catalog = await app.platform.adminRegistry.getModelCatalog();
    const deployed = catalog.models
      .filter((m) => m.status === "APPROVED" && m.mrmf?.lifecycleState === "ACTIVE" && writesText(m))
      .map((m) => m.id);
    const guardModels = await module.service.listGuardModels(tenantIdFor(request), deployed);
    return reply.send({ productName: "Federis AI", models: guardModels });
  });

  app.get("/api/admin/model-registry/role-assignment", { preHandler: authGuard }, async (request, reply) => {
    const module = app.platform.modelRegistryModule;
    if (!module) return notConfigured(reply);

    const tenantId = tenantIdFor(request);
    const assignment = await module.service.getRoleAssignment(tenantId);
    return reply.send({ productName: "Federis AI", assignment: assignment ?? null });
  });

  app.put("/api/admin/model-registry/role-assignment", { preHandler: authGuard }, async (request, reply) => {
    const module = app.platform.modelRegistryModule;
    if (!module) return notConfigured(reply);

    const tenantId = tenantIdFor(request);
    const parsed = ModelRoleAssignmentUpdateRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ productName: "Federis AI", error: parsed.error.message });
    }

    const knowledge = app.platform.knowledgeEmbedding;
    const save = async () => {
      const modelId = parsed.data.embeddingModelId;
      const previous = await module.service.getRoleAssignment(tenantId);
      const state = knowledge ? await knowledge.getState(tenantId, false) : undefined;
      const changed = modelId !== undefined && (modelId !== (previous?.embeddingModelId ?? null) || modelId !== state?.selectedModelId);
      const dimensions = knowledge && changed && modelId ? await knowledge.probe(tenantId, modelId) : null;
      const result = await module.service.setRoleAssignment(tenantId, parsed.data, request.user?.id);
      if (!result.ok) return reply.status(400).send({ productName: "Federis AI", error: result.errors.join(" ") });
      if (knowledge && changed) await knowledge.selectModel(tenantId, modelId ?? null, dimensions, request.user?.id);
      return reply.send({ productName: "Federis AI", assignment: result.assignment });
    };
    try {
      return knowledge ? await knowledge.withWrite(tenantId, save) : await save();
    } catch (error) {
      if (error instanceof KnowledgeEmbeddingError) return reply.status(400).send({ error: error.message, code: error.code });
      throw error;
    }
  });
}
