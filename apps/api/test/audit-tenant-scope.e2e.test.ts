import type { AuditEvent } from "@federis/contracts";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import type { AuthPrincipal } from "../src/domain/ports.js";
import { InMemoryAuditVault } from "../src/infrastructure/audit-vault.js";
import { auditRoutes } from "../src/routes/audit.js";

const DEMO_USER = "admin-fc28dc13";
const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("the quickstart's audit call", () => {
  it("lists the events of the request just made, named by its demo user and request id", async () => {
    const app = createApp({
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_DEMO_DATASET: "banking",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });
    apps.push(app);

    const completion = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      payload: {
        model: "federis-secure-mini",
        user: DEMO_USER,
        messages: [{ role: "user", content: "Summarize UPI fraud controls without exposing customer account numbers." }]
      }
    });
    expect(completion.statusCode).toBe(200);
    const requestId = String(completion.headers["x-federis-request-id"]);

    const audit = await app.inject({
      method: "GET",
      url: `/api/audit?requestId=${requestId}`,
      headers: { "x-federis-user-id": DEMO_USER }
    });
    expect(audit.statusCode).toBe(200);
    const { events, verification } = audit.json() as { events: AuditEvent[]; verification: { verified: boolean } };
    expect(verification.verified).toBe(true);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(["request_received", "policy_evaluated", "response_delivered"]));
    expect(events.every((event) => event.requestId === requestId)).toBe(true);
  }, 30_000);
});

const USERS: Record<string, string> = { "user-a": "tenant-a", "user-b": "tenant-b" };

// The audit routes alone over a ledger holding one event per tenant.
const buildAuditApp = async (config: Record<string, unknown>, principal?: AuthPrincipal): Promise<FastifyInstance> => {
  const vault = new InMemoryAuditVault();
  for (const tenantId of ["tenant-a", "tenant-b", "default-system-tenant"]) {
    vault.append({
      id: `event-${tenantId}`,
      requestId: `request-${tenantId}`,
      traceId: `trace-${tenantId}`,
      sequence: 1,
      type: "request_received",
      actorUserId: "someone",
      occurredAt: "2026-07-02T09:00:00.000Z",
      summary: "A request",
      detail: {},
      tenantId
    });
  }
  const app = Fastify();
  app.decorate("config", { FEDERIS_TENANCY_MODE: "single-organization", ...config } as never);
  app.decorate("platform", {
    auditVault: vault,
    userDirectory: { getUserById: (id: string) => (USERS[id] ? { id, tenantId: USERS[id] } : undefined), listUsers: () => [] },
    metricsRegistry: { incrementCounter: () => undefined },
    authVerifier: {
      verifyAuthorizationHeader: async () => {
        if (!principal) throw new Error("no token");
        return principal;
      }
    }
  } as never);
  await app.register(auditRoutes);
  apps.push(app);
  return app;
};

const visibleTenants = async (app: FastifyInstance, headers: Record<string, string>, query = ""): Promise<unknown[]> => {
  const list = await app.inject({ method: "GET", url: `/api/audit${query}`, headers });
  const exported = await app.inject({ method: "GET", url: `/api/audit/export?format=json${query.replace("?", "&")}`, headers });
  expect([list.statusCode, exported.statusCode]).toEqual([200, 200]);
  const tenantsOf = (events: AuditEvent[]) => events.map((event) => event.tenantId);
  const listed = tenantsOf((list.json() as { events: AuditEvent[] }).events);
  expect(tenantsOf((JSON.parse((exported.json() as { payload: string }).payload) as { events: AuditEvent[] }).events)).toEqual(listed);
  return listed;
};

const localDemo = { FEDERIS_DEPLOYMENT_PROFILE: "local-demo", FEDERIS_AUTH_MODE: "disabled", FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true };

describe("audit tenant isolation", () => {
  const signedInProfiles = ["local-demo", "on-prem", "private-cloud", "air-gapped"].flatMap((profile) =>
    (["AUDITOR", "PLATFORM_ADMIN"] as const).map((role) => [profile, role] as const)
  );

  it.each(signedInProfiles)("%s: a signed-in tenant-a %s sees none of tenant-b's events, whatever it asks for", async (profile, role) => {
    const app = await buildAuditApp(
      {
        FEDERIS_DEPLOYMENT_PROFILE: profile,
        FEDERIS_AUTH_MODE: "keycloak",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: false,
        FEDERIS_ORGANIZATION_TENANT_ID: "tenant-a"
      },
      { subject: "user-a", userId: "user-a", roles: [role], tenantId: "tenant-a" }
    );
    const headers = { authorization: "Bearer token", "x-federis-user-id": "user-b" };
    expect(await visibleTenants(app, headers)).toEqual(["tenant-a"]);
    expect(await visibleTenants(app, headers, "?requestId=request-tenant-b")).toEqual([]);
    expect(await visibleTenants(app, headers, "?tenantId=tenant-b")).toEqual(["tenant-a"]);
    const proof = await app.inject({ method: "GET", url: "/api/audit/proof-of-execution?eventId=event-tenant-b", headers });
    expect(proof.statusCode).toBe(404);
  });

  it("local demo without sign-in: the named demo user sees only its own tenant's events", async () => {
    const app = await buildAuditApp(localDemo);
    const headers = { "x-federis-user-id": "user-a" };
    expect(await visibleTenants(app, headers)).toEqual(["tenant-a"]);
    expect(await visibleTenants(app, headers, "?requestId=request-tenant-b")).toEqual([]);
    const proof = async (tenantId: string) =>
      (await app.inject({ method: "GET", url: `/api/audit/proof-of-execution?eventId=event-${tenantId}`, headers })).statusCode;
    expect(await proof("tenant-a")).toBe(200);
    expect(await proof("tenant-b")).toBe(404);
  });

  it("local demo without sign-in: naming nobody, or an unknown user, stays in the demo's own tenant", async () => {
    const app = await buildAuditApp(localDemo);
    expect(await visibleTenants(app, {})).toEqual(["default-system-tenant"]);
    expect(await visibleTenants(app, { "x-federis-user-id": "nobody" })).toEqual(["default-system-tenant"]);
  });

  it("local demo with an organisation tenant: the header can't reach another tenant", async () => {
    const app = await buildAuditApp({ ...localDemo, FEDERIS_ORGANIZATION_TENANT_ID: "tenant-a" });
    expect(await visibleTenants(app, { "x-federis-user-id": "user-b" })).toEqual(["tenant-a"]);
  });

  it("refuses a caller without a valid token when sign-in is on", async () => {
    const app = await buildAuditApp({ FEDERIS_DEPLOYMENT_PROFILE: "on-prem", FEDERIS_AUTH_MODE: "keycloak", FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: false, FEDERIS_ORGANIZATION_TENANT_ID: "tenant-a" });
    expect((await app.inject({ method: "GET", url: "/api/audit", headers: { "x-federis-user-id": "user-a" } })).statusCode).toBe(401);
  });
});
