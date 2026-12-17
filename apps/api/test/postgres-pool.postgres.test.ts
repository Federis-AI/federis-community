import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PostgresModelBuildNotificationBus } from "../src/infrastructure/model-build-notification-bus.js";
import { createPostgresPool, PostgresPoolTimeoutError } from "../src/infrastructure/postgres-pool.js";
import { withTenantTransaction } from "../src/infrastructure/tenant-unit-of-work.js";

// The API's pool against a real PostgreSQL: an exhausted pool fails its
// callers in time, and a connection that still carries a tenant's context
// never reaches the next caller.

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;
const SET_TENANT = "SELECT set_config('app.current_tenant_id', 'tenant-a', true)";
const READ_TENANT =
  "SELECT pg_backend_pid() AS pid, COALESCE(current_setting('app.current_tenant_id', true), '') AS tenant";

describe.runIf(Boolean(databaseUrl))("PostgreSQL pool", () => {
  let pool: Pool;
  const open = (max = 1): Pool =>
    (pool = createPostgresPool({ connectionString: databaseUrl, max, connectionTimeoutMillis: 200 }));
  afterEach(() => pool.end());

  it("rejects connect() and query() within the timeout when every connection is in use, then recovers", async () => {
    open();
    const held = await pool.connect();
    const startedAt = performance.now();
    await expect(pool.connect()).rejects.toBeInstanceOf(PostgresPoolTimeoutError);
    await expect(pool.query("SELECT 1")).rejects.toMatchObject({ statusCode: 503 });
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    held.release();
    expect((await pool.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
  });

  it.each([
    ["open", async () => undefined],
    ["failed", async (client: { query(sql: string): Promise<unknown> }) => {
      await client.query("SELECT 1/0").catch(() => undefined);
    }]
  ])("closes a connection released with its tenant transaction still %s", async (_state, act) => {
    open();
    const client = await pool.connect();
    await client.query("BEGIN");
    await client.query(SET_TENANT);
    const { pid } = (await client.query(READ_TENANT)).rows[0];
    await act(client);
    client.release();

    const next = (await pool.query(READ_TENANT)).rows[0];
    expect(next.tenant).toBe("");
    expect(next.pid).not.toBe(pid);
  });

  it("reuses the connection, without context, after a completed tenant transaction", async () => {
    open();
    const first = await withTenantTransaction(pool, "tenant-a", async (client) => (await client.query(READ_TENANT)).rows[0]);
    expect(first.tenant).toBe("tenant-a");
    expect((await pool.query(READ_TENANT)).rows[0]).toEqual({ pid: first.pid, tenant: "" });
    await expect(pool.query("SELECT broken")).rejects.toMatchObject({ code: "42703" });
  });

  it("gives the notification listener's place in the pool back when its connection drops", async () => {
    open(2);
    const bus = new PostgresModelBuildNotificationBus(pool, { warn: vi.fn() } as never);
    const listener = "SELECT pid FROM pg_stat_activity WHERE query = 'LISTEN federis_model_build_notifications' AND pid <> pg_backend_pid()";
    await vi.waitFor(async () => expect((await pool.query(listener)).rows).toHaveLength(1));
    await pool.query(`SELECT pg_terminate_backend(pid) FROM (${listener}) l`);
    await vi.waitFor(() => expect(pool.totalCount).toBe(1));
    await bus.close();
  });
});
