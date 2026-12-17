// Quota Administration API
// Provides CRUD for department quotas, user quota overrides, real-time usage,
// and cache invalidation after admin changes.
import { randomUUID } from "node:crypto";

import type { FastifyPluginAsync } from "fastify";
import type { Pool as PgPool } from "pg";
import { z } from "zod/v3";

import { queryModelGpuMetrics } from "../infrastructure/dcgm-metrics.js";
import { requireRoles } from "./access-control.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";
import { isPostgresPoolTimeout } from "../infrastructure/postgres-pool.js";

// A key's in-flight requests, whichever tenant they were counted under
// (quota-engine.ts keys them `apikey-concurrent:<tenant>:<key>`; key ids are unique).
const apiKeyConcurrency = (concurrentByKey: Record<string, number>, keyId: string): number =>
  Object.entries(concurrentByKey)
    .filter(([key]) => key.startsWith("apikey-concurrent:") && key.endsWith(`:${keyId}`))
    .reduce((total, [, count]) => total + count, 0);

const auth = { preHandler: requireRoles(["PLATFORM_ADMIN"], "quota-admin") };

const DeptQuotaUpdateSchema = z.object({
  rate_limit_rpm: z.number().int().positive().nullable().optional(),
  rate_limit_tokens_per_min: z.number().int().positive().nullable().optional(),
  max_concurrent_requests: z.number().int().positive().nullable().optional(),
  max_concurrent_users: z.number().int().positive().optional(),
  token_budget_monthly: z.number().int().min(0).optional(),
  gpu_share_percent: z.number().min(0).max(100).optional(),
  gpu_priority_class: z.enum(["GUARANTEED", "BURSTABLE", "BEST_EFFORT"]).optional()
});

const UserQuotaSetSchema = z.object({
  rate_limit_rpm: z.number().int().positive().nullable().optional(),
  rate_limit_tokens_per_min: z.number().int().positive().nullable().optional(),
  max_concurrent_requests: z.number().int().positive().nullable().optional(),
  token_budget_monthly: z.number().int().min(0).nullable().optional(),
  requests_enabled: z.boolean().optional(),
  reason: z.string().max(500).optional(),
  effective_from: z.string().datetime().nullable().optional(),
  effective_until: z.string().datetime().nullable().optional()
});

export const quotaAdminRoutes: FastifyPluginAsync = async (app) => {
  const pool = (app as { pg?: { pool?: PgPool } }).pg?.pool;

  // ── Quota snapshot (works without Postgres — uses in-memory engine) ──────

  // GET /api/admin/quotas/snapshot — live in-memory quota engine state
  app.get("/api/admin/quotas/snapshot", auth, async () => {
    return {
      generatedAt: new Date().toISOString(),
      engine: app.platform.quotaEngine.snapshot()
    };
  });

  if (!pool) {
    app.log.debug("Quota admin DB routes skipped: PostgreSQL not configured");
    return;
  }

  // ── Department quota management ───────────────────────────────────────────

  // GET /api/admin/quotas/departments — list all department quotas
  app.get("/api/admin/quotas/departments", auth, async (request) => {
    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const client = await pool.connect();
    try {
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const result = await client.query(
        `SELECT d.dept_id, d.name, d.code, d.status,
                d.token_budget_monthly, d.rate_limit_rpm, d.rate_limit_tokens_per_min,
                d.max_concurrent_requests, d.max_concurrent_users,
                d.gpu_share_percent, d.gpu_priority_class, d.gpu_burst_limit,
                d.updated_at AS quota_updated_at,
                COALESCE((
                  SELECT tokens_consumed FROM federis_department_usage u
                  WHERE u.tenant_id = d.tenant_id AND u.dept_id = d.dept_id
                    AND u.period_start = date_trunc('month', NOW())::date
                ), 0) AS tokens_consumed_mtd,
                COALESCE((
                  SELECT api_calls FROM federis_department_usage u
                  WHERE u.tenant_id = d.tenant_id AND u.dept_id = d.dept_id
                    AND u.period_start = date_trunc('month', NOW())::date
                ), 0) AS requests_mtd
         FROM federis_departments d
         WHERE d.tenant_id = $1 AND d.status <> 'ARCHIVED'
         ORDER BY d.name`,
        [tenantId]
      );
      return { departments: result.rows };
    } finally {
      client.release();
    }
  });

  // PATCH /api/admin/quotas/departments/:dept_id — update department quota
  app.patch("/api/admin/quotas/departments/:dept_id", auth, async (request, reply) => {
    const { dept_id } = z.object({ dept_id: z.string().min(1) }).parse(request.params);
    const parsed = DeptQuotaUpdateSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-4040",
    message: "One or more fields contain invalid values. Please check your input and try again.",
    suggestedAction: "Review and correct the highlighted fields",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });

    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const fields = Object.entries(parsed.data).filter(([, v]) => v !== undefined);
    if (!fields.length) return reply.status(400).send({ error: "No quota fields to update." });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);

      const assignments = fields.map(([col], i) => `${col} = $${i + 3}`);
      const values = fields.map(([, v]) => v);
      const result = await client.query(
        `UPDATE federis_departments
         SET ${assignments.join(", ")}, updated_at = NOW()
         WHERE tenant_id = $1 AND dept_id = $2
         RETURNING *`,
        [tenantId, dept_id, ...values]
      );
      if (!result.rows[0]) {
        await client.query("ROLLBACK");
        return reply.status(404).send({ error: "Department quota not found." });
      }

      // Get dept code for cache invalidation
      const deptRow = await client.query(
        "SELECT code FROM federis_departments WHERE tenant_id = $1 AND dept_id = $2",
        [tenantId, dept_id]
      );

      await client.query(
        `INSERT INTO federis_department_audit_log
           (event_id, tenant_id, dept_id, actor_id, action, details, created_at)
         VALUES ($1, $2, $3, $4, 'QUOTA_UPDATED', $5, NOW())`,
        [randomUUID(), tenantId, dept_id, request.user?.id ?? "system", JSON.stringify(parsed.data)]
      );
      await client.query("COMMIT");

      // Invalidate quota engine cache for this department
      if (deptRow.rows[0]?.code) {
        app.platform.quotaEngine.invalidate(tenantId, deptRow.rows[0].code);
      }
      // Workspaces this department owns cache its limits under their own keys.
      app.platform.quotaEngine.invalidateTenant(tenantId);

      return { quota: result.rows[0] };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  });

  // ── User quota overrides ──────────────────────────────────────────────────

  // GET /api/admin/quotas/users/:user_id — get a user's quota override
  app.get("/api/admin/quotas/users/:user_id", auth, async (request, reply) => {
    const { user_id } = z.object({ user_id: z.string().min(1) }).parse(request.params);
    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const client = await pool.connect();
    try {
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const result = await client.query(
        `SELECT * FROM federis_user_quotas WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, user_id]
      );
      if (!result.rows[0]) return reply.status(404).send({ error: "No quota override for this user." });
      return { quota: result.rows[0] };
    } finally {
      client.release();
    }
  });

  // PUT /api/admin/quotas/users/:user_id — set or replace a user quota override
  app.put("/api/admin/quotas/users/:user_id", auth, async (request, reply) => {
    const { user_id } = z.object({ user_id: z.string().min(1) }).parse(request.params);
    const parsed = UserQuotaSetSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-4040",
    message: "One or more fields contain invalid values. Please check your input and try again.",
    suggestedAction: "Review and correct the highlighted fields",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });

    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const data = parsed.data;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);

      const result = await client.query(
        `INSERT INTO federis_user_quotas
           (tenant_id, user_id, rate_limit_rpm, rate_limit_tokens_per_min,
            max_concurrent_requests, token_budget_monthly, requests_enabled,
            reason, set_by, effective_from, effective_until, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW())
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET
           rate_limit_rpm = EXCLUDED.rate_limit_rpm,
           rate_limit_tokens_per_min = EXCLUDED.rate_limit_tokens_per_min,
           max_concurrent_requests = EXCLUDED.max_concurrent_requests,
           token_budget_monthly = EXCLUDED.token_budget_monthly,
           requests_enabled = EXCLUDED.requests_enabled,
           reason = EXCLUDED.reason,
           set_by = EXCLUDED.set_by,
           effective_from = EXCLUDED.effective_from,
           effective_until = EXCLUDED.effective_until,
           updated_at = NOW()
         RETURNING *`,
        [
          tenantId, user_id,
          data.rate_limit_rpm ?? null,
          data.rate_limit_tokens_per_min ?? null,
          data.max_concurrent_requests ?? null,
          data.token_budget_monthly ?? null,
          data.requests_enabled ?? true,
          data.reason ?? null,
          request.user?.id ?? "system",
          data.effective_from ?? null,
          data.effective_until ?? null
        ]
      );

      await client.query(
        `INSERT INTO federis_department_audit_log
           (event_id, tenant_id, user_id, actor_id, action, details, created_at)
         VALUES ($1,$2,$3,$4,'USER_QUOTA_SET',$5,NOW())`,
        [randomUUID(), tenantId, user_id, request.user?.id ?? "system", JSON.stringify(data)]
      );
      await client.query("COMMIT");

      // Invalidate user's cached policy in the quota engine
      app.platform.quotaEngine.invalidate(tenantId, "", user_id);

      return reply.status(200).send({ quota: result.rows[0] });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  });

  // DELETE /api/admin/quotas/users/:user_id — remove user quota override (revert to dept defaults)
  app.delete("/api/admin/quotas/users/:user_id", auth, async (request, reply) => {
    const { user_id } = z.object({ user_id: z.string().min(1) }).parse(request.params);
    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const result = await client.query(
        "DELETE FROM federis_user_quotas WHERE tenant_id = $1 AND user_id = $2 RETURNING user_id",
        [tenantId, user_id]
      );
      if (!result.rows[0]) {
        await client.query("ROLLBACK");
        return reply.status(404).send({ error: "No quota override found for this user." });
      }
      await client.query(
        `INSERT INTO federis_department_audit_log
           (event_id, tenant_id, user_id, actor_id, action, details, created_at)
         VALUES ($1,$2,$3,$4,'USER_QUOTA_CLEARED','{}',NOW())`,
        [randomUUID(), tenantId, user_id, request.user?.id ?? "system"]
      );
      await client.query("COMMIT");
      app.platform.quotaEngine.invalidate(tenantId, "", user_id);
      return { removed: true, user_id };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  });

  // ── Usage reporting ───────────────────────────────────────────────────────

  // GET /api/admin/quotas/usage — current month usage across all departments
  app.get("/api/admin/quotas/usage", auth, async (request) => {
    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const client = await pool.connect();
    try {
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const result = await client.query(
        `SELECT d.name AS department_name, d.code AS department_code,
                u.tokens_consumed, u.tokens_in, u.tokens_out, u.tokens_budget, u.api_calls AS requests,
                u.gpu_hours_consumed, u.period_start, u.period_end,
                CASE WHEN u.tokens_budget > 0
                  THEN ROUND((u.tokens_consumed::numeric / u.tokens_budget) * 100, 1)
                  ELSE NULL
                END AS budget_used_pct
         FROM federis_department_usage u
         JOIN federis_departments d
           ON d.tenant_id = u.tenant_id AND d.dept_id = u.dept_id
         WHERE u.tenant_id = $1
           AND u.period_start = date_trunc('month', NOW())::date
         ORDER BY u.tokens_consumed DESC`,
        [tenantId]
      );
      return {
        period: new Date().toISOString().slice(0, 7),
        departments: result.rows
      };
    } finally {
      client.release();
    }
  });

  // GET /api/admin/quotas/departments/:dept_id/users — per-user usage for a department
  //
  // federis_user_usage carries one row per user per calendar day; the latest
  // day's row already holds the running month-to-date total (see
  // PostgresTokenBudgetGovernor), so DISTINCT ON (user_id) picks that one row
  // per user instead of returning every day's row for the month.
  app.get("/api/admin/quotas/departments/:dept_id/users", auth, async (request, reply) => {
    const { dept_id } = z.object({ dept_id: z.string().min(1) }).parse(request.params);
    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const client = await pool.connect();
    try {
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);

      const dept = await client.query<{ dept_id: string; name: string; code: string }>(
        "SELECT dept_id, name, code FROM federis_departments WHERE tenant_id = $1 AND dept_id = $2",
        [tenantId, dept_id]
      );
      if (!dept.rows[0]) return reply.status(404).send({ error: "Department not found." });

      // LEFT JOIN both user stores — an INNER JOIN to only
      // federis_platform_users silently dropped every JIT-federated
      // Keycloak employee's usage from this department view, same class
      // of bug as GET /api/admin/workspaces/:id/users.
      const result = await client.query(
        `SELECT uu.user_id,
                COALESCE(pu.display_name, eu.display_name) AS display_name,
                COALESCE(pu.department, eu.department) AS department,
                uu.tokens_consumed_month, uu.requests_month,
                uu.tokens_in_month, uu.tokens_out_month,
                uu.tokens_consumed_day, uu.requests_day, uu.last_request_at,
                uq.rate_limit_rpm AS override_rpm,
                uq.token_budget_monthly AS override_budget,
                uq.requests_enabled
         FROM (
           SELECT DISTINCT ON (user_id) *
           FROM federis_user_usage
           WHERE tenant_id = $1 AND usage_date >= date_trunc('month', NOW())::date
           ORDER BY user_id, usage_date DESC
         ) uu
         LEFT JOIN federis_platform_users pu
           ON pu.user_id = uu.user_id AND pu.tenant_id = uu.tenant_id
         LEFT JOIN federis_employee_ai_users eu
           ON eu.user_id = uu.user_id
         LEFT JOIN federis_user_quotas uq
           ON uq.tenant_id = uu.tenant_id AND uq.user_id = uu.user_id
         WHERE COALESCE(pu.department, eu.department) IN ($2, $3)
         ORDER BY uu.tokens_consumed_month DESC
         LIMIT 200`,
        [tenantId, dept.rows[0].name, dept.rows[0].code]
      );
      return { users: result.rows };
    } finally {
      client.release();
    }
  });

  // GET /api/admin/quotas/users — per-user usage across the whole tenant,
  // for the tenant-wide token analytics view (see the note on the
  // department-scoped route above for why DISTINCT ON is required).
  app.get("/api/admin/quotas/users", auth, async (request) => {
    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const client = await pool.connect();
    try {
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const result = await client.query(
        `SELECT uu.user_id, pu.display_name, pu.department, pu.role,
                uu.tokens_consumed_month, uu.requests_month,
                uu.tokens_in_month, uu.tokens_out_month,
                uu.tokens_consumed_day, uu.requests_day, uu.last_request_at,
                uq.rate_limit_rpm AS override_rpm,
                uq.token_budget_monthly AS override_budget,
                uq.requests_enabled
         FROM (
           SELECT DISTINCT ON (user_id) *
           FROM federis_user_usage
           WHERE tenant_id = $1 AND usage_date >= date_trunc('month', NOW())::date
           ORDER BY user_id, usage_date DESC
         ) uu
         JOIN federis_platform_users pu
           ON pu.user_id = uu.user_id AND pu.tenant_id = uu.tenant_id
         LEFT JOIN federis_user_quotas uq
           ON uq.tenant_id = uu.tenant_id AND uq.user_id = uu.user_id
         ORDER BY uu.tokens_consumed_month DESC
         LIMIT 500`,
        [tenantId]
      );
      return {
        period: new Date().toISOString().slice(0, 7),
        users: result.rows
      };
    } finally {
      client.release();
    }
  });

  // GET /api/admin/quotas/models — real per-model token/request/latency
  // usage, replacing what used to be illustrative-only mock data on the
  // Token Usage Analytics admin page. Combines three genuinely independent
  // real sources instead of fabricating anything the platform doesn't
  // actually track yet:
  //   - the governed model catalog (identity/runtime/serving status)
  //   - federis_model_token_usage (tokens produced, month-to-date — new
  //     table, written from PostgresTokenBudgetGovernor.finalize())
  //   - federis_model_output_samples (real latency/request-rate, already
  //     written on every completed request — see model-output-monitor.ts)
  //   - DCGM GPU hardware metrics via Prometheus (dcgm-metrics.ts) — left
  //     undefined per model when Prometheus/DCGM has no data for it yet,
  //     rather than shown as a fabricated zero.
  app.get("/api/admin/quotas/models", auth, async (request) => {
    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const client = await pool.connect();
    try {
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const catalog = await app.platform.adminRegistry.getModelCatalog();

      const tokenUsage = await client.query<{
        model_id: string;
        tokens_consumed_month: string;
        tokens_in_month: string;
        tokens_out_month: string;
        requests_month: number;
      }>(
        `SELECT model_id, tokens_consumed_month, tokens_in_month, tokens_out_month, requests_month
         FROM (
           SELECT DISTINCT ON (model_id) *
           FROM federis_model_token_usage
           WHERE tenant_id = $1 AND usage_date >= date_trunc('month', NOW())::date
           ORDER BY model_id, usage_date DESC
         ) latest`,
        [tenantId]
      );
      const tokenUsageByModel = new Map(tokenUsage.rows.map((row) => [row.model_id, row]));

      const activity = await client.query<{
        model_id: string;
        avg_latency_ms: string | null;
        requests_24h: string;
      }>(
        `SELECT model_id, AVG(latency_ms) AS avg_latency_ms, COUNT(*) AS requests_24h
         FROM federis_model_output_samples
         WHERE tenant_id = $1 AND recorded_at >= NOW() - INTERVAL '24 hours'
         GROUP BY model_id`,
        [tenantId]
      );
      const activityByModel = new Map(activity.rows.map((row) => [row.model_id, row]));

      const models = await Promise.all(
        catalog.models.map(async (model) => {
          const usage = tokenUsageByModel.get(model.id);
          const recentActivity = activityByModel.get(model.id);
          const requests24h = Number(recentActivity?.requests_24h ?? 0);
          const gpu = await queryModelGpuMetrics(model.id).catch(() => undefined);
          const status =
            model.status !== "APPROVED" || model.mrmf.lifecycleState !== "ACTIVE"
              ? "OFFLINE"
              : requests24h > 0 || gpu
                ? "RUNNING"
                : "IDLE";
          return {
            model_id: model.id,
            display_name: model.displayName,
            runtime_target: model.runtimeTarget,
            tokens_produced_month: Number(usage?.tokens_consumed_month ?? 0),
            tokens_in_month: Number(usage?.tokens_in_month ?? 0),
            tokens_out_month: Number(usage?.tokens_out_month ?? 0),
            requests_month: Number(usage?.requests_month ?? 0),
            requests_per_hour_24h: requests24h / 24,
            avg_latency_ms: recentActivity?.avg_latency_ms ? Number(recentActivity.avg_latency_ms) : null,
            gpu_count: gpu?.gpuCount ?? null,
            vram_used_gb: gpu?.vramUsedGB ?? null,
            vram_total_gb: gpu?.vramTotalGB ?? null,
            gpu_util_pct: gpu?.gpuUtilPct ?? null,
            status
          };
        })
      );

      return { models };
    } finally {
      client.release();
    }
  });

  // ── Quota hierarchy (department → workspace → user) ─────────────────────

  // GET /api/admin/quotas/hierarchy — every department with the workspaces it
  // owns: limits and this month's usage at each level. Workspace usage is part
  // of its department's (both are charged by the same reservation).
  app.get("/api/admin/quotas/hierarchy", auth, async (request) => {
    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const departments = await client.query(
        `SELECT d.dept_id, d.name, d.code, d.status, d.token_budget_monthly,
                d.rate_limit_rpm, d.rate_limit_tokens_per_min, d.max_concurrent_requests,
                COALESCE(u.tokens_consumed, 0) AS tokens_consumed_mtd,
                COALESCE(u.api_calls, 0) AS requests_mtd
         FROM federis_departments d
         LEFT JOIN federis_department_usage u
           ON u.tenant_id = d.tenant_id AND u.dept_id = d.dept_id
          AND u.period_start = date_trunc('month', NOW())::date
         WHERE d.tenant_id = $1 AND d.status <> 'ARCHIVED'
         ORDER BY d.name`,
        [tenantId]
      );
      const workspaces = await client.query(
        `SELECT w.workspace_id, w.name, w.code, w.status, w.owner_dept_id,
                w.token_budget_monthly, w.rate_limit_rpm, w.rate_limit_tokens_per_min,
                w.max_concurrent_requests,
                COALESCE(u.tokens_consumed, 0) AS tokens_consumed_mtd,
                COALESCE(u.api_calls, 0) AS requests_mtd
         FROM federis_workspaces w
         LEFT JOIN federis_workspace_usage u
           ON u.tenant_id = w.tenant_id AND u.workspace_id = w.workspace_id
          AND u.period_start = date_trunc('month', NOW())::date
         WHERE w.tenant_id = $1 AND w.status <> 'ARCHIVED'
         ORDER BY w.name`,
        [tenantId]
      );
      await client.query("COMMIT");
      const byOwner = new Map<string | null, unknown[]>();
      for (const workspace of workspaces.rows as Array<{ owner_dept_id: string | null }>) {
        const list = byOwner.get(workspace.owner_dept_id) ?? [];
        list.push(workspace);
        byOwner.set(workspace.owner_dept_id, list);
      }
      return {
        period: new Date().toISOString().slice(0, 7),
        departments: (departments.rows as Array<{ dept_id: string }>).map((department) => ({
          ...department,
          workspaces: byOwner.get(department.dept_id) ?? []
        })),
        unownedWorkspaces: byOwner.get(null) ?? []
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  // GET /api/admin/quotas/decisions — the audited quota decisions, newest first.
  // Filter by ?outcome=DENIED, ?userId=, ?workspaceId=, ?deptId=, ?requestId=.
  app.get("/api/admin/quotas/decisions", auth, async (request) => {
    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const query = z
      .object({
        outcome: z.enum(["ALLOWED", "DENIED"]).optional(),
        userId: z.string().min(1).optional(),
        workspaceId: z.string().min(1).optional(),
        deptId: z.string().min(1).optional(),
        requestId: z.string().min(1).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100)
      })
      .parse(request.query ?? {});
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const result = await client.query(
        `SELECT decision_id, request_id, user_id, dept_id, workspace_id, stage, outcome,
                deciding_scope, limit_type, reason, details, created_at
         FROM federis_quota_decisions
         WHERE tenant_id = $1
           AND ($2::text IS NULL OR outcome = $2)
           AND ($3::text IS NULL OR user_id = $3)
           AND ($4::text IS NULL OR workspace_id = $4)
           AND ($5::text IS NULL OR dept_id = $5)
           AND ($6::text IS NULL OR request_id = $6)
         ORDER BY created_at DESC
         LIMIT $7`,
        [
          tenantId,
          query.outcome ?? null,
          query.userId ?? null,
          query.workspaceId ?? null,
          query.deptId ?? null,
          query.requestId ?? null,
          query.limit
        ]
      );
      await client.query("COMMIT");
      return { decisions: result.rows };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  // GET /api/admin/quotas/audit — recent quota change audit log
  app.get("/api/admin/quotas/audit", auth, async (request) => {
    const tenantId = request.user?.tenantId ?? installationTenant(request.server.config);
    const { limit = "50" } = request.query as { limit?: string };
    const client = await pool.connect();
    try {
      await client.query("SELECT set_config($1, $2, true)", ["app.current_tenant_id", tenantId]);
      const result = await client.query(
        `SELECT l.event_id, l.dept_id, l.user_id, l.actor_id, l.action,
                l.details, l.created_at,
                d.name AS department_name
         FROM federis_department_audit_log l
         LEFT JOIN federis_departments d
           ON d.tenant_id = l.tenant_id AND d.dept_id = l.dept_id
         WHERE l.tenant_id = $1
         ORDER BY l.created_at DESC
         LIMIT $2`,
        [tenantId, Math.min(Number(limit), 200)]
      );
      return { events: result.rows };
    } finally {
      client.release();
    }
  });

  // ── API key quota management ──────────────────────────────────────────────
  // API keys are used by agents, workflows, and service accounts.
  // Rate limits are stored directly on the key record in the admin registry.
  // These endpoints let admins set per-key limits without touching the dept quota.

  const ApiKeyQuotaUpdateSchema = z.object({
    rateLimitRpm: z.number().int().positive().nullable().optional(),
    rateLimitTokensPerMin: z.number().int().positive().nullable().optional(),
    maxConcurrentRequests: z.number().int().positive().nullable().optional(),
    monthlyLimit: z.number().int().positive().nullable().optional(),
    isServiceAccount: z.boolean().optional(),
    workflowLabel: z.string().max(200).nullable().optional()
  });

  // GET /api/admin/quotas/api-keys — list all API keys with their quota settings
  app.get("/api/admin/quotas/api-keys", auth, async () => {
    const operations = await app.platform.adminRegistry.getOperations();
    const keys = (operations.apiKeys ?? []) as Array<{
      id: string;
      label: string;
      owner: string;
      status: string;
      monthlyLimit: number;
      monthlyUsage: number;
      scopes: string[];
      rateLimitRpm?: number | null;
      rateLimitTokensPerMin?: number | null;
      maxConcurrentRequests?: number | null;
      isServiceAccount?: boolean;
      workflowLabel?: string | null;
    }>;
    const engineSnapshot = app.platform.quotaEngine.snapshot();
    return {
      apiKeys: keys.map((k) => ({
        keyId: k.id,
        label: k.label,
        owner: k.owner,
        status: k.status,
        monthlyLimit: k.monthlyLimit,
        monthlyUsage: k.monthlyUsage,
        scopes: k.scopes,
        rateLimitRpm: k.rateLimitRpm ?? null,
        rateLimitTokensPerMin: k.rateLimitTokensPerMin ?? null,
        maxConcurrentRequests: k.maxConcurrentRequests ?? null,
        isServiceAccount: k.isServiceAccount ?? false,
        workflowLabel: k.workflowLabel ?? null,
        liveStats: {
          concurrentActive: apiKeyConcurrency(engineSnapshot.concurrentByDept, k.id)
        }
      }))
    };
  });

  // PATCH /api/admin/quotas/api-keys/:key_id — set rate limits on a specific API key
  app.patch("/api/admin/quotas/api-keys/:key_id", auth, async (request, reply) => {
    const { key_id } = z.object({ key_id: z.string().min(1) }).parse(request.params);
    const parsed = ApiKeyQuotaUpdateSchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({
    productName: "Federis AI",
    errorCode: "FEDERIS-4040",
    message: "One or more fields contain invalid values. Please check your input and try again.",
    suggestedAction: "Review and correct the highlighted fields",
    requestId: request.id,
    timestamp: new Date().toISOString()
  });

    const data = parsed.data;
    if (Object.values(data).every((v) => v === undefined)) {
      return reply.status(400).send({ error: "No quota fields provided." });
    }

    try {
      const result = await app.platform.adminRegistry.mutatePlatformApiKey(
        key_id,
        {
          actorId: request.user?.id ?? "platform_admin",
          reason: "API key quota updated via quota admin console.",
          action: "update_quota",
          ...data
        },
        "PLATFORM_ADMIN"
      );

      // Invalidate any in-flight concurrent tracking for this key
      app.platform.quotaEngine.invalidateApiKey(key_id);

      return {
        keyId: key_id,
        updated: data,
        operations: result
      };
    } catch (err) {
      if (isPostgresPoolTimeout(err)) throw err;
      const message = err instanceof Error ? err.message : "Failed to update API key quota.";
      return reply.status(500).send({ error: message });
    }
  });

  // GET /api/admin/quotas/api-keys/:key_id/stats — live stats for a specific key
  app.get("/api/admin/quotas/api-keys/:key_id/stats", auth, async (request, reply) => {
    const { key_id } = z.object({ key_id: z.string().min(1) }).parse(request.params);
    const operations = await app.platform.adminRegistry.getOperations();
    const key = (operations.apiKeys ?? []).find(
      (k: { id: string }) => k.id === key_id
    ) as {
      id: string; label: string; owner: string; status: string;
      monthlyLimit: number; monthlyUsage: number;
      rateLimitRpm?: number | null;
      rateLimitTokensPerMin?: number | null;
      maxConcurrentRequests?: number | null;
      isServiceAccount?: boolean;
      workflowLabel?: string | null;
    } | undefined;

    if (!key) return reply.status(404).send({ error: "API key not found." });

    const snapshot = app.platform.quotaEngine.snapshot();
    const concurrentActive = apiKeyConcurrency(snapshot.concurrentByDept, key_id);

    return {
      keyId: key_id,
      label: key.label,
      owner: key.owner,
      isServiceAccount: key.isServiceAccount ?? false,
      workflowLabel: key.workflowLabel ?? null,
      quota: {
        rateLimitRpm: key.rateLimitRpm ?? null,
        rateLimitTokensPerMin: key.rateLimitTokensPerMin ?? null,
        maxConcurrentRequests: key.maxConcurrentRequests ?? null,
        monthlyLimit: key.monthlyLimit,
        monthlyUsage: key.monthlyUsage,
        monthlyUsagePct: key.monthlyLimit > 0
          ? Math.round((key.monthlyUsage / key.monthlyLimit) * 100)
          : null
      },
      liveStats: {
        concurrentActive,
        status: key.status
      }
    };
  });
};
