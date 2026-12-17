import { randomUUID } from "node:crypto";

import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresTokenBudgetGovernor } from "../src/infrastructure/execution-governance.js";
import { QuotaEngine } from "../src/infrastructure/quota-engine.js";
import type { KeycloakUserSummary } from "../src/infrastructure/keycloak-admin.js";
import { markInvitationAccepted, type InvitationIdentityProvider } from "../src/infrastructure/user-invitations.js";
import { buildOrgAdminApp, createOrgPg, describeIfOrgPg, type OrgPg } from "./helpers/org-pg.js";

// Issue 6: department-owned workspaces, the department → workspace → user
// quota hierarchy, workspace ↔ data-domain links, invitations, and tenant
// isolation of every new table and route — against PostgreSQL, through the
// restricted federis_app role (row-level security enforced).

class FakeKeycloak implements InvitationIdentityProvider {
  readonly users = new Map<string, KeycloakUserSummary>();
  readonly emails: Array<{ id: string; actions: string[]; lifespan: number }> = [];
  readonly deleted: string[] = [];
  failNextEmail = false;

  async findUserByEmail(email: string) {
    return [...this.users.values()].find((user) => user.email === email) ?? null;
  }
  async inviteUser(input: { username: string; email: string; requiredActions: string[] }) {
    const id = randomUUID();
    this.users.set(id, { id, username: input.username, email: input.email, emailVerified: false, requiredActions: input.requiredActions });
    return { keycloakUserId: id };
  }
  async sendExecuteActionsEmail(id: string, actions: string[], lifespan: number) {
    if (this.failNextEmail) {
      this.failNextEmail = false;
      throw new Error("SMTP unavailable");
    }
    this.emails.push({ id, actions, lifespan });
  }
  async getUser(id: string) {
    return this.users.get(id) ?? null;
  }
  async deleteUser(id: string) {
    this.deleted.push(id);
    this.users.delete(id);
  }
  /** What Keycloak shows once the user followed the link. */
  complete(id: string) {
    const user = this.users.get(id)!;
    this.users.set(id, { ...user, emailVerified: true, requiredActions: [] });
  }
}

const as = (tenantId: string) => ({ "x-test-tenant": tenantId });

describeIfOrgPg("organisation model (PostgreSQL)", () => {
  let pg: OrgPg;
  let app: FastifyInstance;
  let keycloak: FakeKeycloak;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    pg = createOrgPg();
    keycloak = new FakeKeycloak();
    app = await buildOrgAdminApp(pg.appPool, { identityProvider: keycloak });
    tenantA = await pg.newTenant("org-a");
    tenantB = await pg.newTenant("org-b");
  });

  afterAll(async () => {
    await app?.close();
    await pg?.close();
  });

  const createWorkspace = async (tenantId: string, body: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/admin/workspaces",
      headers: as(tenantId),
      payload: { name: `WS ${randomUUID().slice(0, 6)}`, code: `ws-${randomUUID().slice(0, 8)}`, ...body }
    });

  describe("department-owned workspaces", () => {
    it("creates a workspace owned by a department of the same tenant and lists it under that department", async () => {
      const dept = await pg.seedDepartment(tenantA);
      const created = await createWorkspace(tenantA, { owner_dept_id: dept.deptId, token_budget_monthly: 5000, rate_limit_rpm: 10 });
      expect(created.statusCode).toBe(201);
      const workspace = created.json().data;
      expect(workspace).toMatchObject({ owner_dept_id: dept.deptId, owner_dept_code: dept.code, rate_limit_rpm: 10 });
      expect(Number(workspace.token_budget_monthly)).toBe(5000);

      const owned = await app.inject({ method: "GET", url: `/api/admin/departments/${dept.deptId}/workspaces`, headers: as(tenantA) });
      expect(owned.statusCode).toBe(200);
      expect(owned.json().data.map((row: { workspace_id: string }) => row.workspace_id)).toEqual([workspace.workspace_id]);
    });

    it("refuses an owner department from another tenant, at the API and in the schema", async () => {
      const foreign = await pg.seedDepartment(tenantB);
      const refused = await createWorkspace(tenantA, { owner_dept_id: foreign.deptId });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().errorCode).toBe("FEDERIS-4041");

      // Even a direct write cannot pair a tenant-A workspace with a tenant-B department.
      await expect(
        pg.inTenant(tenantA, (client) =>
          client.query(
            `INSERT INTO federis_workspaces (workspace_id, tenant_id, name, code, owner_dept_id)
             VALUES ($1, $2, 'x', $3, $4)`,
            [`ws_${randomUUID().slice(0, 12)}`, tenantA, `x-${randomUUID().slice(0, 8)}`, foreign.deptId]
          )
        )
      ).rejects.toThrow(/fk_workspaces_owner_department/);
    });

    it("changes the owner, audits it, and will not archive a department that still owns workspaces", async () => {
      const first = await pg.seedDepartment(tenantA);
      const second = await pg.seedDepartment(tenantA);
      const workspace = (await createWorkspace(tenantA, { owner_dept_id: first.deptId })).json().data;

      const blocked = await app.inject({ method: "DELETE", url: `/api/admin/departments/${first.deptId}`, headers: as(tenantA) });
      expect(blocked.statusCode).toBe(409);

      const moved = await app.inject({
        method: "PUT",
        url: `/api/admin/workspaces/${workspace.workspace_id}`,
        headers: as(tenantA),
        payload: { owner_dept_id: second.deptId }
      });
      expect(moved.statusCode).toBe(200);
      expect(moved.json().data.owner_dept_id).toBe(second.deptId);
      const audit = await pg.inTenant(tenantA, (client) =>
        client.query("SELECT action, details FROM federis_workspace_audit_log WHERE tenant_id = $1 AND workspace_id = $2 AND action = 'OWNER_CHANGED'", [tenantA, workspace.workspace_id])
      );
      expect(audit.rows[0]?.details).toEqual({ from: first.deptId, to: second.deptId });

      const archived = await app.inject({ method: "DELETE", url: `/api/admin/departments/${first.deptId}`, headers: as(tenantA) });
      expect(archived.statusCode).toBe(200);
    });

    it("sets workspace limits through the quota route", async () => {
      const workspace = (await createWorkspace(tenantA, {})).json().data;
      const updated = await app.inject({
        method: "PUT",
        url: `/api/admin/workspaces/${workspace.workspace_id}/quota`,
        headers: as(tenantA),
        payload: { token_budget_monthly: 900, max_concurrent_requests: 3 }
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json().data).toMatchObject({ max_concurrent_requests: 3 });
      const invalid = await app.inject({
        method: "PUT",
        url: `/api/admin/workspaces/${workspace.workspace_id}/quota`,
        headers: as(tenantA),
        payload: { rate_limit_rpm: 0 }
      });
      expect(invalid.statusCode).toBe(400);
    });
  });

  describe("workspace ↔ data-domain links", () => {
    it("links and unlinks a domain of the same tenant, lists it from both ends, and audits both", async () => {
      const workspace = (await createWorkspace(tenantA, {})).json().data;
      const domainId = await pg.seedDataDomain(tenantA);
      const linked = await app.inject({
        method: "POST",
        url: `/api/admin/workspaces/${workspace.workspace_id}/data-domains`,
        headers: as(tenantA),
        payload: { domain_id: domainId }
      });
      expect(linked.statusCode).toBe(201);

      const fromWorkspace = await app.inject({ method: "GET", url: `/api/admin/workspaces/${workspace.workspace_id}/data-domains`, headers: as(tenantA) });
      expect(fromWorkspace.json().data.map((row: { domain_id: string }) => row.domain_id)).toEqual([domainId]);
      const fromDomain = await app.inject({ method: "GET", url: `/api/admin/data-domains/${domainId}/workspaces`, headers: as(tenantA) });
      expect(fromDomain.json().data.map((row: { workspace_id: string }) => row.workspace_id)).toEqual([workspace.workspace_id]);
      const listed = await app.inject({ method: "GET", url: `/api/admin/workspaces/${workspace.workspace_id}`, headers: as(tenantA) });
      expect(listed.json().data.data_domain_ids).toEqual([domainId]);

      const unlinked = await app.inject({ method: "DELETE", url: `/api/admin/workspaces/${workspace.workspace_id}/data-domains/${domainId}`, headers: as(tenantA) });
      expect(unlinked.statusCode).toBe(200);
      const actions = await pg.inTenant(tenantA, (client) =>
        client.query("SELECT action FROM federis_workspace_audit_log WHERE tenant_id = $1 AND workspace_id = $2 ORDER BY created_at", [tenantA, workspace.workspace_id])
      );
      expect(actions.rows.map((row) => row.action)).toEqual(expect.arrayContaining(["DATA_DOMAIN_LINKED", "DATA_DOMAIN_UNLINKED"]));
    });

    it("will not link another tenant's data domain, and refuses the pair in the schema too", async () => {
      const workspace = (await createWorkspace(tenantA, {})).json().data;
      const foreignDomain = await pg.seedDataDomain(tenantB);
      const refused = await app.inject({
        method: "POST",
        url: `/api/admin/workspaces/${workspace.workspace_id}/data-domains`,
        headers: as(tenantA),
        payload: { domain_id: foreignDomain }
      });
      expect(refused.statusCode).toBe(404);
      await expect(
        pg.inTenant(tenantA, (client) =>
          client.query(
            "INSERT INTO federis_workspace_data_domains (tenant_id, workspace_id, domain_id, linked_by) VALUES ($1, $2, $3, 'x')",
            [tenantA, workspace.workspace_id, foreignDomain]
          )
        )
      ).rejects.toThrow(/fk_workspace_data_domains_domain/);
    });
  });

  describe("monthly budget: usage rolls up and the tightest ceiling wins", () => {
    const governor = () => new PostgresTokenBudgetGovernor(pg.appPool);
    const usage = async (tenantId: string, deptId: string, workspaceId: string, userId: string) =>
      pg.inTenant(tenantId, async (client) => ({
        dept: Number((await client.query("SELECT tokens_consumed FROM federis_department_usage WHERE tenant_id = $1 AND dept_id = $2", [tenantId, deptId])).rows[0]?.tokens_consumed ?? 0),
        workspace: Number((await client.query("SELECT tokens_consumed FROM federis_workspace_usage WHERE tenant_id = $1 AND workspace_id = $2", [tenantId, workspaceId])).rows[0]?.tokens_consumed ?? 0),
        user: Number((await client.query("SELECT tokens_consumed_month FROM federis_user_usage WHERE tenant_id = $1 AND user_id = $2 AND usage_date = CURRENT_DATE", [tenantId, userId])).rows[0]?.tokens_consumed_month ?? 0)
      }));

    it("charges the user, the workspace and its owning department, and reconciles all three on finalize", async () => {
      const owner = await pg.seedDepartment(tenantA, { tokenBudgetMonthly: 10_000 });
      const workspace = (await createWorkspace(tenantA, { owner_dept_id: owner.deptId, token_budget_monthly: 5_000 })).json().data;
      const userId = `user-${randomUUID()}`;
      // The user's own department is not the owner: the owner is charged.
      const decision = await governor().reserve({
        tenantId: tenantA,
        department: "some-other-department",
        estimatedTokens: 400,
        requestId: `req-${randomUUID()}`,
        userId,
        workspaceId: workspace.workspace_id
      });
      expect(decision.outcome).toBe("RESERVED");
      expect(await usage(tenantA, owner.deptId, workspace.workspace_id, userId)).toEqual({ dept: 400, workspace: 400, user: 400 });

      await governor().finalize(decision, 250);
      expect(await usage(tenantA, owner.deptId, workspace.workspace_id, userId)).toEqual({ dept: 250, workspace: 250, user: 250 });

      const decisions = await pg.inTenant(tenantA, (client) =>
        client.query("SELECT stage, outcome, dept_id, workspace_id, details FROM federis_quota_decisions WHERE tenant_id = $1 AND user_id = $2", [tenantA, userId])
      );
      expect(decisions.rows).toHaveLength(1);
      expect(decisions.rows[0]).toMatchObject({ stage: "BUDGET", outcome: "ALLOWED", dept_id: owner.deptId, workspace_id: workspace.workspace_id });
      expect(decisions.rows[0].details.scopes.map((scope: { scope: string }) => scope.scope)).toEqual(["DEPARTMENT", "WORKSPACE", "USER"]);
    });

    it.each([
      { name: "workspace", dept: 10_000, workspace: 900, user: null as number | null, expected: "WORKSPACE" },
      { name: "department", dept: 800, workspace: 1_000, user: null as number | null, expected: "DEPARTMENT" },
      { name: "user", dept: 10_000, workspace: 5_000, user: 600, expected: "USER" }
    ])("denies on the $name ceiling when it is the tightest, and audits the decision", async ({ dept, workspace, user, expected }) => {
      const owner = await pg.seedDepartment(tenantA, { tokenBudgetMonthly: dept });
      const ws = (await createWorkspace(tenantA, { owner_dept_id: owner.deptId, token_budget_monthly: workspace })).json().data;
      const userId = `user-${randomUUID()}`;
      if (user !== null) {
        await pg.inTenant(tenantA, (client) =>
          client.query("INSERT INTO federis_user_quotas (tenant_id, user_id, token_budget_monthly) VALUES ($1, $2, $3)", [tenantA, userId, user])
        );
      }
      const reserve = (estimatedTokens: number) =>
        governor().reserve({ tenantId: tenantA, department: owner.code, estimatedTokens, requestId: `req-${randomUUID()}`, userId, workspaceId: ws.workspace_id });

      expect((await reserve(500)).outcome).toBe("RESERVED");
      const denied = await reserve(500);
      expect(denied).toMatchObject({ outcome: "DENIED", decidingScope: expected });

      // Nothing was charged for the denied request.
      expect(await usage(tenantA, owner.deptId, ws.workspace_id, userId)).toEqual({ dept: 500, workspace: 500, user: 500 });
      const audited = await pg.inTenant(tenantA, (client) =>
        client.query("SELECT outcome, deciding_scope FROM federis_quota_decisions WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at", [tenantA, userId])
      );
      expect(audited.rows).toEqual([
        { outcome: "ALLOWED", deciding_scope: null },
        { outcome: "DENIED", deciding_scope: expected }
      ]);
    });

    it("denies a request made in a suspended workspace", async () => {
      const owner = await pg.seedDepartment(tenantA);
      const ws = (await createWorkspace(tenantA, { owner_dept_id: owner.deptId, status: "SUSPENDED" })).json().data;
      const decision = await governor().reserve({ tenantId: tenantA, department: owner.code, estimatedTokens: 10, requestId: `req-${randomUUID()}`, userId: `u-${randomUUID()}`, workspaceId: ws.workspace_id });
      expect(decision).toMatchObject({ outcome: "DENIED", decidingScope: "WORKSPACE" });
    });
  });

  describe("rate limits: per-scope counters, tightest limit wins", () => {
    it("counts every user of a workspace against its limit, and only that workspace", async () => {
      const engine = new QuotaEngine(pg.appPool, { durableCounters: true });
      const owner = await pg.seedDepartment(tenantA, { rpm: 50 });
      const busy = (await createWorkspace(tenantA, { owner_dept_id: owner.deptId, rate_limit_rpm: 2 })).json().data;
      const quiet = (await createWorkspace(tenantA, { owner_dept_id: owner.deptId })).json().data;
      const request = (userId: string, workspaceId: string) =>
        engine.acquire({ tenantId: tenantA, userId, department: owner.code, workspaceId, requestId: `req-${randomUUID()}` });

      const alice = `alice-${randomUUID()}`;
      const bob = `bob-${randomUUID()}`;
      expect((await request(alice, busy.workspace_id)).allowed).toBe(true);
      expect((await request(bob, busy.workspace_id)).allowed).toBe(true);
      const third = await request(alice, busy.workspace_id);
      expect(third).toMatchObject({ allowed: false, limitType: "RPM", decidingScope: "WORKSPACE" });
      expect(third.headers["X-RateLimit-Limit-RPM"]).toBe("2");

      // The other workspace of the same department still has room.
      expect((await request(bob, quiet.workspace_id)).allowed).toBe(true);

      const decisions = await pg.inTenant(tenantA, (client) =>
        client.query("SELECT outcome, deciding_scope FROM federis_quota_decisions WHERE tenant_id = $1 AND stage = 'RATE' AND user_id IN ($2, $3) ORDER BY created_at", [tenantA, alice, bob])
      );
      expect(decisions.rows.map((row) => row.outcome)).toEqual(["ALLOWED", "ALLOWED", "DENIED", "ALLOWED"]);
    });

    it("lets a user override narrow, never widen, the workspace and department limits", async () => {
      const engine = new QuotaEngine(pg.appPool, { durableCounters: true });
      const owner = await pg.seedDepartment(tenantA, { concurrent: 5 });
      const ws = (await createWorkspace(tenantA, { owner_dept_id: owner.deptId, max_concurrent_requests: 2 })).json().data;
      const userId = `user-${randomUUID()}`;
      await pg.inTenant(tenantA, (client) =>
        client.query("INSERT INTO federis_user_quotas (tenant_id, user_id, max_concurrent_requests) VALUES ($1, $2, 10)", [tenantA, userId])
      );
      const acquire = () => engine.acquire({ tenantId: tenantA, userId, department: owner.code, workspaceId: ws.workspace_id });
      const first = await acquire();
      const second = await acquire();
      expect([first.allowed, second.allowed]).toEqual([true, true]);
      const third = await acquire();
      expect(third).toMatchObject({ allowed: false, limitType: "CONCURRENT", decidingScope: "WORKSPACE" });

      await first.release();
      await first.release(); // a second release gives nothing back twice
      expect((await acquire()).allowed).toBe(true);
      expect((await acquire()).allowed).toBe(false);
    });
  });

  describe("invitations", () => {
    it("invites through Keycloak, pre-assigns department and access, and reports the status through to accepted", async () => {
      const dept = await pg.seedDepartment(tenantA);
      const ws = (await createWorkspace(tenantA, {})).json().data;
      const domainId = await pg.seedDataDomain(tenantA);
      const email = `${randomUUID()}@example.com`;
      const invited = await app.inject({
        method: "POST",
        url: "/api/admin/users/invitations",
        headers: as(tenantA),
        payload: { email, display_name: "Priya Nair", dept_id: dept.deptId, workspace_ids: [ws.workspace_id], data_domain_ids: [domainId], lifespan_hours: 24 }
      });
      expect(invited.statusCode).toBe(201);
      const invitation = invited.json().data;
      expect(invitation).toMatchObject({ status: "SENT", email, dept_id: dept.deptId });
      const kcId = invitation.keycloak_user_id as string;
      expect(keycloak.emails.find((sent) => sent.id === kcId)).toEqual({ id: kcId, actions: ["VERIFY_EMAIL", "UPDATE_PASSWORD"], lifespan: 86_400 });

      const assigned = await pg.inTenant(tenantA, async (client) => ({
        workspaces: (await client.query("SELECT workspace_id FROM federis_user_workspaces WHERE tenant_id = $1 AND user_id = $2", [tenantA, kcId])).rows,
        domains: (await client.query("SELECT domain_id FROM federis_user_data_domains WHERE tenant_id = $1 AND user_id = $2", [tenantA, kcId])).rows,
        directory: (await client.query("SELECT department, identity_email, provisioning_source FROM federis_employee_ai_users WHERE user_id = $1", [kcId])).rows[0]
      }));
      expect(assigned).toEqual({
        workspaces: [{ workspace_id: ws.workspace_id }],
        domains: [{ domain_id: domainId }],
        directory: { department: dept.code, identity_email: email, provisioning_source: "INVITATION" }
      });

      const stillSent = await app.inject({ method: "GET", url: `/api/admin/users/invitations/${invitation.invitation_id}`, headers: as(tenantA) });
      expect(stillSent.json().data.status).toBe("SENT");
      keycloak.complete(kcId);
      const listed = await app.inject({ method: "GET", url: "/api/admin/users/invitations", headers: as(tenantA) });
      expect(listed.json().data.find((row: { invitation_id: string }) => row.invitation_id === invitation.invitation_id).status).toBe("ACCEPTED");
    });

    it("is accepted by the invited user's first sign-in", async () => {
      const email = `${randomUUID()}@example.com`;
      const invitation = (await app.inject({ method: "POST", url: "/api/admin/users/invitations", headers: as(tenantA), payload: { email, display_name: "Sam" } })).json().data;
      expect(await markInvitationAccepted(pg.appPool, tenantA, invitation.keycloak_user_id)).toBe(true);
      const after = await app.inject({ method: "GET", url: `/api/admin/users/invitations/${invitation.invitation_id}`, headers: as(tenantA) });
      expect(after.json().data.status).toBe("ACCEPTED");
      // Another tenant's context cannot accept it.
      expect(await markInvitationAccepted(pg.appPool, tenantB, invitation.keycloak_user_id)).toBe(false);
    });

    it("refuses a second open invitation, an existing account and an assignment from another tenant", async () => {
      const email = `${randomUUID()}@example.com`;
      expect((await app.inject({ method: "POST", url: "/api/admin/users/invitations", headers: as(tenantA), payload: { email, display_name: "A" } })).statusCode).toBe(201);
      const again = await app.inject({ method: "POST", url: "/api/admin/users/invitations", headers: as(tenantA), payload: { email, display_name: "A" } });
      expect(again.statusCode).toBe(409);
      expect(again.json().errorCode).toBe("ALREADY_INVITED");

      const existing = await app.inject({ method: "POST", url: "/api/admin/users/invitations", headers: as(tenantB), payload: { email, display_name: "A" } });
      expect(existing.statusCode).toBe(409);
      expect(existing.json()).toMatchObject({ errorCode: "ACCOUNT_EXISTS", data: { status: "FAILED" } });

      const foreignWorkspace = (await createWorkspace(tenantB, {})).json().data;
      const cross = await app.inject({
        method: "POST",
        url: "/api/admin/users/invitations",
        headers: as(tenantA),
        payload: { email: `${randomUUID()}@example.com`, display_name: "B", workspace_ids: [foreignWorkspace.workspace_id] }
      });
      expect(cross.statusCode).toBe(400);
      expect(cross.json().errorCode).toBe("INVALID_ASSIGNMENT");
    });

    it("records a failed e-mail, resends it, and revokes an unaccepted invitation with its account and access", async () => {
      const ws = (await createWorkspace(tenantA, {})).json().data;
      keycloak.failNextEmail = true;
      const failed = await app.inject({
        method: "POST",
        url: "/api/admin/users/invitations",
        headers: as(tenantA),
        payload: { email: `${randomUUID()}@example.com`, display_name: "C", workspace_ids: [ws.workspace_id] }
      });
      expect(failed.statusCode).toBe(502);
      const invitation = failed.json().data;
      expect(invitation.status).toBe("FAILED");
      expect(invitation.last_error).toMatch(/SMTP unavailable/);

      const resent = await app.inject({ method: "POST", url: `/api/admin/users/invitations/${invitation.invitation_id}/resend`, headers: as(tenantA), payload: {} });
      expect(resent.statusCode).toBe(200);
      expect(resent.json().data.status).toBe("SENT");

      const revoked = await app.inject({ method: "DELETE", url: `/api/admin/users/invitations/${invitation.invitation_id}`, headers: as(tenantA) });
      expect(revoked.json().data.status).toBe("REVOKED");
      expect(keycloak.deleted).toContain(invitation.keycloak_user_id);
      const remaining = await pg.inTenant(tenantA, (client) =>
        client.query("SELECT 1 FROM federis_user_workspaces WHERE tenant_id = $1 AND user_id = $2", [tenantA, invitation.keycloak_user_id])
      );
      expect(remaining.rows).toHaveLength(0);
    });

    it("records the invitation as failed and answers 503 when Keycloak administration is not configured", async () => {
      const unconfigured = await buildOrgAdminApp(pg.appPool, { identityProvider: null });
      try {
        const response = await unconfigured.inject({ method: "POST", url: "/api/admin/users/invitations", headers: as(tenantA), payload: { email: `${randomUUID()}@example.com`, display_name: "D" } });
        expect(response.statusCode).toBe(503);
        expect(response.json()).toMatchObject({ errorCode: "IDENTITY_PROVIDER_NOT_CONFIGURED", data: { status: "FAILED" } });
      } finally {
        await unconfigured.close();
      }
    });
  });

  describe("tenant isolation", () => {
    it("keeps every new table's rows invisible to, and unwritable from, another tenant", async () => {
      const owner = await pg.seedDepartment(tenantA, { tokenBudgetMonthly: 1_000 });
      const ws = (await createWorkspace(tenantA, { owner_dept_id: owner.deptId })).json().data;
      const domainId = await pg.seedDataDomain(tenantA);
      await app.inject({ method: "POST", url: `/api/admin/workspaces/${ws.workspace_id}/data-domains`, headers: as(tenantA), payload: { domain_id: domainId } });
      await new PostgresTokenBudgetGovernor(pg.appPool).reserve({ tenantId: tenantA, department: owner.code, estimatedTokens: 5, requestId: `iso-${randomUUID()}`, userId: `iso-${randomUUID()}`, workspaceId: ws.workspace_id });
      await app.inject({ method: "POST", url: "/api/admin/users/invitations", headers: as(tenantA), payload: { email: `${randomUUID()}@example.com`, display_name: "E" } });

      const tables = ["federis_workspace_data_domains", "federis_workspace_usage", "federis_quota_decisions", "federis_user_invitations"];
      for (const table of tables) {
        const own = await pg.inTenant(tenantA, (client) => client.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenantA]));
        expect(own.rows[0].n, table).toBeGreaterThan(0);
        const other = await pg.inTenant(tenantB, (client) => client.query(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`, [tenantA]));
        expect(other.rows[0].n, table).toBe(0);
        const none = await pg.inTenant("", (client) => client.query(`SELECT count(*)::int AS n FROM ${table}`));
        expect(none.rows[0].n, `${table} without a tenant`).toBe(0);
      }

      // Writing a tenant-A row from tenant B's context is refused by the policy.
      await expect(
        pg.inTenant(tenantB, (client) =>
          client.query(
            "INSERT INTO federis_quota_decisions (tenant_id, user_id, stage, outcome, reason) VALUES ($1, 'x', 'RATE', 'ALLOWED', 'forged')",
            [tenantA]
          )
        )
      ).rejects.toThrow(/row-level security/);
      // Decisions are append-only.
      await expect(
        pg.inTenant(tenantA, (client) => client.query("DELETE FROM federis_quota_decisions WHERE tenant_id = $1", [tenantA]))
      ).rejects.toThrow(/append-only/);
    });

    it("answers another tenant's routes with nothing of tenant A", async () => {
      const owner = await pg.seedDepartment(tenantA);
      const ws = (await createWorkspace(tenantA, { owner_dept_id: owner.deptId })).json().data;
      const invitation = (await app.inject({ method: "POST", url: "/api/admin/users/invitations", headers: as(tenantA), payload: { email: `${randomUUID()}@example.com`, display_name: "F" } })).json().data;

      const checks = [
        { method: "GET", url: `/api/admin/workspaces/${ws.workspace_id}` },
        { method: "GET", url: `/api/admin/workspaces/${ws.workspace_id}/data-domains` },
        { method: "PUT", url: `/api/admin/workspaces/${ws.workspace_id}/quota`, payload: { rate_limit_rpm: 1 } },
        { method: "GET", url: `/api/admin/departments/${owner.deptId}/workspaces` },
        { method: "GET", url: `/api/admin/users/invitations/${invitation.invitation_id}` },
        { method: "POST", url: `/api/admin/users/invitations/${invitation.invitation_id}/resend`, payload: {} },
        { method: "DELETE", url: `/api/admin/users/invitations/${invitation.invitation_id}` }
      ] as const;
      for (const check of checks) {
        const response = await app.inject({ ...check, headers: as(tenantB) } as never);
        expect(response.statusCode, `${check.method} ${check.url}`).toBe(404);
      }

      const hierarchy = (await app.inject({ method: "GET", url: "/api/admin/quotas/hierarchy", headers: as(tenantB) })).json();
      expect(JSON.stringify(hierarchy)).not.toContain(ws.workspace_id);
      const decisions = (await app.inject({ method: "GET", url: "/api/admin/quotas/decisions", headers: as(tenantB) })).json();
      expect(decisions.decisions.every((row: { dept_id: string | null }) => row.dept_id !== owner.deptId)).toBe(true);
      const invitations = (await app.inject({ method: "GET", url: "/api/admin/users/invitations", headers: as(tenantB) })).json();
      expect(invitations.data.map((row: { invitation_id: string }) => row.invitation_id)).not.toContain(invitation.invitation_id);
      // And tenant A still sees its own.
      expect((await app.inject({ method: "GET", url: `/api/admin/workspaces/${ws.workspace_id}`, headers: as(tenantA) })).statusCode).toBe(200);
    });
  });
});
