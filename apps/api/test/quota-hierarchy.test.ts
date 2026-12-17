import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { KeycloakAdminClient } from "../src/infrastructure/keycloak-admin.js";
import { QuotaEngine, quotaWorkspaceFor } from "../src/infrastructure/quota-engine.js";

// The department → workspace → user hierarchy in the quota engine (in-memory
// counters, mocked policy store), and the Keycloak calls an invitation makes.
// The PostgreSQL behaviour is covered in org-hierarchy.postgres.test.ts.

type Limits = { rpm?: number | null; tpm?: number | null; concurrent?: number | null };

const makePool = (input: {
  dept?: Limits | null;
  workspace?: (Limits & { owner?: string | null; status?: string }) | null;
  user?: Limits | null;
  failAudit?: boolean;
}) => {
  const decisions: unknown[][] = [];
  const departmentLookups: unknown[][] = [];
  const client = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      if (sql.includes("FROM federis_workspaces")) {
        const ws = input.workspace;
        return {
          rows: ws
            ? [{ workspace_id: values[1], owner_dept_id: ws.owner ?? null, status: ws.status ?? "ACTIVE", rate_limit_rpm: ws.rpm ?? null, rate_limit_tokens_per_min: ws.tpm ?? null, max_concurrent_requests: ws.concurrent ?? null }]
            : []
        };
      }
      if (sql.includes("FROM federis_departments")) {
        departmentLookups.push(values);
        const dept = input.dept;
        return {
          rows: dept
            ? [{ dept_id: "dept-1", dept_code: "owner-code", rate_limit_rpm: dept.rpm ?? null, rate_limit_tokens_per_min: dept.tpm ?? null, max_concurrent_requests: dept.concurrent ?? null, token_budget_monthly: "0" }]
            : []
        };
      }
      if (sql.includes("FROM federis_user_quotas")) {
        const user = input.user;
        return {
          rows: user
            ? [{ rate_limit_rpm: user.rpm ?? null, rate_limit_tokens_per_min: user.tpm ?? null, max_concurrent_requests: user.concurrent ?? null, token_budget_monthly: null, requests_enabled: true }]
            : []
        };
      }
      if (sql.includes("INSERT INTO federis_quota_decisions")) {
        if (input.failAudit) throw new Error("audit store down");
        decisions.push(values);
      }
      return { rows: [] };
    }),
    release: vi.fn()
  };
  return { pool: { connect: vi.fn().mockResolvedValue(client) } as unknown as Pool, decisions, departmentLookups };
};

const request = (userId: string, workspaceId: string | null = "ws-1") => ({ tenantId: "tenant-a", userId, department: "users-own-dept", workspaceId });

describe("quota hierarchy", () => {
  it("adds every user's requests to the workspace's counter", async () => {
    const { pool } = makePool({ dept: { rpm: 100 }, workspace: { rpm: 2 } });
    const engine = new QuotaEngine(pool);
    expect((await engine.acquire(request("alice"))).allowed).toBe(true);
    expect((await engine.acquire(request("bob"))).allowed).toBe(true);
    const third = await engine.acquire(request("carol"));
    expect(third).toMatchObject({ allowed: false, limitType: "RPM", decidingScope: "WORKSPACE" });
    expect(third.reason).toContain("workspace limit");
  });

  it("decides on the tightest exhausted limit, whichever scope holds it", async () => {
    const { pool } = makePool({ dept: { rpm: 1 }, workspace: { rpm: 1 }, user: { rpm: 1 } });
    const engine = new QuotaEngine(pool);
    await engine.acquire(request("alice"));
    // All three are exhausted at the same limit: the department decides.
    expect((await engine.acquire(request("alice"))).decidingScope).toBe("DEPARTMENT");

    const user = makePool({ dept: { rpm: 50 }, workspace: { rpm: 20 }, user: { rpm: 1 } });
    const narrowed = new QuotaEngine(user.pool);
    await narrowed.acquire(request("alice"));
    const denied = await narrowed.acquire(request("alice"));
    expect(denied).toMatchObject({ allowed: false, decidingScope: "USER" });
    expect(denied.headers["X-RateLimit-Limit-RPM"]).toBe("1");
  });

  it("never lets a user override widen the department limit", async () => {
    const { pool } = makePool({ dept: { rpm: 1 }, user: { rpm: 100 } });
    const engine = new QuotaEngine(pool);
    await engine.acquire(request("alice", null));
    expect(await engine.acquire(request("alice", null))).toMatchObject({ allowed: false, decidingScope: "DEPARTMENT" });
  });

  it("charges the workspace's owning department instead of the user's own", async () => {
    const { pool, departmentLookups } = makePool({ dept: { concurrent: 1 }, workspace: { owner: "dept-owner" } });
    const engine = new QuotaEngine(pool);
    const first = await engine.acquire(request("alice"));
    expect(departmentLookups[0]).toEqual(["tenant-a", "dept-owner"]);
    // A user from any department, in the same owned workspace, shares the owner's slot.
    expect(await engine.acquire({ ...request("bob"), department: "elsewhere" })).toMatchObject({ allowed: false, limitType: "CONCURRENT", decidingScope: "DEPARTMENT" });
    await first.release();
    expect((await engine.acquire({ ...request("bob"), department: "elsewhere" })).allowed).toBe(true);
  });

  it("denies a request in a suspended workspace, and audits it", async () => {
    const { pool, decisions } = makePool({ dept: {}, workspace: { status: "SUSPENDED" } });
    const result = await new QuotaEngine(pool).acquire(request("alice"));
    expect(result).toMatchObject({ allowed: false, limitType: "SCOPE_DISABLED", decidingScope: "WORKSPACE" });
    expect(decisions[0]).toEqual(expect.arrayContaining(["tenant-a", "alice", "DENIED", "WORKSPACE", "SCOPE_DISABLED"]));
  });

  it("writes one decision per request, naming every scope that applied", async () => {
    const { pool, decisions } = makePool({ dept: { rpm: 10 }, workspace: { rpm: 5 } });
    await new QuotaEngine(pool).acquire({ ...request("alice"), requestId: "req-1" });
    expect(decisions).toHaveLength(1);
    const [tenantId, requestId, userId, deptId, workspaceId, outcome, , , , details] = decisions[0]!;
    expect([tenantId, requestId, userId, deptId, workspaceId, outcome]).toEqual(["tenant-a", "req-1", "alice", "dept-1", "ws-1", "ALLOWED"]);
    expect(JSON.parse(String(details)).scopes.map((scope: { scope: string }) => scope.scope)).toEqual(["DEPARTMENT", "WORKSPACE", "USER"]);
  });

  it("denies (store unavailable) when the decision cannot be audited", async () => {
    const { pool } = makePool({ dept: { rpm: 10 }, failAudit: true });
    await expect(new QuotaEngine(pool).acquire(request("alice"))).rejects.toThrow(/^DURABLE_QUOTA_STORE_UNAVAILABLE:/);
  });

  it("releases each reservation once", async () => {
    const { pool } = makePool({ dept: { concurrent: 1 } });
    const engine = new QuotaEngine(pool);
    const first = await engine.acquire(request("alice", null));
    await first.release();
    await first.release();
    const second = await engine.acquire(request("bob", null));
    expect(second.allowed).toBe(true);
    expect((await engine.acquire(request("carol", null))).allowed).toBe(false);
  });
});

describe("the workspace a request is charged to", () => {
  it("is the one named when the user is a member, otherwise their first", () => {
    expect(quotaWorkspaceFor({ requested: "ws-2", memberships: ["ws-1", "ws-2"] })).toBe("ws-2");
    expect(quotaWorkspaceFor({ requested: "someone-elses", memberships: ["ws-1"] })).toBe("ws-1");
    expect(quotaWorkspaceFor({ requested: 42, memberships: ["ws-1"] })).toBe("ws-1");
    expect(quotaWorkspaceFor({ requested: "ws-9", memberships: [] })).toBeNull();
    expect(quotaWorkspaceFor({})).toBeNull();
  });
});

describe("Keycloak invitation calls", () => {
  afterEach(() => vi.unstubAllGlobals());

  const client = () =>
    new KeycloakAdminClient({
      FEDERIS_KEYCLOAK_JWKS_URL: "http://kc.test/realms/federis/protocol/openid-connect/certs",
      FEDERIS_KEYCLOAK_REALM: "federis",
      FEDERIS_KEYCLOAK_ADMIN_USERNAME: "admin",
      FEDERIS_KEYCLOAK_ADMIN_PASSWORD: "secret"
    } as never);

  const stubFetch = (respond: (url: string, init: RequestInit) => Response) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, init });
        if (url.endsWith("/protocol/openid-connect/token")) {
          return new Response(JSON.stringify({ access_token: "t", expires_in: 300 }), { status: 200 });
        }
        return respond(url, init);
      })
    );
    return calls;
  };

  it("creates the invited user with no password and the invitation's required actions", async () => {
    const calls = stubFetch(() => new Response(null, { status: 201, headers: { Location: "http://kc.test/admin/realms/federis/users/kc-123" } }));
    await expect(client().inviteUser({ username: "a@example.com", email: "a@example.com", firstName: "A", requiredActions: ["VERIFY_EMAIL", "UPDATE_PASSWORD"] })).resolves.toEqual({ keycloakUserId: "kc-123" });
    const body = JSON.parse(String(calls[1]!.init.body));
    expect(body).toMatchObject({ email: "a@example.com", emailVerified: false, requiredActions: ["VERIFY_EMAIL", "UPDATE_PASSWORD"] });
    expect(body).not.toHaveProperty("credentials");
  });

  it("asks Keycloak to e-mail the actions with the link's lifespan", async () => {
    const calls = stubFetch(() => new Response(null, { status: 204 }));
    await client().sendExecuteActionsEmail("kc-123", ["VERIFY_EMAIL", "UPDATE_PASSWORD"], 86_400);
    expect(calls[1]!.url).toBe("http://kc.test/admin/realms/federis/users/kc-123/execute-actions-email?lifespan=86400");
    expect(calls[1]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual(["VERIFY_EMAIL", "UPDATE_PASSWORD"]);
  });

  it("reports a missing user as null and finds a user by exact e-mail", async () => {
    stubFetch((url) =>
      url.includes("/users/gone")
        ? new Response(null, { status: 404 })
        : new Response(JSON.stringify([{ id: "1", email: "Other@example.com" }, { id: "2", email: "a@example.com" }]), { status: 200 })
    );
    await expect(client().getUser("gone")).resolves.toBeNull();
    await expect(client().findUserByEmail("A@example.com")).resolves.toMatchObject({ id: "2" });
  });

  it("surfaces Keycloak's refusal", async () => {
    stubFetch(() => new Response("conflict", { status: 409 }));
    await expect(client().inviteUser({ username: "a", email: "a@example.com", requiredActions: [] })).rejects.toThrow(/409/);
  });
});
