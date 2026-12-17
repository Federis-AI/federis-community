import { randomUUID } from "node:crypto";

import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";

import { PostgresAdminRegistry } from "../src/infrastructure/admin-registry.js";
import { scanApiKeys } from "../src/infrastructure/api-key-store.js";
import { myApiKeyRoutes } from "../src/routes/my-api-keys.js";
import { createOrgPg, describeIfOrgPg, type OrgPg } from "./helpers/org-pg.js";

// Issue 7 against PostgreSQL, as the restricted federis_app role: keys are
// stored hashed in their own table, personal keys are visible only to their
// owner, and the scheduled scan raises alerts once.

describeIfOrgPg("API key governance (PostgreSQL)", () => {
  let pg: OrgPg;
  let app: FastifyInstance;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    pg = createOrgPg();
    tenantA = await pg.newTenant("keys-a");
    tenantB = await pg.newTenant("keys-b");
    app = Fastify();
    app.decorate("pg", { pool: pg.appPool } as never);
    app.decorate("config", { FEDERIS_TENANCY_MODE: "multi-tenant" } as never);
    app.decorate("platform", {
      metricsRegistry: { incrementCounter: () => undefined },
      userDirectory: {
        getUserById: (id: string) => ({ id, workspaceIds: ["ws-alice"] })
      }
    } as never);
    app.addHook("onRequest", async (request) => {
      const userId = String(request.headers["x-test-user"]);
      request.authPrincipal = {
        userId,
        subject: userId,
        roles: ["EMPLOYEE"],
        tenantId: String(request.headers["x-test-tenant"])
      } as never;
    });
    await app.register(myApiKeyRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await pg?.close();
  });

  const as = (userId: string, tenantId: string) => ({ "x-test-user": userId, "x-test-tenant": tenantId });

  it("shows personal keys only to their owner", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/my-api-keys",
      headers: as("alice", tenantA),
      payload: { label: "laptop", allowed_workspace_ids: ["ws-alice"] }
    });
    expect(created.statusCode).toBe(201);
    const { credential, data } = created.json() as { credential: { rawKey: string }; data: { id: string } };
    expect(credential.rawKey).toMatch(/^federis_personal_/);

    // Stored hashed: the raw key is nowhere in the row.
    const row = await pg.adminPool.query<{ key_hash: string; kind: string; owner_user_id: string }>(
      `select key_hash, kind, owner_user_id from federis_platform_api_keys where key_id = $1`,
      [data.id]
    );
    expect(row.rows[0]).toMatchObject({ kind: "PERSONAL", owner_user_id: "alice" });
    expect(row.rows[0]!.key_hash).not.toContain(credential.rawKey);

    const mine = await app.inject({ method: "GET", url: "/api/my-api-keys", headers: as("alice", tenantA) });
    expect((mine.json() as { data: Array<{ id: string }> }).data.map((key) => key.id)).toContain(data.id);

    // Another user of the same tenant, and the same user id in another tenant, see nothing.
    for (const headers of [as("bob", tenantA), as("alice", tenantB)]) {
      const theirs = await app.inject({ method: "GET", url: "/api/my-api-keys", headers });
      expect((theirs.json() as { data: unknown[] }).data).toEqual([]);
      const revoke = await app.inject({ method: "DELETE", url: `/api/my-api-keys/${data.id}`, headers });
      expect(revoke.statusCode).toBe(404);
    }

    // A tenant context cannot read another tenant's keys at all (row-level security).
    const leaked = await pg.inTenant(tenantB, (client) =>
      client.query(`select 1 from federis_platform_api_keys where key_id = $1`, [data.id])
    );
    expect(leaked.rowCount).toBe(0);

    // Bounded by the owner's access: a workspace they are not in is refused.
    const outside = await app.inject({
      method: "POST",
      url: "/api/my-api-keys",
      headers: as("alice", tenantA),
      payload: { label: "too wide", allowed_workspace_ids: ["ws-someone-else"] }
    });
    expect(outside.statusCode).toBe(403);

    const revoked = await app.inject({ method: "DELETE", url: `/api/my-api-keys/${data.id}`, headers: as("alice", tenantA) });
    expect(revoked.statusCode).toBe(200);
    expect((revoked.json() as { data: { status: string } }).data.status).toBe("REVOKED");
  });

  it("alerts once on keys near expiry or unused", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/my-api-keys",
      headers: as("carol", tenantA),
      payload: { label: "expiring", expires_at: new Date(Date.now() + 2 * 86_400_000).toISOString() }
    });
    const keyId = (created.json() as { data: { id: string } }).data.id;
    const stale = `usr-key-${randomUUID()}`;
    await pg.adminPool.query(
      `insert into federis_platform_api_keys
         (key_id, tenant_id, kind, owner_user_id, key_prefix, key_hash, salt, created_at)
       values ($1, $2, 'PERSONAL', 'carol', 'federis_personal_x', 'hash', 'salt', $3)`,
      [stale, tenantA, new Date(Date.now() - 200 * 86_400_000).toISOString()]
    );

    const first = await scanApiKeys(pg.appPool, { expiringWithinDays: 14, unusedForDays: 90 });
    expect(first).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ keyId, alertType: "EXPIRING" }),
        expect.objectContaining({ keyId: stale, alertType: "UNUSED" })
      ])
    );
    const again = await scanApiKeys(pg.appPool, { expiringWithinDays: 14, unusedForDays: 90 });
    expect(again.filter((alert) => alert.keyId === keyId || alert.keyId === stale)).toEqual([]);

    const alerts = await app.inject({ method: "GET", url: "/api/my-api-keys/alerts", headers: as("carol", tenantA) });
    const types = (alerts.json() as { data: Array<{ alertType: string }> }).data.map((alert) => alert.alertType);
    expect(types.sort()).toEqual(["EXPIRING", "UNUSED"]);
    const others = await app.inject({ method: "GET", url: "/api/my-api-keys/alerts", headers: as("alice", tenantA) });
    expect((others.json() as { data: unknown[] }).data).toEqual([]);
  });

  it("keeps platform keys out of the registry document, hashed in their own table", async () => {
    const registry = new PostgresAdminRegistry(
      { connectionString: process.env.FEDERIS_POSTGRES_TEST_URL!, sslMode: "disable", poolSize: 2, organizationTenantId: tenantA },
      { modelApiKeyEncryptionKey: "test-model-api-key-encryption-key" } as never
    );
    try {
      const issued = await registry.createPlatformApiKey(
        {
          actorId: "policy_admin",
          reason: "Issue a governed key.",
          label: "governed",
          applicationId: "app-governed",
          owner: "Mission Apps",
          scopes: ["query:run"],
          allowedModels: ["federis-secure-mini"]
        },
        "PLATFORM_ADMIN",
        tenantA
      );
      const credential = "issuedCredential" in issued ? issued.issuedCredential! : undefined;
      expect(credential).toBeDefined();

      const principal = await registry.authenticateApiKey(credential!.rawKey, "query:run");
      expect(principal).toMatchObject({ keyId: credential!.keyId, tenantId: tenantA, allowedModels: ["federis-secure-mini"] });

      // The document holds neither the key nor its hash (its audit events still name it).
      const documents = await pg.adminPool.query<{ api_keys: unknown; credentials: string | null }>(
        `select (select payload -> 'apiKeys' from federis_control_plane_records where record_key = 'operations') as api_keys,
                (select payload -> 'credentials' from federis_control_plane_records where record_key = 'api_key_credentials')::text as credentials`
      );
      expect(documents.rows[0]!.api_keys).toEqual([]);
      expect(documents.rows[0]!.credentials ?? "").not.toContain(credential!.keyId);
      const stored = await pg.adminPool.query<{ key_hash: string }>(
        `select key_hash from federis_platform_api_keys where key_id = $1`,
        [credential!.keyId]
      );
      expect(stored.rows[0]!.key_hash).toMatch(/^[A-Za-z0-9_-]{80,}$/);
      expect(stored.rows[0]!.key_hash).not.toContain(credential!.rawKey);

      await registry.mutatePlatformApiKey(
        credential!.keyId,
        { actorId: "policy_admin", reason: "Revoke the governed key.", action: "revoke" },
        "PLATFORM_ADMIN"
      );
      await expect(registry.authenticateApiKey(credential!.rawKey, "query:run")).rejects.toThrow(/Invalid|not active/);
    } finally {
      // The registry has no close(): end its pool so the suite exits cleanly.
      await (registry as unknown as { pool: { end(): Promise<void> } }).pool.end();
    }
  });
});
