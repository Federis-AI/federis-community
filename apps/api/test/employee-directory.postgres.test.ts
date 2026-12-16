import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import { defaultTenantId } from "../src/domain/defaults.js";
import {
  ensureEmployeeDirectoryTable,
  mutateDirectoryAccount,
  platformRoleForDirectoryRole,
  provisionAuthenticatedEmployee
} from "../src/infrastructure/employee-directory.js";
import type { AuthPrincipal } from "../src/domain/ports.js";

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;

// Regression coverage for a real production bug: a brand-new user
// authenticating via Google or a native Keycloak username/password account
// (neither carries a tenant_id JWT claim — only Microsoft Entra ID logins
// do, via Keycloak's microsoft-tenant-id-mapper sourcing Azure's `tid`
// claim) used to fall back to the literal "default-system-tenant", which
// has no corresponding federis_tenants row. Under strict validation this
// rejected the login outright; under the local-demo bypass it silently
// persisted a tenant_id that matched nothing real. Both now fall back to
// the same real, seeded defaultTenantId() every other part of the pipeline
// (query-service, policy-engine, retrieval-engine) already treats as
// authoritative.
describe.runIf(Boolean(databaseUrl))("provisionAuthenticatedEmployee — default tenant for non-Microsoft logins", () => {
  it("JIT-provisions a Google-style login (no tenant_id claim) into the real default tenant, not the broken 'default-system-tenant' literal", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      const suffix = randomUUID();
      const principal: AuthPrincipal = {
        subject: `google-oauth2|${suffix}`,
        userId: `google-user-${suffix}`,
        issuer: "https://accounts.google.com",
        roles: ["END_USER"],
        // Deliberately no tenantId — this is exactly what a Google-
        // federated or native Keycloak username/password login looks like
        // today: no tenant-bearing claim in the token at all.
        claims: { email: `${suffix}@example.com` }
      };

      const user = await provisionAuthenticatedEmployee(pool, principal, undefined, true);

      expect(user.tenantId).toBe(defaultTenantId());
      expect(user.tenantId).not.toBe("default-system-tenant");

      // Re-authenticating (existing-row path) must keep the same
      // JIT-assigned tenant rather than re-deriving it each time.
      const again = await provisionAuthenticatedEmployee(pool, principal, undefined, true);
      expect(again.tenantId).toBe(defaultTenantId());
    } finally {
      await pool.end();
    }
  });

  // Regression coverage for the follow-up report: a user created some
  // other way than this file's own fresh-INSERT branch (directly in
  // Keycloak's admin console, direct SQL, a migration/seed script — none
  // of those are code paths this repo controls) can land in
  // federis_employee_ai_users with tenant_id left NULL. The existing-row
  // UPDATE branch used to never touch tenant_id at all, so that NULL was
  // preserved forever across every subsequent login — the user would
  // never end up in the real default tenant no matter how many times they
  // logged in. The fix backfills a NULL tenant_id (via COALESCE, so an
  // already-assigned real tenant is never overwritten) the next time that
  // identity authenticates.
  it("backfills a NULL tenant_id on an existing row (e.g. a user created directly in Keycloak, not via this file's INSERT path) instead of preserving it forever", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      await ensureEmployeeDirectoryTable(pool);
      const suffix = randomUUID();
      const userId = `keycloak-created-user-${suffix}`;
      const email = `${suffix}@example.com`;
      const subject = `keycloak-oidc|${suffix}`;

      // Simulates a row created out-of-band with no tenant assigned —
      // exactly what a directly-Keycloak-created user (email + temporary
      // password, no tenant_id attribute set) looks like in this table.
      await pool.query(
        `insert into federis_employee_ai_users
           (user_id, display_name, role, tenant_id, region, assigned_regions, department, clearance, allowed_models, provisioned_by, identity_email)
         values ($1, $2, 'ANALYST_L2', NULL, 'IN', '["IN"]'::jsonb, 'Enterprise AI Users', 'PUBLIC', '[]'::jsonb, 'ADMIN', $3)`,
        [userId, "Pre-created User", email]
      );

      const principal: AuthPrincipal = {
        subject,
        userId,
        issuer: "https://keycloak.example.com/realms/federis",
        roles: ["END_USER"],
        claims: { email }
      };

      const user = await provisionAuthenticatedEmployee(pool, principal, undefined, true);
      expect(user.tenantId).toBe(defaultTenantId());

      const row = await pool.query("select tenant_id from federis_employee_ai_users where user_id = $1", [userId]);
      expect(row.rows[0]?.tenant_id).toBe(defaultTenantId());

      await pool.query("delete from federis_employee_ai_users where user_id = $1", [userId]);
    } finally {
      await pool.end();
    }
  });
});

describe.runIf(Boolean(databaseUrl))("directory role assignment — RMCB admin", () => {
  it("stores RMCB_ADMIN assigned from the Users console (the table's role check admits it)", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      const suffix = randomUUID();
      const user = await provisionAuthenticatedEmployee(
        pool,
        { subject: `kc|${suffix}`, userId: `rmcb-${suffix}`, roles: ["END_USER"], claims: { email: `${suffix}@example.com` } },
        undefined,
        true
      );
      const operations = { roles: [{ id: "role_rmcb_admin", name: "RMCB_ADMIN", assignable: true }] } as unknown as Parameters<typeof mutateDirectoryAccount>[3];
      await mutateDirectoryAccount(pool, user.id, { action: "update_profile", roleId: "role_rmcb_admin", actorId: "admin", reason: "Assign the committee role." } as Parameters<typeof mutateDirectoryAccount>[2], operations);
      const stored = await pool.query<{ role: string }>("select role from federis_employee_ai_users where user_id = $1", [user.id]);
      expect(stored.rows[0]?.role).toBe("RMCB_ADMIN");
      expect(platformRoleForDirectoryRole(stored.rows[0]!.role)).toBe("RMCB_ADMIN");
    } finally {
      await pool.end();
    }
  });
});

describe.runIf(Boolean(databaseUrl))("directory role assignment — model validator", () => {
  it("stores the validator as INTELLIGENCE_REVIEWER and signs it in as MODEL_VALIDATOR", async () => {
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      const suffix = randomUUID();
      const user = await provisionAuthenticatedEmployee(
        pool,
        { subject: `kc|${suffix}`, userId: `validator-${suffix}`, roles: ["END_USER"], claims: { email: `${suffix}@example.com` } },
        undefined,
        true
      );
      const operations = { roles: [{ id: "role_model_validator", name: "MODEL_VALIDATOR", assignable: true }] } as unknown as Parameters<typeof mutateDirectoryAccount>[3];
      await mutateDirectoryAccount(pool, user.id, { action: "update_profile", roleId: "role_model_validator", actorId: "admin", reason: "Assign the validator role." } as Parameters<typeof mutateDirectoryAccount>[2], operations);
      const stored = await pool.query<{ role: string }>("select role from federis_employee_ai_users where user_id = $1", [user.id]);
      expect(stored.rows[0]?.role).toBe("INTELLIGENCE_REVIEWER");
      expect(platformRoleForDirectoryRole(stored.rows[0]!.role)).toBe("MODEL_VALIDATOR");
      await pool.query("delete from federis_employee_ai_users where user_id = $1", [user.id]);
    } finally {
      await pool.end();
    }
  });
});
