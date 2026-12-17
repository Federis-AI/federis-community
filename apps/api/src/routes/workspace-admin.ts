import { randomUUID } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod/v3";

import { requireRoles } from "./access-control.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";

type FastifyWithPg = FastifyInstance & { pg?: { pool?: Pool } };

/**
 * Workspace administration routes.
 *
 * A workspace may be owned by one department of its tenant (owner_dept_id,
 * migration 0150); quota then rolls up department → workspace → user (see
 * quota-engine.ts). Unlike Department, a workspace is many-to-many with User: a user
 * may hold several workspace memberships (via federis_user_workspaces), and
 * a resource (workflow/connector) declares exactly one workspace it belongs
 * to. Structured identically to department-admin.ts (tenantIdFor,
 * withTenantTransaction, audit-log-per-mutation) since it's the same class
 * of tenant-scoped child entity.
 */

const CreateWorkspaceSchema = z.object({
  name: z.string().min(1).max(100),
  code: z
    .string()
    .min(1)
    .max(50)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().max(500).optional(),
  status: z.enum(["ACTIVE", "SUSPENDED"]).default("ACTIVE"),
  owner_dept_id: z.string().min(1).nullable().optional(),
  token_budget_monthly: z.number().int().min(0).optional(),
  rate_limit_rpm: z.number().int().positive().nullable().optional(),
  rate_limit_tokens_per_min: z.number().int().positive().nullable().optional(),
  max_concurrent_requests: z.number().int().positive().nullable().optional()
});

const UpdateWorkspaceSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500),
  status: z.enum(["ACTIVE", "SUSPENDED"]),
  owner_dept_id: z.string().min(1).nullable()
}).partial();

export const WorkspaceQuotaSchema = z.object({
  token_budget_monthly: z.number().int().min(0).optional(),
  rate_limit_rpm: z.number().int().positive().nullable().optional(),
  rate_limit_tokens_per_min: z.number().int().positive().nullable().optional(),
  max_concurrent_requests: z.number().int().positive().nullable().optional()
});

const AssignUserSchema = z.object({
  user_id: z.string().min(1)
});

const tenantIdFor = (request: FastifyRequest): string => {
  const tenantId = request.user?.tenantId ?? request.user?.tenant_id;
  if (tenantId) return tenantId;
  return installationTenant(request.server.config);
};

const withTenantTransaction = async <T>(
  pool: Pool,
  tenantId: string,
  operation: (client: PoolClient) => Promise<T>
): Promise<T> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config($1, $2, true)", [
      "app.current_tenant_id",
      tenantId
    ]);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const workspaceSelect = `
  SELECT w.workspace_id, w.name, w.code, w.description, w.status,
         w.created_at, w.updated_at,
         w.owner_dept_id, d.name AS owner_dept_name, d.code AS owner_dept_code,
         w.token_budget_monthly, w.rate_limit_rpm, w.rate_limit_tokens_per_min,
         w.max_concurrent_requests,
         COALESCE((
           SELECT count(*)::int FROM federis_user_workspaces uw
           WHERE uw.tenant_id = w.tenant_id AND uw.workspace_id = w.workspace_id
         ), 0) AS user_count,
         COALESCE((
           SELECT json_agg(wd.domain_id ORDER BY wd.domain_id)
           FROM federis_workspace_data_domains wd
           WHERE wd.tenant_id = w.tenant_id AND wd.workspace_id = w.workspace_id
         ), '[]'::json) AS data_domain_ids
  FROM federis_workspaces w
  LEFT JOIN federis_departments d
    ON d.tenant_id = w.tenant_id AND d.dept_id = w.owner_dept_id`;

/** Whether a department of this tenant exists and is active (an owner must be). */
export const isActiveDepartment = async (client: PoolClient, tenantId: string, deptId: string): Promise<boolean> =>
  Boolean(
    (
      await client.query(
        "SELECT 1 FROM federis_departments WHERE tenant_id = $1 AND dept_id = $2 AND status = 'ACTIVE'",
        [tenantId, deptId]
      )
    ).rows[0]
  );

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";

const ownerNotFound = (reply: FastifyReply) =>
  reply.code(400).send({
    success: false,
    errorCode: "FEDERIS-4041",
    message: "The owner department does not exist in this tenant or is not active."
  });

const OWNER_NOT_FOUND = Symbol("owner-not-found");

const auditWorkspace = async (
  client: PoolClient,
  tenantId: string,
  workspaceId: string,
  action:
    | "CREATED"
    | "UPDATED"
    | "ARCHIVED"
    | "USER_ASSIGNED"
    | "USER_REMOVED"
    | "OWNER_CHANGED"
    | "QUOTA_UPDATED",
  actorId: string,
  details: Record<string, unknown>
): Promise<void> => {
  await client.query(
    `INSERT INTO federis_workspace_audit_log
       (event_id, tenant_id, workspace_id, actor_id, action, details, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
    [randomUUID(), tenantId, workspaceId, actorId, action, JSON.stringify(details)]
  );
};

const serviceUnavailable = (request: FastifyRequest, reply: FastifyReply) =>
  reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });

const invalidRequest = (reply: FastifyReply) =>
  reply.code(400).send({
    success: false,
    errorCode: "FEDERIS-4040",
    message: "One or more fields contain invalid values. Please check your input and try again."
  });

export async function workspaceAdminRoutes(app: FastifyInstance) {
  const pool = (app as FastifyWithPg).pg?.pool;
  if (!pool) {
    app.log.debug("Workspace administration routes skipped: PostgreSQL not configured");
    return;
  }

  app.addHook(
    "preHandler",
    requireRoles(["PLATFORM_ADMIN"], "workspace administration")
  );

  app.post("/api/admin/workspaces", async (request, reply) => {
    const parsed = CreateWorkspaceSchema.safeParse(request.body);
    if (!parsed.success) {
      return invalidRequest(reply);
    }

    try {
      const tenantId = tenantIdFor(request);
      const actorId = request.user.sub;
      const workspaceId = `ws_${randomUUID().slice(0, 12)}`;
      const workspace = await withTenantTransaction(pool, tenantId, async (client) => {
        const data = parsed.data;
        if (data.owner_dept_id && !(await isActiveDepartment(client, tenantId, data.owner_dept_id))) {
          return OWNER_NOT_FOUND;
        }
        await client.query(
          `INSERT INTO federis_workspaces
             (workspace_id, tenant_id, name, code, description, status, owner_dept_id,
              token_budget_monthly, rate_limit_rpm, rate_limit_tokens_per_min,
              max_concurrent_requests, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW())`,
          [
            workspaceId,
            tenantId,
            data.name,
            data.code,
            data.description ?? null,
            data.status,
            data.owner_dept_id ?? null,
            data.token_budget_monthly ?? 0,
            data.rate_limit_rpm ?? null,
            data.rate_limit_tokens_per_min ?? null,
            data.max_concurrent_requests ?? null
          ]
        );
        await auditWorkspace(client, tenantId, workspaceId, "CREATED", actorId, {
          workspace: data
        });
        const result = await client.query(
          `${workspaceSelect} WHERE w.tenant_id = $1 AND w.workspace_id = $2`,
          [tenantId, workspaceId]
        );
        return result.rows[0];
      });
      if (workspace === OWNER_NOT_FOUND) return ownerNotFound(reply);
      app.platform?.quotaEngine?.invalidateTenant(tenantId);
      return reply.code(201).send({ success: true, data: workspace });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return reply.code(409).send({
          success: false,
          errorCode: "FEDERIS-4090",
          message: "A workspace with this code already exists for this tenant. Choose a different code."
        });
      }
      request.log.error(error, "Failed to create workspace");
      return serviceUnavailable(request, reply);
    }
  });

  app.get("/api/admin/workspaces", async (request, reply) => {
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, (client) =>
        client.query(
          `${workspaceSelect} WHERE w.tenant_id = $1 AND w.status <> 'ARCHIVED' ORDER BY w.name`,
          [tenantId]
        )
      );
      return reply.send({ success: true, data: result.rows });
    } catch (error) {
      request.log.error(error, "Failed to list workspaces");
      return serviceUnavailable(request, reply);
    }
  });

  app.get("/api/admin/workspaces/:workspace_id", async (request, reply) => {
    const { workspace_id } = request.params as { workspace_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, (client) =>
        client.query(
          `${workspaceSelect} WHERE w.tenant_id = $1 AND w.workspace_id = $2`,
          [tenantId, workspace_id]
        )
      );
      if (!result.rows[0]) {
        return reply.code(404).send({ success: false, error: "Workspace not found" });
      }
      return reply.send({ success: true, data: result.rows[0] });
    } catch (error) {
      request.log.error(error, "Failed to retrieve workspace");
      return serviceUnavailable(request, reply);
    }
  });

  app.put("/api/admin/workspaces/:workspace_id", async (request, reply) => {
    const parsed = UpdateWorkspaceSchema.safeParse(request.body);
    if (!parsed.success) {
      return invalidRequest(reply);
    }
    const fields = Object.entries(parsed.data).filter(([, value]) => value !== undefined);
    if (!fields.length) {
      return reply.code(400).send({ success: false, error: "No fields to update" });
    }

    const { workspace_id } = request.params as { workspace_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, async (client) => {
        const owner = parsed.data.owner_dept_id;
        if (owner && !(await isActiveDepartment(client, tenantId, owner))) return OWNER_NOT_FOUND;
        const before = await client.query<{ owner_dept_id: string | null }>(
          "SELECT owner_dept_id FROM federis_workspaces WHERE tenant_id = $1 AND workspace_id = $2 FOR UPDATE",
          [tenantId, workspace_id]
        );
        if (!before.rows[0]) return undefined;
        const values = fields.map(([, value]) => value);
        const assignments = fields.map(([field], index) => `${field} = $${index + 3}`);
        await client.query(
          `UPDATE federis_workspaces SET ${assignments.join(", ")}, updated_at = NOW()
           WHERE tenant_id = $1 AND workspace_id = $2`,
          [tenantId, workspace_id, ...values]
        );
        await auditWorkspace(client, tenantId, workspace_id, "UPDATED", request.user.sub, {
          changes: parsed.data
        });
        if (owner !== undefined && owner !== before.rows[0].owner_dept_id) {
          await auditWorkspace(client, tenantId, workspace_id, "OWNER_CHANGED", request.user.sub, {
            from: before.rows[0].owner_dept_id,
            to: owner
          });
        }
        const row = await client.query(
          `${workspaceSelect} WHERE w.tenant_id = $1 AND w.workspace_id = $2`,
          [tenantId, workspace_id]
        );
        return row.rows[0];
      });
      if (result === OWNER_NOT_FOUND) return ownerNotFound(reply);
      if (!result) {
        return reply.code(404).send({ success: false, error: "Workspace not found" });
      }
      app.platform?.quotaEngine?.invalidateTenant(tenantId);
      return reply.send({ success: true, data: result });
    } catch (error) {
      request.log.error(error, "Failed to update workspace");
      return serviceUnavailable(request, reply);
    }
  });

  // Workspace limits: the middle level of the department → workspace → user
  // hierarchy. The tightest of the three applies to every request made here.
  app.put("/api/admin/workspaces/:workspace_id/quota", async (request, reply) => {
    const parsed = WorkspaceQuotaSchema.safeParse(request.body);
    if (!parsed.success) {
      return invalidRequest(reply);
    }
    const fields = Object.entries(parsed.data).filter(([, value]) => value !== undefined);
    if (!fields.length) {
      return reply.code(400).send({ success: false, error: "No quota fields to update" });
    }
    const { workspace_id } = request.params as { workspace_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, async (client) => {
        const values = fields.map(([, value]) => value);
        const assignments = fields.map(([field], index) => `${field} = $${index + 3}`);
        const updated = await client.query(
          `UPDATE federis_workspaces SET ${assignments.join(", ")}, updated_at = NOW()
           WHERE tenant_id = $1 AND workspace_id = $2 RETURNING workspace_id`,
          [tenantId, workspace_id, ...values]
        );
        if (!updated.rows[0]) return undefined;
        await auditWorkspace(client, tenantId, workspace_id, "QUOTA_UPDATED", request.user.sub, {
          changes: parsed.data
        });
        return (
          await client.query(`${workspaceSelect} WHERE w.tenant_id = $1 AND w.workspace_id = $2`, [tenantId, workspace_id])
        ).rows[0];
      });
      if (!result) {
        return reply.code(404).send({ success: false, error: "Workspace not found" });
      }
      app.platform?.quotaEngine?.invalidateTenant(tenantId);
      return reply.send({ success: true, data: result });
    } catch (error) {
      request.log.error(error, "Failed to update workspace quota");
      return serviceUnavailable(request, reply);
    }
  });

  app.delete("/api/admin/workspaces/:workspace_id", async (request, reply) => {
    const { workspace_id } = request.params as { workspace_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const archived = await withTenantTransaction(pool, tenantId, async (client) => {
        const result = await client.query(
          `UPDATE federis_workspaces SET status = 'ARCHIVED', updated_at = NOW()
           WHERE tenant_id = $1 AND workspace_id = $2 AND status <> 'ARCHIVED'
           RETURNING workspace_id`,
          [tenantId, workspace_id]
        );
        if (!result.rows[0]) return false;
        await auditWorkspace(client, tenantId, workspace_id, "ARCHIVED", request.user.sub, {});
        return true;
      });
      if (!archived) {
        return reply.code(404).send({ success: false, error: "Workspace not found" });
      }
      return reply.send({ success: true, data: { workspace_id, status: "ARCHIVED" } });
    } catch (error) {
      request.log.error(error, "Failed to archive workspace");
      return serviceUnavailable(request, reply);
    }
  });

  app.get("/api/admin/workspaces/:workspace_id/users", async (request, reply) => {
    const { workspace_id } = request.params as { workspace_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, async (client) => {
        const workspace = await client.query(
          "SELECT workspace_id FROM federis_workspaces WHERE tenant_id = $1 AND workspace_id = $2",
          [tenantId, workspace_id]
        );
        if (!workspace.rows[0]) return undefined;
        // LEFT JOIN both user stores — federis_platform_users (legacy/
        // admin-created accounts) and federis_employee_ai_users (the real
        // Keycloak-JIT-provisioned directory). An INNER JOIN to only the
        // former silently dropped every JIT-federated employee from this
        // list even though their federis_user_workspaces row existed —
        // the assignment "worked" but never showed up here.
        return client.query(
          `SELECT uw.user_id AS id,
                  COALESCE(pu.username, eu.identity_email) AS username,
                  COALESCE(pu.display_name, eu.display_name) AS display_name,
                  COALESCE(pu.role, eu.role) AS role,
                  COALESCE(pu.status, eu.status) AS status,
                  uw.granted_by, uw.granted_at
           FROM federis_user_workspaces uw
           LEFT JOIN federis_platform_users pu
             ON pu.tenant_id = uw.tenant_id AND pu.user_id = uw.user_id
           LEFT JOIN federis_employee_ai_users eu
             ON eu.user_id = uw.user_id
           WHERE uw.tenant_id = $1 AND uw.workspace_id = $2
           ORDER BY display_name`,
          [tenantId, workspace_id]
        );
      });
      if (!result) {
        return reply.code(404).send({ success: false, error: "Workspace not found" });
      }
      return reply.send({ success: true, data: result.rows });
    } catch (error) {
      request.log.error(error, "Failed to retrieve workspace users");
      return serviceUnavailable(request, reply);
    }
  });

  app.post("/api/admin/workspaces/:workspace_id/users", async (request, reply) => {
    const parsed = AssignUserSchema.safeParse(request.body);
    if (!parsed.success) {
      return invalidRequest(reply);
    }
    const { workspace_id } = request.params as { workspace_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const assigned = await withTenantTransaction(pool, tenantId, async (client) => {
        const workspace = await client.query(
          "SELECT workspace_id FROM federis_workspaces WHERE tenant_id = $1 AND workspace_id = $2",
          [tenantId, workspace_id]
        );
        if (!workspace.rows[0]) return undefined;
        await client.query(
          `INSERT INTO federis_user_workspaces (tenant_id, user_id, workspace_id, granted_by, granted_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT DO NOTHING`,
          [tenantId, parsed.data.user_id, workspace_id, request.user.sub]
        );
        await auditWorkspace(client, tenantId, workspace_id, "USER_ASSIGNED", request.user.sub, {
          user_id: parsed.data.user_id
        });
        return true;
      });
      if (!assigned) {
        return reply.code(404).send({ success: false, error: "Workspace not found" });
      }
      return reply.code(201).send({ success: true, data: { workspace_id, user_id: parsed.data.user_id } });
    } catch (error) {
      request.log.error(error, "Failed to assign user to workspace");
      return serviceUnavailable(request, reply);
    }
  });

  app.delete("/api/admin/workspaces/:workspace_id/users/:user_id", async (request, reply) => {
    const { workspace_id, user_id } = request.params as { workspace_id: string; user_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const removed = await withTenantTransaction(pool, tenantId, async (client) => {
        const result = await client.query(
          `DELETE FROM federis_user_workspaces
           WHERE tenant_id = $1 AND workspace_id = $2 AND user_id = $3`,
          [tenantId, workspace_id, user_id]
        );
        if (result.rowCount === 0) return false;
        await auditWorkspace(client, tenantId, workspace_id, "USER_REMOVED", request.user.sub, {
          user_id
        });
        return true;
      });
      if (!removed) {
        return reply.code(404).send({ success: false, error: "Workspace membership not found" });
      }
      return reply.send({ success: true, data: { workspace_id, user_id } });
    } catch (error) {
      request.log.error(error, "Failed to remove user from workspace");
      return serviceUnavailable(request, reply);
    }
  });

  app.get("/api/admin/users/:user_id/workspaces", async (request, reply) => {
    const { user_id } = request.params as { user_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, (client) =>
        client.query(
          `SELECT w.workspace_id, w.name, w.code, w.status, uw.granted_by, uw.granted_at
           FROM federis_user_workspaces uw
           JOIN federis_workspaces w ON w.tenant_id = uw.tenant_id AND w.workspace_id = uw.workspace_id
           WHERE uw.tenant_id = $1 AND uw.user_id = $2
           ORDER BY w.name`,
          [tenantId, user_id]
        )
      );
      return reply.send({ success: true, data: result.rows });
    } catch (error) {
      request.log.error(error, "Failed to retrieve user's workspaces");
      return serviceUnavailable(request, reply);
    }
  });
}
