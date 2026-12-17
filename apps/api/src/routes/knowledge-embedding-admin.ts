import type { FastifyInstance } from "fastify";
import { KnowledgeEmbeddingError } from "../infrastructure/knowledge-embedding.js";
import { requireRoles } from "./access-control.js";
import { tenantIdFor } from "./model-registry-admin.js";

export async function knowledgeEmbeddingAdminRoutes(app: FastifyInstance) {
  const preHandler = requireRoles(
    ["PLATFORM_ADMIN", "DEVOPS"],
    "knowledge embedding administration"
  );
  for (const action of ["state", "confirm", "retry", "cancel"] as const) {
    app.route({
      method: action === "state" ? "GET" : "POST",
      url: `/api/admin/knowledge/embedding${action === "state" ? "" : `/${action}`}`,
      preHandler,
      handler: async (request, reply) => {
        const service = app.platform.knowledgeEmbedding;
        if (!service)
          return reply
            .status(503)
            .send({
              error:
                "Knowledge embeddings require OpenSearch, Model Registry and Postgres."
            });
        const tenantId = tenantIdFor(request);
        try {
          const state =
            action === "state"
              ? await service.getState(tenantId)
              : action === "cancel"
                ? await service.withWrite(tenantId, async () => {
                    const current = await service.getState(tenantId);
                    const result =
                      await app.platform.modelRegistryModule!.service.setRoleAssignment(
                        tenantId,
                        { embeddingModelId: current.activeModelId },
                        request.user?.id
                      );
                    if (!result.ok)
                      throw new KnowledgeEmbeddingError(
                        "MODEL_UNAVAILABLE",
                        result.errors.join(" ")
                      );
                    return service.cancel(tenantId, request.user?.id);
                  })
                : await service[action](tenantId, request.user?.id);
          return reply.send({ state });
        } catch (error) {
          if (error instanceof KnowledgeEmbeddingError) {
            const status =
              error.code === "MODEL_UNAVAILABLE" ||
              error.code === "PROBE_FAILED"
                ? 400
                : 409;
            return reply
              .status(status)
              .send({ error: error.message, code: error.code });
          }
          throw error;
        }
      }
    });
  }
}
