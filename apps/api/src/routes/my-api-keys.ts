import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { z } from "zod/v3";

import { requireAuthenticated } from "./access-control.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";
import {
  createPersonalKey,
  listApiKeyAlerts,
  listPersonalKeys,
  revokePersonalKey,
  withKeyTransaction,
  type StoredApiKey
} from "../infrastructure/api-key-store.js";

type FastifyWithPg = FastifyInstance & { pg?: { pool?: Pool } };

/**
 * Personal API keys: a user's own keys, acting only as that user.
 *
 *   GET    /api/my-api-keys          the caller's keys (never anyone else's)
 *   POST   /api/my-api-keys          issue one; the raw key is returned once
 *   DELETE /api/my-api-keys/:keyId   revoke one of the caller's keys
 *   GET    /api/my-api-keys/alerts   expiry and disuse alerts on the caller's keys
 *
 * A personal key can never reach more than its owner: it acts as them, may be
 * narrowed to some of their workspaces, and stops working when they leave
 * (evaluateApiKeyEntitlements). An API key cannot manage keys: these routes
 * take a signed-in session only.
 */

/** Scopes a personal key may carry: invoking models, never governed actions. */
export const PERSONAL_KEY_SCOPES = ["query:run", "model:invoke", "embedding:create"] as const;
const MAX_LIFETIME_DAYS = 365;

const CreateSchema = z.object({
  label: z.string().trim().min(1).max(120),
  scopes: z.array(z.enum(PERSONAL_KEY_SCOPES)).min(1).max(PERSONAL_KEY_SCOPES.length).default(["query:run"]),
  monthly_limit: z.number().int().min(1).max(1_000_000).default(10_000),
  allowed_models: z.array(z.string().min(1)).max(200).nullable().optional(),
  allowed_workspace_ids: z.array(z.string().min(1)).max(200).nullable().optional(),
  expires_at: z.string().datetime({ offset: true }).optional()
});

const AlertsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() });

const ownerOf = (request: FastifyRequest): { tenantId: string; userId: string } | undefined => {
  const userId = request.user?.id;
  if (!userId || request.apiKeyPrincipal) return undefined;
  return {
    tenantId: request.user?.tenantId ?? request.user?.tenant_id ?? installationTenant(request.server.config),
    userId
  };
};

const publicKey = (key: StoredApiKey) => ({
  id: key.id,
  label: key.label,
  keyPrefix: key.keyPrefix,
  status: key.status,
  scopes: key.scopes,
  monthlyLimit: key.monthlyLimit,
  monthlyUsage: key.monthlyUsage,
  allowedModels: key.allowedModels ?? null,
  allowedWorkspaceIds: key.allowedWorkspaceIds ?? null,
  createdAt: key.createdAt,
  ...(key.lastUsedAt ? { lastUsedAt: key.lastUsedAt } : {}),
  ...(key.expiresAt ? { expiresAt: key.expiresAt } : {})
});

const unavailable = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
  request.log.error(error, "personal api key operation failed");
  return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    requestId: request.id
  });
};

const badRequest = (reply: FastifyReply, message: string) =>
  reply.code(400).send({ success: false, errorCode: "FEDERIS-4040", message });

export async function myApiKeyRoutes(app: FastifyInstance) {
  const pool = (app as FastifyWithPg).pg?.pool;
  if (!pool) {
    app.log.debug("Personal API key routes skipped: PostgreSQL not configured");
    return;
  }

  app.addHook("preHandler", requireAuthenticated("personal API keys"));

  app.get("/api/my-api-keys", async (request, reply) => {
    const owner = ownerOf(request);
    if (!owner) return reply.code(401).send({ success: false, message: "Sign in to manage your API keys." });
    try {
      const keys = await withKeyTransaction(pool, { tenantId: owner.tenantId }, (client) =>
        listPersonalKeys(client, owner.tenantId, owner.userId)
      );
      return reply.send({ success: true, data: keys.map(publicKey) });
    } catch (error) {
      return unavailable(request, reply, error);
    }
  });

  app.post("/api/my-api-keys", async (request, reply) => {
    const owner = ownerOf(request);
    if (!owner) return reply.code(401).send({ success: false, message: "Sign in to manage your API keys." });
    const parsed = CreateSchema.safeParse(request.body ?? {});
    if (!parsed.success) return badRequest(reply, "One or more fields contain invalid values.");

    // Bounded by the owner's own access: only workspaces they belong to.
    const memberOf = app.platform.userDirectory.getUserById(owner.userId)?.workspaceIds ?? [];
    const outside = (parsed.data.allowed_workspace_ids ?? []).filter((id) => !memberOf.includes(id));
    if (outside.length > 0) {
      return reply.code(403).send({
        success: false,
        errorCode: "API_KEY_WORKSPACE_NOT_ENTITLED",
        message: `You are not a member of workspace ${outside.join(", ")}.`
      });
    }
    if (parsed.data.expires_at) {
      const expiresAt = Date.parse(parsed.data.expires_at);
      if (expiresAt <= Date.now() || expiresAt > Date.now() + MAX_LIFETIME_DAYS * 86_400_000) {
        return badRequest(reply, `expires_at must be in the future and within ${MAX_LIFETIME_DAYS} days.`);
      }
    }
    const expiresAt =
      parsed.data.expires_at ?? new Date(Date.now() + MAX_LIFETIME_DAYS * 86_400_000).toISOString();

    try {
      const issued = await withKeyTransaction(pool, { tenantId: owner.tenantId }, (client) =>
        createPersonalKey(client, owner.tenantId, owner.userId, {
          label: parsed.data.label,
          scopes: [...new Set(parsed.data.scopes)],
          monthlyLimit: parsed.data.monthly_limit,
          allowedModels: parsed.data.allowed_models ?? null,
          allowedWorkspaceIds: parsed.data.allowed_workspace_ids ?? null,
          expiresAt
        })
      );
      app.platform.metricsRegistry.incrementCounter("personal_api_keys_issued_total");
      return reply.code(201).send({
        success: true,
        data: publicKey(issued.key),
        credential: {
          keyId: issued.key.id,
          keyPrefix: issued.key.keyPrefix,
          rawKey: issued.rawKey,
          warning: "This Federis AI API key is shown once. Store it somewhere safe; only a salted hash is retained."
        }
      });
    } catch (error) {
      return unavailable(request, reply, error);
    }
  });

  app.delete("/api/my-api-keys/:keyId", async (request, reply) => {
    const owner = ownerOf(request);
    if (!owner) return reply.code(401).send({ success: false, message: "Sign in to manage your API keys." });
    const { keyId } = request.params as { keyId: string };
    try {
      const revoked = await withKeyTransaction(pool, { tenantId: owner.tenantId }, (client) =>
        revokePersonalKey(client, owner.tenantId, owner.userId, keyId)
      );
      // Someone else's key and no key at all look the same.
      if (!revoked) return reply.code(404).send({ success: false, message: "API key not found." });
      return reply.send({ success: true, data: publicKey(revoked) });
    } catch (error) {
      return unavailable(request, reply, error);
    }
  });

  app.get("/api/my-api-keys/alerts", async (request, reply) => {
    const owner = ownerOf(request);
    if (!owner) return reply.code(401).send({ success: false, message: "Sign in to manage your API keys." });
    const query = AlertsQuerySchema.safeParse(request.query ?? {});
    if (!query.success) return badRequest(reply, "One or more fields contain invalid values.");
    try {
      const alerts = await withKeyTransaction(pool, { tenantId: owner.tenantId }, async (client) => {
        const keys = await listPersonalKeys(client, owner.tenantId, owner.userId);
        if (keys.length === 0) return [];
        return listApiKeyAlerts(client, {
          keyIds: keys.map((key) => key.id),
          ...(query.data.limit ? { limit: query.data.limit } : {})
        });
      });
      return reply.send({ success: true, data: alerts });
    } catch (error) {
      return unavailable(request, reply, error);
    }
  });
}
