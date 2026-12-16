import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod/v3";
import { DatabaseRegisterRequestSchema, DatabaseUpdateRequestSchema } from "@federis/contracts";
import { requireRoles } from "./access-control.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";

// Admin surface for the Database Catalog / Schema Catalog / query-trace
// inspection (spec sections 5, 6, 14, 15). Only present when
// FEDERIS_DATABASE_QUERY_ENABLED + a Postgres control-plane pool are both
// configured — app.ts registers this plugin conditionally, and every
// handler below independently checks app.platform.databaseQueryModule so a
// stale registration can never call into an undefined service.
const ADMIN_ROLES = ["PLATFORM_ADMIN", "DEVOPS"] as const;

const tenantIdFor = (request: FastifyRequest): string => {
  const tenantId = request.user?.tenantId ?? request.user?.tenant_id;
  if (tenantId) return tenantId;
  return installationTenant(request.server.config);
};

const notConfigured = (reply: FastifyReply) =>
  reply.status(503).send({
    productName: "Federis AI",
    error: "The multi-source database query architecture is not enabled on this deployment (FEDERIS_DATABASE_QUERY_ENABLED / Postgres control-plane pool)."
  });

const RegisterBodySchema = DatabaseRegisterRequestSchema.omit({ tenantId: true, createdBy: true });
const UpdateBodySchema = DatabaseUpdateRequestSchema;
const ListQuerySchema = z.object({
  status: z.string().optional(),
  environment: z.string().optional(),
  region: z.string().optional(),
  businessDomain: z.string().optional()
});

export async function databaseCatalogAdminRoutes(app: FastifyInstance) {
  const authGuard = requireRoles([...ADMIN_ROLES], "database catalog administration");

  app.post("/api/admin/database-catalog", { preHandler: authGuard }, async (request, reply) => {
    const module = app.platform.databaseQueryModule;
    if (!module) return notConfigured(reply);

    const tenantId = tenantIdFor(request);
    const parsed = RegisterBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ productName: "Federis AI", error: parsed.error.message });
    }

    const entry = await module.catalogService.register({
      ...parsed.data,
      tenantId,
      createdBy: request.user?.id
    });
    return reply.status(201).send({ productName: "Federis AI", database: entry });
  });

  app.get("/api/admin/database-catalog", { preHandler: authGuard }, async (request, reply) => {
    const module = app.platform.databaseQueryModule;
    if (!module) return notConfigured(reply);

    const tenantId = tenantIdFor(request);
    const query = ListQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.status(400).send({ productName: "Federis AI", error: query.error.message });
    }

    const databases = await module.catalogService.list(tenantId, query.data);
    return reply.send({ productName: "Federis AI", databases });
  });

  app.get<{ Params: { databaseId: string } }>(
    "/api/admin/database-catalog/:databaseId",
    { preHandler: authGuard },
    async (request, reply) => {
      const module = app.platform.databaseQueryModule;
      if (!module) return notConfigured(reply);

      const tenantId = tenantIdFor(request);
      const entry = await module.catalogService.get(tenantId, request.params.databaseId);
      if (!entry) return reply.status(404).send({ productName: "Federis AI", error: "Database not found." });
      return reply.send({ productName: "Federis AI", database: entry });
    }
  );

  app.patch<{ Params: { databaseId: string } }>(
    "/api/admin/database-catalog/:databaseId",
    { preHandler: authGuard },
    async (request, reply) => {
      const module = app.platform.databaseQueryModule;
      if (!module) return notConfigured(reply);

      const tenantId = tenantIdFor(request);
      const parsed = UpdateBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ productName: "Federis AI", error: parsed.error.message });
      }

      const entry = await module.catalogService.update(tenantId, request.params.databaseId, parsed.data, request.user?.id);
      if (!entry) return reply.status(404).send({ productName: "Federis AI", error: "Database not found." });
      return reply.send({ productName: "Federis AI", database: entry });
    }
  );

  app.post<{ Params: { databaseId: string } }>(
    "/api/admin/database-catalog/:databaseId/deactivate",
    { preHandler: authGuard },
    async (request, reply) => {
      const module = app.platform.databaseQueryModule;
      if (!module) return notConfigured(reply);

      const tenantId = tenantIdFor(request);
      await module.catalogService.deactivate(tenantId, request.params.databaseId, request.user?.id);
      return reply.send({ productName: "Federis AI", success: true });
    }
  );

  app.post<{ Params: { databaseId: string } }>(
    "/api/admin/database-catalog/:databaseId/sync-schema",
    { preHandler: authGuard },
    async (request, reply) => {
      const module = app.platform.databaseQueryModule;
      if (!module) return notConfigured(reply);

      const tenantId = tenantIdFor(request);
      const result = await module.catalogService.syncSchema(tenantId, request.params.databaseId);
      return reply.status(result.ok ? 200 : 502).send({ productName: "Federis AI", ...result });
    }
  );

  app.post<{ Params: { databaseId: string } }>(
    "/api/admin/database-catalog/:databaseId/health-check",
    { preHandler: authGuard },
    async (request, reply) => {
      const module = app.platform.databaseQueryModule;
      if (!module) return notConfigured(reply);

      const tenantId = tenantIdFor(request);
      const result = await module.catalogService.checkHealth(tenantId, request.params.databaseId);
      return reply.status(result.healthy ? 200 : 502).send({ productName: "Federis AI", ...result });
    }
  );

  app.get<{ Params: { databaseId: string }; Querystring: { schema?: string } }>(
    "/api/admin/database-catalog/:databaseId/tables",
    { preHandler: authGuard },
    async (request, reply) => {
      const module = app.platform.databaseQueryModule;
      if (!module) return notConfigured(reply);

      // Progressive schema retrieval, step 2 (spec section 6.1) — table
      // names + descriptions only, not full column detail (see the
      // :tableName route below for that).
      const tenantId = tenantIdFor(request);
      const entry = await module.catalogService.get(tenantId, request.params.databaseId);
      if (!entry) return reply.status(404).send({ productName: "Federis AI", error: "Database not found." });

      const tables = await module.schemaRepository.listTables(
        tenantId,
        request.params.databaseId,
        request.query.schema
      );
      return reply.send({ productName: "Federis AI", tables });
    }
  );

  app.get<{ Params: { databaseId: string; schemaName: string }; Querystring: { table: string | string[] } }>(
    "/api/admin/database-catalog/:databaseId/schemas/:schemaName/tables",
    { preHandler: authGuard },
    async (request, reply) => {
      const module = app.platform.databaseQueryModule;
      if (!module) return notConfigured(reply);

      // Progressive schema retrieval, step 3 — full column + relationship
      // detail for an already-narrowed set of tables (?table=a&table=b).
      const tenantId = tenantIdFor(request);
      const requested = request.query.table;
      const tableNames = Array.isArray(requested) ? requested : requested ? [requested] : [];
      if (tableNames.length === 0) {
        return reply.status(400).send({ productName: "Federis AI", error: "At least one ?table= query parameter is required." });
      }

      const tables = await module.schemaRepository.getTableDetail(
        tenantId,
        request.params.databaseId,
        request.params.schemaName,
        tableNames
      );
      return reply.send({ productName: "Federis AI", schemaName: request.params.schemaName, tables });
    }
  );

  app.get("/api/admin/query-traces", { preHandler: authGuard }, async (request, reply) => {
    const module = app.platform.databaseQueryModule;
    if (!module) return notConfigured(reply);

    const tenantId = tenantIdFor(request);
    const limitRaw = (request.query as { limit?: string })?.limit;
    const limit = limitRaw ? Math.min(200, Math.max(1, Number(limitRaw) || 50)) : 50;
    const traces = await module.traceRepository.listRecent(tenantId, limit);
    return reply.send({ productName: "Federis AI", traces });
  });

  app.get<{ Params: { traceId: string } }>(
    "/api/admin/query-traces/:traceId",
    { preHandler: authGuard },
    async (request, reply) => {
      const module = app.platform.databaseQueryModule;
      if (!module) return notConfigured(reply);

      const tenantId = tenantIdFor(request);
      const trace = await module.traceRepository.getById(tenantId, request.params.traceId);
      if (!trace) return reply.status(404).send({ productName: "Federis AI", error: "Query trace not found." });
      return reply.send({ productName: "Federis AI", trace });
    }
  );
}
