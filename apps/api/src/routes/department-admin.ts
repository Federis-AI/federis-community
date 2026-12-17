import { randomUUID } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod/v3";

import { requireRoles } from "./access-control.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";

type FastifyWithPg = FastifyInstance & { pg?: { pool?: Pool } };

const CreateDepartmentSchema = z.object({
  name: z.string().min(1).max(100),
  code: z
    .string()
    .min(1)
    .max(50)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  head_name: z.string().min(1).max(200),
  parent_dept_id: z.string().optional(),
  cost_center: z.string().max(100).optional(),
  token_budget_monthly: z.number().int().min(0),
  gpu_share_percent: z.number().min(0).max(100),
  max_concurrent_users: z.number().int().positive(),
  status: z.enum(["ACTIVE", "SUSPENDED"])
});

const UpdateDepartmentSchema = CreateDepartmentSchema.pick({
  name: true,
  code: true,
  head_name: true,
  parent_dept_id: true,
  cost_center: true,
  status: true
}).partial();

const UpdateQuotaSchema = z.object({
  token_budget_monthly: z.number().int().min(0).optional(),
  gpu_share_percent: z.number().min(0).max(100).optional(),
  gpu_mig_slices: z.number().int().min(0).max(64).optional(),
  gpu_priority_class: z
    .enum(["GUARANTEED", "BURSTABLE", "BEST_EFFORT"])
    .optional(),
  gpu_burst_limit: z.number().int().min(0).optional(),
  rate_limit_rpm: z.number().int().positive().optional(),
  rate_limit_tokens_per_min: z.number().int().positive().optional(),
  max_concurrent_requests: z.number().int().positive().optional(),
  max_concurrent_users: z.number().int().positive().optional()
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

// Quota columns live directly on federis_departments (see migration 0075 —
// department and quota used to be two tables joined 1:1, which let a
// department exist with no matching quota row and be permanently invisible
// through this INNER JOIN; merging them made that structurally impossible).
const departmentSelect = `
  SELECT d.dept_id, d.name, d.code, d.head_name, d.parent_dept_id,
         d.cost_center, d.status, d.created_at, d.updated_at,
         d.token_budget_monthly, d.gpu_mig_slices, d.gpu_priority_class,
         d.gpu_share_percent, d.gpu_burst_limit, d.rate_limit_rpm, d.rate_limit_tokens_per_min,
         d.max_concurrent_requests, d.max_concurrent_users,
         -- Users in the department, from the employee directory (users record
         -- the department's name) and the platform's own accounts (its code
         -- or name): it used to count platform accounts by code only, so a
         -- department of directory users always showed 0.
         (
           COALESCE((
             SELECT count(*)::int FROM federis_employee_ai_users e
             WHERE e.tenant_id = d.tenant_id AND e.status = 'ACTIVE'
               AND lower(e.department) IN (lower(d.code), lower(d.name))
           ), 0)
           + COALESCE((
             SELECT count(*)::int FROM federis_platform_users u
             WHERE (u.tenant_id = d.tenant_id OR u.tenant_id IS NULL)
               AND lower(u.department) IN (lower(d.code), lower(d.name))
           ), 0)
         ) AS user_count
  FROM federis_departments d`;

// A duplicate department code within a tenant (uq_departments_tenant_code)
// is a plain client conflict, not a transient service outage — before this,
// every route's catch-all treated it the same as a real DB/network failure
// and returned a misleading 503 "temporary service issue, retry" instead of
// telling the caller their input actually conflicted with an existing row.
const isUniqueViolation = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: unknown }).code === "23505";

const auditDepartment = async (
  client: PoolClient,
  tenantId: string,
  deptId: string,
  action: "CREATED" | "UPDATED" | "ARCHIVED" | "QUOTA_UPDATED",
  actorId: string,
  details: Record<string, unknown>
): Promise<void> => {
  await client.query(
    `INSERT INTO federis_department_audit_log
       (event_id, tenant_id, dept_id, actor_id, action, details, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
    [randomUUID(), tenantId, deptId, actorId, action, JSON.stringify(details)]
  );
};

export async function departmentAdminRoutes(app: FastifyInstance) {
  const pool = (app as FastifyWithPg).pg?.pool;
  if (!pool) {
    app.log.debug("Department administration routes skipped: PostgreSQL not configured");
    return;
  }

  app.addHook(
    "preHandler",
    requireRoles(["PLATFORM_ADMIN"], "department administration")
  );

  app.post("/api/admin/departments", async (request, reply) => {
    const parsed = CreateDepartmentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ success: false, errorCode: "FEDERIS-4040", message: "One or more fields contain invalid values. Please check your input and try again." });
    }

    try {
      const tenantId = tenantIdFor(request);
      const actorId = request.user.sub;
      const deptId = `dept_${randomUUID().slice(0, 12)}`;
      const department = await withTenantTransaction(pool, tenantId, async (client) => {
        const data = parsed.data;
        await client.query(
          `INSERT INTO federis_departments
             (dept_id, tenant_id, name, code, head_name, parent_dept_id,
              cost_center, status, token_budget_monthly, gpu_share_percent,
              max_concurrent_users, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW())`,
          [
            deptId,
            tenantId,
            data.name,
            data.code,
            data.head_name,
            data.parent_dept_id ?? null,
            data.cost_center ?? null,
            data.status,
            data.token_budget_monthly,
            data.gpu_share_percent,
            data.max_concurrent_users
          ]
        );
        await auditDepartment(client, tenantId, deptId, "CREATED", actorId, {
          department: data,
          gpuSharePercent: data.gpu_share_percent
        });
        const result = await client.query(
          `${departmentSelect} WHERE d.tenant_id = $1 AND d.dept_id = $2`,
          [tenantId, deptId]
        );
        return result.rows[0];
      });
      return reply.code(201).send({ success: true, data: department });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return reply.code(409).send({
          success: false,
          errorCode: "FEDERIS-4090",
          message: "A department with this code already exists for this tenant. Choose a different code.",
          suggestedAction: "Use a unique department code, or edit the existing department instead.",
          requestId: request.id,
          timestamp: new Date().toISOString()
        });
      }
      request.log.error(error, "Failed to create department");
      return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
  });

  app.get("/api/admin/departments", async (request, reply) => {
    return sendDepartmentList(pool, request, reply);
  });

  app.get("/api/admin/departments/usage/summary", async (request, reply) => {
    try {
      const tenantId = tenantIdFor(request);
      const rows = await withTenantTransaction(pool, tenantId, async (client) =>
        client.query(
          `SELECT dept_id, tokens_consumed,
                  gpu_hours_consumed AS gpu_hours,
                  api_calls AS requests_total, period_start, period_end
           FROM federis_department_usage
           WHERE tenant_id = $1 AND period_start >= date_trunc('month', NOW())
           ORDER BY tokens_consumed DESC`,
          [tenantId]
        )
      );
      return reply.send({ success: true, data: rows.rows });
    } catch (error) {
      request.log.error(error, "Failed to retrieve department usage");
      return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
  });

  app.get("/api/admin/departments/:dept_id", async (request, reply) => {
    const { dept_id } = request.params as { dept_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, (client) =>
        client.query(
          `${departmentSelect} WHERE d.tenant_id = $1 AND d.dept_id = $2`,
          [tenantId, dept_id]
        )
      );
      if (!result.rows[0]) {
        return reply.code(404).send({ success: false, error: "Department not found" });
      }
      return reply.send({ success: true, data: result.rows[0] });
    } catch (error) {
      request.log.error(error, "Failed to retrieve department");
      return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
  });

  app.put("/api/admin/departments/:dept_id", async (request, reply) => {
    const parsed = UpdateDepartmentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ success: false, errorCode: "FEDERIS-4040", message: "One or more fields contain invalid values. Please check your input and try again." });
    }
    const fields = Object.entries(parsed.data).filter(([, value]) => value !== undefined);
    if (!fields.length) {
      return reply.code(400).send({ success: false, error: "No fields to update" });
    }

    const { dept_id } = request.params as { dept_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, async (client) => {
        const values = fields.map(([, value]) => value);
        const assignments = fields.map(([field], index) => `${field} = $${index + 3}`);
        const updated = await client.query(
          `UPDATE federis_departments SET ${assignments.join(", ")}, updated_at = NOW()
           WHERE tenant_id = $1 AND dept_id = $2 RETURNING dept_id`,
          [tenantId, dept_id, ...values]
        );
        if (!updated.rows[0]) return undefined;
        await auditDepartment(client, tenantId, dept_id, "UPDATED", request.user.sub, {
          changes: parsed.data
        });
        const row = await client.query(
          `${departmentSelect} WHERE d.tenant_id = $1 AND d.dept_id = $2`,
          [tenantId, dept_id]
        );
        return row.rows[0];
      });
      if (!result) {
        return reply.code(404).send({ success: false, error: "Department not found" });
      }
      return reply.send({ success: true, data: result });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return reply.code(409).send({
          success: false,
          errorCode: "FEDERIS-4090",
          message: "Another department already uses this code for this tenant. Choose a different code.",
          suggestedAction: "Use a unique department code.",
          requestId: request.id,
          timestamp: new Date().toISOString()
        });
      }
      request.log.error(error, "Failed to update department");
      return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
  });

  app.delete("/api/admin/departments/:dept_id", async (request, reply) => {
    const { dept_id } = request.params as { dept_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const archived = await withTenantTransaction(pool, tenantId, async (client) => {
        // A department that still owns active workspaces keeps them in its
        // quota hierarchy; archiving it would leave them charged to nothing.
        const owned = await client.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM federis_workspaces
           WHERE tenant_id = $1 AND owner_dept_id = $2 AND status <> 'ARCHIVED'`,
          [tenantId, dept_id]
        );
        if ((owned.rows[0]?.count ?? 0) > 0) return "owns-workspaces" as const;
        const result = await client.query(
          `UPDATE federis_departments SET status = 'ARCHIVED', updated_at = NOW()
           WHERE tenant_id = $1 AND dept_id = $2 AND status <> 'ARCHIVED'
           RETURNING dept_id`,
          [tenantId, dept_id]
        );
        if (!result.rows[0]) return false;
        await auditDepartment(client, tenantId, dept_id, "ARCHIVED", request.user.sub, {});
        return true;
      });
      if (archived === "owns-workspaces") {
        return reply.code(409).send({
          success: false,
          errorCode: "FEDERIS-4091",
          message: "This department still owns active workspaces. Move them to another department or archive them first.",
          requestId: request.id,
          timestamp: new Date().toISOString()
        });
      }
      if (!archived) {
        return reply.code(404).send({ success: false, error: "Department not found" });
      }
      return reply.send({ success: true, data: { dept_id, status: "ARCHIVED" } });
    } catch (error) {
      request.log.error(error, "Failed to archive department");
      return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
  });

  // The workspaces a department owns, with their limits and this month's usage.
  app.get("/api/admin/departments/:dept_id/workspaces", async (request, reply) => {
    const { dept_id } = request.params as { dept_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, async (client) => {
        const department = await client.query(
          "SELECT dept_id FROM federis_departments WHERE tenant_id = $1 AND dept_id = $2",
          [tenantId, dept_id]
        );
        if (!department.rows[0]) return undefined;
        return client.query(
          `SELECT w.workspace_id, w.name, w.code, w.status,
                  w.token_budget_monthly, w.rate_limit_rpm, w.rate_limit_tokens_per_min,
                  w.max_concurrent_requests,
                  COALESCE(u.tokens_consumed, 0) AS tokens_consumed_mtd,
                  COALESCE(u.api_calls, 0) AS requests_mtd
           FROM federis_workspaces w
           LEFT JOIN federis_workspace_usage u
             ON u.tenant_id = w.tenant_id AND u.workspace_id = w.workspace_id
            AND u.period_start = date_trunc('month', NOW())::date
           WHERE w.tenant_id = $1 AND w.owner_dept_id = $2 AND w.status <> 'ARCHIVED'
           ORDER BY w.name`,
          [tenantId, dept_id]
        );
      });
      if (!result) {
        return reply.code(404).send({ success: false, error: "Department not found" });
      }
      return reply.send({ success: true, data: result.rows });
    } catch (error) {
      request.log.error(error, "Failed to retrieve department workspaces");
      return reply.status(503).send({
        productName: "Federis AI",
        errorCode: "FEDERIS-5020",
        message: "The operation could not be completed due to a temporary service issue. Please try again.",
        suggestedAction: "Retry in a few moments",
        requestId: request.id,
        timestamp: new Date().toISOString()
      });
    }
  });

  app.get("/api/admin/departments/:dept_id/users", async (request, reply) => {
    const { dept_id } = request.params as { dept_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, async (client) => {
        const department = await client.query(
          "SELECT code FROM federis_departments WHERE tenant_id = $1 AND dept_id = $2",
          [tenantId, dept_id]
        );
        if (!department.rows[0]) return undefined;
        // UNION both user stores — federis_platform_users alone silently
        // dropped every JIT-federated Keycloak employee whose department
        // actually lives in federis_employee_ai_users.
        return client.query(
          `SELECT user_id AS id, username, display_name, role, status, last_login_at
           FROM federis_platform_users
           WHERE tenant_id = $1 AND department = $2
           UNION ALL
           SELECT user_id AS id, identity_email AS username, display_name, role, status, last_authenticated_at AS last_login_at
           FROM federis_employee_ai_users
           WHERE tenant_id = $1 AND department = $2
           ORDER BY display_name`,
          [tenantId, department.rows[0].code]
        );
      });
      if (!result) {
        return reply.code(404).send({ success: false, error: "Department not found" });
      }
      return reply.send({ success: true, data: result.rows });
    } catch (error) {
      request.log.error(error, "Failed to retrieve department users");
      return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
  });

  app.put("/api/admin/departments/:dept_id/quota", async (request, reply) => {
    const parsed = UpdateQuotaSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ success: false, errorCode: "FEDERIS-4040", message: "One or more fields contain invalid values. Please check your input and try again." });
    }
    const fields = Object.entries(parsed.data).filter(([, value]) => value !== undefined);
    if (!fields.length) {
      return reply.code(400).send({ success: false, error: "No quota fields to update" });
    }
    const { dept_id } = request.params as { dept_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const quota = await withTenantTransaction(pool, tenantId, async (client) => {
        const values = fields.map(([, value]) => value);
        const assignments = fields.map(([field], index) => `${field} = $${index + 3}`);
        const result = await client.query(
          `UPDATE federis_departments
           SET ${assignments.join(", ")}, updated_at = NOW()
           WHERE tenant_id = $1 AND dept_id = $2 RETURNING *`,
          [tenantId, dept_id, ...values]
        );
        if (!result.rows[0]) return undefined;
        await auditDepartment(client, tenantId, dept_id, "QUOTA_UPDATED", request.user.sub, {
          changes: parsed.data
        });
        return result.rows[0];
      });
      if (!quota) {
        return reply.code(404).send({ success: false, error: "Department not found" });
      }
      app.platform?.quotaEngine?.invalidateTenant(tenantId);
      return reply.send({ success: true, data: quota });
    } catch (error) {
      request.log.error(error, "Failed to update department quota");
      return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
  });

  app.get("/api/admin/departments/:dept_id/usage", async (request, reply) => {
    const { dept_id } = request.params as { dept_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, (client) =>
        client.query(
          `SELECT dept_id, tokens_consumed, gpu_hours_consumed AS gpu_hours,
                  api_calls AS requests_total, period_start, period_end
           FROM federis_department_usage
           WHERE tenant_id = $1 AND dept_id = $2
           ORDER BY period_start DESC LIMIT 12`,
          [tenantId, dept_id]
        )
      );
      return reply.send({ success: true, data: result.rows });
    } catch (error) {
      request.log.error(error, "Failed to retrieve department usage");
      return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
    }
  });
}

const sendDepartmentList = async (
  pool: Pool,
  request: FastifyRequest,
  reply: FastifyReply
) => {
  try {
    const tenantId = tenantIdFor(request);
    const { result, unregistered } = await withTenantTransaction(pool, tenantId, async (client) => ({
      result: await client.query(
        `${departmentSelect}
         WHERE d.tenant_id = $1 AND d.status <> 'ARCHIVED' ORDER BY d.name`,
        [tenantId]
      ),
      // Departments directory users belong to that have no record here —
      // so no budget, quota or cost rate applies to them.
      unregistered: await client.query<{ name: string; user_count: number }>(
        `SELECT e.department AS name, count(*)::int AS user_count
           FROM federis_employee_ai_users e
          WHERE e.tenant_id = $1 AND e.status = 'ACTIVE' AND coalesce(trim(e.department), '') <> ''
            AND NOT EXISTS (
              SELECT 1 FROM federis_departments d
               WHERE d.tenant_id = e.tenant_id AND lower(e.department) IN (lower(d.code), lower(d.name))
            )
          GROUP BY e.department ORDER BY e.department`,
        [tenantId]
      ).catch(() => ({ rows: [] as Array<{ name: string; user_count: number }> }))
    }));
    return reply.send({ success: true, data: result.rows, unregistered: unregistered.rows });
  } catch (error) {
    request.log.error(error, "Failed to list departments");
    return reply.status(503).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-5020",
    message: "The operation could not be completed due to a temporary service issue. Please try again.",
    suggestedAction: "Retry in a few moments",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });
  }
};
