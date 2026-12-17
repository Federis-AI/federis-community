import { randomUUID } from "node:crypto";

import Fastify, { type FastifyInstance } from "fastify";
import { Pool, type PoolClient } from "pg";
import { describe } from "vitest";

import { QuotaEngine } from "../../src/infrastructure/quota-engine.js";
import type { InvitationIdentityProvider } from "../../src/infrastructure/user-invitations.js";
import { dataDomainAdminRoutes } from "../../src/routes/data-domain-admin.js";
import { departmentAdminRoutes } from "../../src/routes/department-admin.js";
import { quotaAdminRoutes } from "../../src/routes/quota-admin.js";
import { userInvitationRoutes } from "../../src/routes/user-invitations.js";
import { workspaceAdminRoutes } from "../../src/routes/workspace-admin.js";

// PostgreSQL fixture for the organisation model (departments, workspaces,
// data domains, quotas, invitations).
//
// appPool switches every connection to the restricted federis_app role, so
// row-level security is enforced exactly as in production even when the test
// URL is a superuser (CI's database-contract job connects as postgres).
// adminPool seeds rows that need elevated rights (tenants).

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;
const adminUrl = process.env.FEDERIS_POSTGRES_ADMIN_TEST_URL ?? databaseUrl;

export const hasOrgPg = Boolean(databaseUrl && adminUrl);
export const describeIfOrgPg = describe.runIf(hasOrgPg);

export type OrgPg = {
  appPool: Pool;
  adminPool: Pool;
  newTenant(prefix?: string): Promise<string>;
  inTenant<T>(tenantId: string, run: (client: PoolClient) => Promise<T>): Promise<T>;
  seedDepartment(tenantId: string, input?: Partial<{ code: string; tokenBudgetMonthly: number; rpm: number; tpm: number; concurrent: number; status: string }>): Promise<{ deptId: string; code: string }>;
  seedDataDomain(tenantId: string): Promise<string>;
  close(): Promise<void>;
};

export const createOrgPg = (): OrgPg => {
  if (!databaseUrl || !adminUrl) throw new Error("FEDERIS_POSTGRES_TEST_URL is required; wrap the suite in describeIfOrgPg");
  const appPool = new Pool({ connectionString: databaseUrl, max: 6 });
  appPool.on("connect", (client) => {
    void client.query("SET ROLE federis_app");
  });
  const adminPool = new Pool({ connectionString: adminUrl, max: 2 });

  const inTenant = async <T>(tenantId: string, run: (client: PoolClient) => Promise<T>): Promise<T> => {
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
      const result = await run(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  };

  return {
    appPool,
    adminPool,
    inTenant,
    async newTenant(prefix = "org-test") {
      const tenantId = `${prefix}-${randomUUID()}`;
      await adminPool.query(
        `INSERT INTO federis_tenants (tenant_id, tenant_name, tenant_type, data_residency, max_classification, status)
         VALUES ($1, $1, 'ENTERPRISE', 'IN', 'SECRET', 'ACTIVE')`,
        [tenantId]
      );
      return tenantId;
    },
    async seedDepartment(tenantId, input = {}) {
      const deptId = `dept_${randomUUID().slice(0, 12)}`;
      const code = input.code ?? `dept-${randomUUID().slice(0, 8)}`;
      await inTenant(tenantId, (client) =>
        client.query(
          `INSERT INTO federis_departments
             (dept_id, tenant_id, name, code, head_name, status, token_budget_monthly,
              gpu_share_percent, max_concurrent_users, rate_limit_rpm, rate_limit_tokens_per_min,
              max_concurrent_requests)
           VALUES ($1, $2, $3, $3, 'Head', $4, $5, 0, 50, $6, $7, $8)`,
          [
            deptId,
            tenantId,
            code,
            input.status ?? "ACTIVE",
            input.tokenBudgetMonthly ?? 0,
            // Department limits are NOT NULL (migration 0075); a test that
            // does not set one gets a ceiling it will never reach.
            input.rpm ?? 100_000,
            input.tpm ?? 100_000_000,
            input.concurrent ?? 100_000
          ]
        )
      );
      return { deptId, code };
    },
    async seedDataDomain(tenantId) {
      const domainId = `dom_${randomUUID().slice(0, 12)}`;
      await adminPool.query(
        `INSERT INTO federis_data_domains (domain_id, tenant_id, domain_name, domain_type, classification, owner_user_id)
         VALUES ($1, $2, $1, 'GENERAL', 'CONFIDENTIAL', 'owner')`,
        [domainId, tenantId]
      );
      return domainId;
    },
    async close() {
      await appPool.end();
      await adminPool.end();
    }
  };
};

/**
 * The organisation admin routes on a bare Fastify instance. Each request acts
 * as a PLATFORM_ADMIN of the tenant named in its `x-test-tenant` header.
 */
export const buildOrgAdminApp = async (
  pool: Pool,
  options: { identityProvider?: InvitationIdentityProvider | null; quotaEngine?: QuotaEngine } = {}
): Promise<FastifyInstance> => {
  const app = Fastify();
  app.decorate("pg", { pool } as never);
  app.decorate("config", {
    FEDERIS_TENANCY_MODE: "multi-tenant",
    FEDERIS_AUTH_MODE: "keycloak",
    FEDERIS_DEPLOYMENT_PROFILE: "production"
  } as never);
  app.decorate("platform", {
    quotaEngine: options.quotaEngine ?? new QuotaEngine(pool),
    metricsRegistry: { incrementCounter: () => undefined },
    userDirectory: { replaceAll: () => undefined, getUserById: () => undefined, listUsers: () => [] },
    adminRegistry: { getModelCatalog: async () => ({ models: [] }), getOperations: async () => ({ apiKeys: [], users: [] }) }
  } as never);
  app.addHook("onRequest", async (request) => {
    const tenantId = String(request.headers["x-test-tenant"] ?? "");
    request.authPrincipal = {
      userId: `admin-${tenantId}`,
      subject: `admin-${tenantId}`,
      roles: ["PLATFORM_ADMIN"],
      tenantId
    } as never;
  });
  await app.register(departmentAdminRoutes);
  await app.register(workspaceAdminRoutes);
  await app.register(dataDomainAdminRoutes);
  await app.register(quotaAdminRoutes);
  await app.register(userInvitationRoutes, { identityProvider: options.identityProvider ?? null });
  await app.ready();
  return app;
};
