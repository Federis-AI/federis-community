import { QueryResponseSchema } from "@federis/contracts";
import type { FastifyPluginAsync } from "fastify";
import { purgeOnSessionEnd } from "../infrastructure/session-context-store.js";
import { FallbackRequiresApprovalError } from "../infrastructure/inference-provider.js";
import { toWebEvidence, webSearchRegionFor } from "../application/public-web-evidence.js";

export const queryRoutes: FastifyPluginAsync = async (app) => {
  app.post("/api/query", async (request, reply) => {
    const rawBody = (request.body ?? {}) as Record<string, unknown>;

    const question = typeof rawBody.question === "string" ? rawBody.question : undefined;
    let webEvidence: ReturnType<typeof toWebEvidence>[] = [];
    if (rawBody.webSearch === true && question) {
      if (!app.chatPublicWebSearchProvider.enabled) {
        return reply.status(403).send({
          productName: "Federis AI",
          error: "Public-web search is disabled by administrator policy."
        });
      }
      // Same context-leakage rule chat.ts enforces for its manual toggle —
      // a non-PUBLIC request's question must never reach an external
      // search provider.
      if (rawBody.requestedClassification !== "PUBLIC") {
        return reply.status(403).send({
          productName: "Federis AI",
          error: "Web search is restricted to PUBLIC-classified requests to prevent context leakage."
        });
      }
      try {
        // Results from the tenant's own country first (its data residency).
        const region = await webSearchRegionFor(app.platform.adminRegistry, request.authPrincipal?.tenantId);
        const outcome = await app.chatPublicWebSearchProvider.searchPublicWeb({
          query: question,
          limit: 5,
          ...(region ? { region } : {})
        });
        // Passed as evidence, not pasted into the question — see
        // mergeWebEvidence in query-service.ts.
        webEvidence = outcome.results.slice(0, 10).map(toWebEvidence);
        if (outcome.error) {
          app.log.warn(
            { error: outcome.error, provider: app.chatPublicWebSearchProvider.id },
            "Public-web search failed for /api/query"
          );
        }
      } catch (error) {
        // Same fail-open posture as chat.ts: a web search failure must
        // never fail the whole query — fall back to answering without it.
        app.log.warn(
          { error: error instanceof Error ? error.message : String(error) },
          "Public-web search threw for /api/query"
        );
      }
    }

    const body = webEvidence.length > 0 ? { ...rawBody, webEvidence } : rawBody;

    let response;
    try {
      response = await app.platform.queryService.execute(
        body,
        request.apiKeyPrincipal
          ? { apiKeyPrincipal: request.apiKeyPrincipal }
          : undefined
      );
    } catch (error) {
      if (error instanceof FallbackRequiresApprovalError) {
        return reply.status(503).send({
          error: "fallback_requires_approval",
          message: error.message,
          primaryError: error.primaryError
        });
      }
      throw error;
    }

    app.log.info({
      traceId: response.traceId,
      requestId: response.requestId,
      finalStatus: response.finalStatus,
      provider: response.trace.inference.provider,
      guardrailAction: response.trace.guardrail.action
    });
    reply.header("x-federis-trace-id", response.traceId);
    reply.header("x-federis-request-id", response.requestId);
    const parsed = QueryResponseSchema.parse(response);

    const sessionId =
      typeof rawBody.userId === "string" ? rawBody.userId : undefined;
    if (sessionId) {
      purgeOnSessionEnd(sessionId);
    }

    return reply.status(200).send(parsed);
  });
};
