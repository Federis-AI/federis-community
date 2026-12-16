import { Pool } from "pg";
import { describe, expect, it } from "vitest";

import { InProcessRunLease, PostgresRunLease } from "../src/infrastructure/run-lease.js";

// A long background run (a model validation) holds a lease: a second start
// is refused while the runner lives, and allowed once it is gone — a process
// that dies loses the lease with its connection, so a record left saying
// RUNNING does not block the next validation forever.

describe("run lease (one process)", () => {
  it("refuses a second holder until released", async () => {
    const lease = new InProcessRunLease();
    const first = await lease.tryAcquire("model-1");
    expect(first).toBeDefined();
    expect(await lease.tryAcquire("model-1")).toBeUndefined();
    expect(await lease.tryAcquire("model-2")).toBeDefined();
    await first!.release();
    expect(await lease.tryAcquire("model-1")).toBeDefined();
  });
});

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;

describe.runIf(Boolean(databaseUrl))("run lease (PostgreSQL, across instances)", () => {
  it("is held across instances and freed when the holding process's connection ends", async () => {
    const instanceA = new Pool({ connectionString: databaseUrl, max: 2 });
    instanceA.on("error", () => undefined); // its session is terminated on purpose
    const instanceB = new Pool({ connectionString: databaseUrl, max: 2 });
    try {
      const key = `test-run-lease-${Date.now()}`;
      const held = await new PostgresRunLease(instanceA).tryAcquire(key);
      expect(held).toBeDefined();
      expect(await new PostgresRunLease(instanceB).tryAcquire(key)).toBeUndefined();
      // Instance A "dies": its session ends, and the lock goes with it.
      await instanceB.query(
        `SELECT pg_terminate_backend(l.pid)
           FROM pg_locks l, (SELECT hashtextextended($1, 0) AS h) k
          WHERE l.locktype = 'advisory'
            AND l.classid = ((k.h >> 32) & 4294967295)::bigint::oid
            AND l.objid = (k.h & 4294967295)::bigint::oid`,
        [key]
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      const taken = await new PostgresRunLease(instanceB).tryAcquire(key);
      expect(taken).toBeDefined();
      await taken!.release();
      // The dead holder's release is harmless (its connection is discarded).
      await expect(held!.release()).resolves.toBeUndefined();
    } finally {
      await instanceB.end();
      void instanceA.end().catch(() => undefined);
    }
  });
});
