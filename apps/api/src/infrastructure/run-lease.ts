import type { Pool } from "pg";

// Who is running a long background job (a model validation that takes an
// hour), across API instances and restarts. The runner holds the lease for
// the whole run; a process that dies loses it with its connection, so a
// record left saying "running" can be told apart from a run still going.
// With PostgreSQL: a session advisory lock on a connection held for the run.
// Without it (local file mode, one process): an in-process set.

export type Lease = { release(): Promise<void> };

export interface RunLease {
  /** The lease on `key`, or undefined when a live runner holds it. */
  tryAcquire(key: string): Promise<Lease | undefined>;
}

export class PostgresRunLease implements RunLease {
  constructor(private readonly pool: Pool) {}

  async tryAcquire(key: string): Promise<Lease | undefined> {
    const client = await this.pool.connect();
    // Held for a whole run: a dropped connection (a database restart) must
    // not crash the process. The lock is gone with it, as for a dead runner.
    const onError = () => undefined;
    client.on("error", onError);
    try {
      const { rows } = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired",
        [key]
      );
      if (!rows[0]?.acquired) {
        client.off("error", onError);
        client.release();
        return undefined;
      }
    } catch (error) {
      client.off("error", onError);
      client.release(true);
      throw error;
    }
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        try {
          await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
          client.off("error", onError);
          client.release();
        } catch {
          // The connection is gone (and the lock with it): discard it.
          client.off("error", onError);
          client.release(true);
        }
      }
    };
  }
}

export class InProcessRunLease implements RunLease {
  private readonly held = new Set<string>();

  async tryAcquire(key: string): Promise<Lease | undefined> {
    if (this.held.has(key)) return undefined;
    this.held.add(key);
    return {
      release: async () => {
        this.held.delete(key);
      }
    };
  }
}
