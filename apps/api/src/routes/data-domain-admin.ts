import { randomUUID } from "node:crypto";

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { z } from "zod/v3";

import { requireRoles } from "./access-control.js";
import { loadEmployeeDirectoryUsers } from "../infrastructure/employee-directory.js";
import { deployableDefaultEmployeeModel } from "./model-approval.js";
import { installationTenant } from "../infrastructure/organization-tenant.js";

type FastifyWithPg = FastifyInstance & { pg?: { pool?: Pool } };

/**
 * Data-domain grant/revoke administration routes.
 *
 * federis_data_domains (the domain entity itself: create/list/get) already
 * has an admin API in tenant-admin.ts. What was missing — the actual ask
 * behind this file — is a way to dynamically grant or revoke a *user's*
 * access to an existing domain after it's created; previously
 * allowedDataDomains was only ever set once, at account provisioning time,
 * via a plain JSONB column with no update path. Structured identically to
 * workspace-admin.ts (same tenantIdFor/withTenantTransaction/audit-log
 * shape) since data domain and workspace are siblings under Tenant with the
 * same many-to-many-with-User relationship — see
 * packages/contracts/src/tenant-model.ts's WorkspaceSchema doc comment.
 */

const AssignUserSchema = z.object({
  user_id: z.string().min(1)
});

const LinkDataDomainSchema = z.object({
  domain_id: z.string().min(1)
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

const auditDataDomain = async (
  client: PoolClient,
  tenantId: string,
  domainId: string,
  action: "USER_ASSIGNED" | "USER_REMOVED",
  actorId: string,
  details: Record<string, unknown>
): Promise<void> => {
  await client.query(
    `INSERT INTO federis_data_domain_audit_log
       (event_id, tenant_id, domain_id, actor_id, action, details, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
    [randomUUID(), tenantId, domainId, actorId, action, JSON.stringify(details)]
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

export async function dataDomainAdminRoutes(app: FastifyInstance) {
  const pool = (app as FastifyWithPg).pg?.pool;
  if (!pool) {
    app.log.debug("Data-domain administration routes skipped: PostgreSQL not configured");
    return;
  }

  app.addHook(
    "preHandler",
    requireRoles(["PLATFORM_ADMIN"], "data-domain administration")
  );

  // Refreshes the in-memory user directory immediately after a grant/revoke
  // so it's usable at query time without an app restart — same pattern as
  // mutatePlatformUserAccount in admin.ts.
  const refreshUserDirectory = async (): Promise<void> => {
    app.platform.userDirectory.replaceAll(
      await loadEmployeeDirectoryUsers(pool, await deployableDefaultEmployeeModel(app))
    );
  };

  app.get("/api/admin/data-domains/:domain_id/users", async (request, reply) => {
    const { domain_id } = request.params as { domain_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, async (client) => {
        const domain = await client.query(
          "SELECT domain_id FROM federis_data_domains WHERE tenant_id = $1 AND domain_id = $2",
          [tenantId, domain_id]
        );
        if (!domain.rows[0]) return undefined;
        // LEFT JOIN both user stores — see the identical fix on
        // GET /api/admin/workspaces/:id/users for why an INNER JOIN to
        // only federis_platform_users silently dropped JIT-federated
        // employees from this list.
        return client.query(
          `SELECT udd.user_id AS id,
                  COALESCE(pu.username, eu.identity_email) AS username,
                  COALESCE(pu.display_name, eu.display_name) AS display_name,
                  COALESCE(pu.role, eu.role) AS role,
                  COALESCE(pu.status, eu.status) AS status,
                  udd.granted_by, udd.granted_at
           FROM federis_user_data_domains udd
           LEFT JOIN federis_platform_users pu
             ON pu.tenant_id = udd.tenant_id AND pu.user_id = udd.user_id
           LEFT JOIN federis_employee_ai_users eu
             ON eu.user_id = udd.user_id
           WHERE udd.tenant_id = $1 AND udd.domain_id = $2
           ORDER BY display_name`,
          [tenantId, domain_id]
        );
      });
      if (!result) {
        return reply.code(404).send({ success: false, error: "Data domain not found" });
      }
      return reply.send({ success: true, data: result.rows });
    } catch (error) {
      request.log.error(error, "Failed to retrieve data domain users");
      return serviceUnavailable(request, reply);
    }
  });

  app.post("/api/admin/data-domains/:domain_id/users", async (request, reply) => {
    const parsed = AssignUserSchema.safeParse(request.body);
    if (!parsed.success) {
      return invalidRequest(reply);
    }
    const { domain_id } = request.params as { domain_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const assigned = await withTenantTransaction(pool, tenantId, async (client) => {
        const domain = await client.query(
          "SELECT domain_id FROM federis_data_domains WHERE tenant_id = $1 AND domain_id = $2",
          [tenantId, domain_id]
        );
        if (!domain.rows[0]) return undefined;
        await client.query(
          `INSERT INTO federis_user_data_domains (tenant_id, user_id, domain_id, granted_by, granted_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT DO NOTHING`,
          [tenantId, parsed.data.user_id, domain_id, request.user.sub]
        );
        await auditDataDomain(client, tenantId, domain_id, "USER_ASSIGNED", request.user.sub, {
          user_id: parsed.data.user_id
        });
        return true;
      });
      if (!assigned) {
        return reply.code(404).send({ success: false, error: "Data domain not found" });
      }
      await refreshUserDirectory();
      return reply.code(201).send({ success: true, data: { domain_id, user_id: parsed.data.user_id } });
    } catch (error) {
      request.log.error(error, "Failed to assign user to data domain");
      return serviceUnavailable(request, reply);
    }
  });

  app.delete("/api/admin/data-domains/:domain_id/users/:user_id", async (request, reply) => {
    const { domain_id, user_id } = request.params as { domain_id: string; user_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const removed = await withTenantTransaction(pool, tenantId, async (client) => {
        const result = await client.query(
          `DELETE FROM federis_user_data_domains
           WHERE tenant_id = $1 AND domain_id = $2 AND user_id = $3`,
          [tenantId, domain_id, user_id]
        );
        if (result.rowCount === 0) return false;
        await auditDataDomain(client, tenantId, domain_id, "USER_REMOVED", request.user.sub, {
          user_id
        });
        return true;
      });
      if (!removed) {
        return reply.code(404).send({ success: false, error: "Data domain membership not found" });
      }
      await refreshUserDirectory();
      return reply.send({ success: true, data: { domain_id, user_id } });
    } catch (error) {
      request.log.error(error, "Failed to remove user from data domain");
      return serviceUnavailable(request, reply);
    }
  });

  // ── Workspace ↔ data-domain links ────────────────────────────────────────
  // The data domains a workspace works with. Both must belong to the caller's
  // tenant: each route looks both up under the tenant first, and the link
  // table's composite foreign keys refuse a cross-tenant pair regardless.

  const linkAudit = async (
    client: PoolClient,
    tenantId: string,
    workspaceId: string,
    action: "DATA_DOMAIN_LINKED" | "DATA_DOMAIN_UNLINKED",
    actorId: string,
    domainId: string
  ): Promise<void> => {
    await client.query(
      `INSERT INTO federis_workspace_audit_log
         (event_id, tenant_id, workspace_id, actor_id, action, details, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [randomUUID(), tenantId, workspaceId, actorId, action, JSON.stringify({ domain_id: domainId })]
    );
  };

  app.get("/api/admin/workspaces/:workspace_id/data-domains", async (request, reply) => {
    const { workspace_id } = request.params as { workspace_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, async (client) => {
        const workspace = await client.query(
          "SELECT workspace_id FROM federis_workspaces WHERE tenant_id = $1 AND workspace_id = $2",
          [tenantId, workspace_id]
        );
        if (!workspace.rows[0]) return undefined;
        return client.query(
          `SELECT d.domain_id, d.domain_name, d.domain_type, d.classification,
                  wd.linked_by, wd.linked_at
           FROM federis_workspace_data_domains wd
           JOIN federis_data_domains d ON d.tenant_id = wd.tenant_id AND d.domain_id = wd.domain_id
           WHERE wd.tenant_id = $1 AND wd.workspace_id = $2
           ORDER BY d.domain_name`,
          [tenantId, workspace_id]
        );
      });
      if (!result) {
        return reply.code(404).send({ success: false, error: "Workspace not found" });
      }
      return reply.send({ success: true, data: result.rows });
    } catch (error) {
      request.log.error(error, "Failed to list workspace data domains");
      return serviceUnavailable(request, reply);
    }
  });

  app.get("/api/admin/data-domains/:domain_id/workspaces", async (request, reply) => {
    const { domain_id } = request.params as { domain_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, async (client) => {
        const domain = await client.query(
          "SELECT domain_id FROM federis_data_domains WHERE tenant_id = $1 AND domain_id = $2",
          [tenantId, domain_id]
        );
        if (!domain.rows[0]) return undefined;
        return client.query(
          `SELECT w.workspace_id, w.name, w.code, w.status, w.owner_dept_id,
                  wd.linked_by, wd.linked_at
           FROM federis_workspace_data_domains wd
           JOIN federis_workspaces w ON w.tenant_id = wd.tenant_id AND w.workspace_id = wd.workspace_id
           WHERE wd.tenant_id = $1 AND wd.domain_id = $2
           ORDER BY w.name`,
          [tenantId, domain_id]
        );
      });
      if (!result) {
        return reply.code(404).send({ success: false, error: "Data domain not found" });
      }
      return reply.send({ success: true, data: result.rows });
    } catch (error) {
      request.log.error(error, "Failed to list data domain workspaces");
      return serviceUnavailable(request, reply);
    }
  });

  app.post("/api/admin/workspaces/:workspace_id/data-domains", async (request, reply) => {
    const parsed = LinkDataDomainSchema.safeParse(request.body);
    if (!parsed.success) {
      return invalidRequest(reply);
    }
    const { workspace_id } = request.params as { workspace_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const linked = await withTenantTransaction(pool, tenantId, async (client) => {
        const workspace = await client.query(
          "SELECT workspace_id FROM federis_workspaces WHERE tenant_id = $1 AND workspace_id = $2 AND status <> 'ARCHIVED'",
          [tenantId, workspace_id]
        );
        if (!workspace.rows[0]) return "workspace";
        const domain = await client.query(
          "SELECT domain_id FROM federis_data_domains WHERE tenant_id = $1 AND domain_id = $2",
          [tenantId, parsed.data.domain_id]
        );
        if (!domain.rows[0]) return "domain";
        const inserted = await client.query(
          `INSERT INTO federis_workspace_data_domains (tenant_id, workspace_id, domain_id, linked_by, linked_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT DO NOTHING`,
          [tenantId, workspace_id, parsed.data.domain_id, request.user.sub]
        );
        if (inserted.rowCount) {
          await linkAudit(client, tenantId, workspace_id, "DATA_DOMAIN_LINKED", request.user.sub, parsed.data.domain_id);
        }
        return "linked";
      });
      if (linked === "workspace") {
        return reply.code(404).send({ success: false, error: "Workspace not found" });
      }
      if (linked === "domain") {
        return reply.code(404).send({ success: false, error: "Data domain not found" });
      }
      return reply.code(201).send({ success: true, data: { workspace_id, domain_id: parsed.data.domain_id } });
    } catch (error) {
      request.log.error(error, "Failed to link data domain to workspace");
      return serviceUnavailable(request, reply);
    }
  });

  app.delete("/api/admin/workspaces/:workspace_id/data-domains/:domain_id", async (request, reply) => {
    const { workspace_id, domain_id } = request.params as { workspace_id: string; domain_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const removed = await withTenantTransaction(pool, tenantId, async (client) => {
        const result = await client.query(
          `DELETE FROM federis_workspace_data_domains
           WHERE tenant_id = $1 AND workspace_id = $2 AND domain_id = $3`,
          [tenantId, workspace_id, domain_id]
        );
        if (result.rowCount === 0) return false;
        await linkAudit(client, tenantId, workspace_id, "DATA_DOMAIN_UNLINKED", request.user.sub, domain_id);
        return true;
      });
      if (!removed) {
        return reply.code(404).send({ success: false, error: "Workspace data domain link not found" });
      }
      return reply.send({ success: true, data: { workspace_id, domain_id } });
    } catch (error) {
      request.log.error(error, "Failed to unlink data domain from workspace");
      return serviceUnavailable(request, reply);
    }
  });

  app.get("/api/admin/users/:user_id/data-domains", async (request, reply) => {
    const { user_id } = request.params as { user_id: string };
    try {
      const tenantId = tenantIdFor(request);
      const result = await withTenantTransaction(pool, tenantId, (client) =>
        client.query(
          `SELECT d.domain_id, d.domain_name, d.domain_type, d.classification,
                  udd.granted_by, udd.granted_at
           FROM federis_user_data_domains udd
           JOIN federis_data_domains d ON d.tenant_id = udd.tenant_id AND d.domain_id = udd.domain_id
           WHERE udd.tenant_id = $1 AND udd.user_id = $2
           ORDER BY d.domain_name`,
          [tenantId, user_id]
        )
      );
      return reply.send({ success: true, data: result.rows });
    } catch (error) {
      request.log.error(error, "Failed to retrieve user's data domains");
      return serviceUnavailable(request, reply);
    }
  });
}
