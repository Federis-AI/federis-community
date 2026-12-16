import pg from "pg";
import { MongoClient } from "mongodb";
import type { StructuredQuerySpec } from "@federis/contracts";
import type { QueryExecutor } from "./types.js";

const { Pool } = pg;

// Bounded connection-pool cache shared across every registered database of
// one dialect — this is what keeps "potentially thousands of connected
// databases" (spec section 18) from opening thousands of idle pools. Each
// executor instance is a singleton (constructed once in platform.ts), so
// this cache lives for the process lifetime; MAX_CACHED_POOLS enforces an
// LRU eviction bound rather than letting it grow unboundedly.
const MAX_CACHED_POOLS = 50;

class LruPoolCache<T> {
  private readonly entries = new Map<string, { value: T; connectionString: string; lastUsed: number }>();

  constructor(private readonly close: (value: T) => Promise<void> | void) {}

  get(key: string): { value: T; connectionString: string } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    entry.lastUsed = Date.now();
    return entry;
  }

  async set(key: string, value: T, connectionString: string): Promise<void> {
    const existing = this.entries.get(key);
    if (existing) {
      await this.close(existing.value);
    }
    this.entries.set(key, { value, connectionString, lastUsed: Date.now() });
    if (this.entries.size > MAX_CACHED_POOLS) {
      const lru = [...this.entries.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      if (lru) {
        await this.close(lru[1].value);
        this.entries.delete(lru[0]);
      }
    }
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled([...this.entries.values()].map((entry) => this.close(entry.value)));
    this.entries.clear();
  }
}

export class PostgresQueryExecutor implements QueryExecutor {
  readonly databaseType = "postgres" as const;
  private readonly pools = new LruPoolCache<pg.Pool>((pool) => pool.end());

  private async getPool(databaseId: string, connectionString: string): Promise<pg.Pool> {
    const cached = this.pools.get(databaseId);
    if (cached && cached.connectionString === connectionString) return cached.value;

    const pool = new Pool({
      connectionString,
      max: 3,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 60_000
    });
    // A pooled connection the database ends while idle (restart, failover,
    // a DBA killing sessions) is dropped from the pool; without a listener
    // its "error" event would crash the API process.
    pool.on("error", () => undefined);
    await this.pools.set(databaseId, pool, connectionString);
    return pool;
  }

  async execute(input: {
    databaseId: string;
    connectionString: string;
    query: StructuredQuerySpec;
    timeoutMs: number;
    maxRows: number;
  }): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number; truncated: boolean }> {
    if (input.query.dialect !== "postgres") {
      throw new Error(`PostgresQueryExecutor cannot execute a "${input.query.dialect}" query.`);
    }
    const pool = await this.getPool(input.databaseId, input.connectionString);
    const client = await pool.connect();
    try {
      // statement_timeout is an integer GUC, not a bind-parameterizable
      // value — safe to inline here because timeoutMs is a number this
      // service itself computed (config-derived), never user/LLM input.
      await client.query(`SET statement_timeout = ${Math.max(1, Math.floor(input.timeoutMs))}`);
      // Second, independent read-only enforcement layer — query-validation.ts
      // is the primary gate (parses the AST, rejects anything but a single
      // SELECT), but that's application-level logic that could in principle
      // have a bug or future regression. This makes Postgres itself refuse
      // any write regardless: with default_transaction_read_only on, an
      // INSERT/UPDATE/DELETE/DDL statement that somehow reached this point
      // fails with "cannot execute ... in a read-only transaction" rather
      // than running. Set per-checkout (not at pool-creation time) because
      // it's session state and pooled connections are reused across callers.
      await client.query("SET default_transaction_read_only = on");
      const result = await client.query(input.query.sql, input.query.parameters);
      const rows = (result.rows as Array<Record<string, unknown>>).slice(0, input.maxRows);
      return { rows, rowCount: rows.length, truncated: result.rows.length > input.maxRows };
    } finally {
      client.release();
    }
  }

  async healthCheck(connectionString: string, timeoutMs: number): Promise<{ healthy: boolean; latencyMs: number; message?: string }> {
    const start = Date.now();
    const probe = new Pool({ connectionString, max: 1, connectionTimeoutMillis: timeoutMs });
    probe.on("error", () => undefined);
    try {
      await probe.query("SELECT 1");
      return { healthy: true, latencyMs: Date.now() - start };
    } catch (error) {
      return { healthy: false, latencyMs: Date.now() - start, message: error instanceof Error ? error.message : "connection failed" };
    } finally {
      await probe.end();
    }
  }

  async closeAll(): Promise<void> {
    await this.pools.closeAll();
  }
}

export class MongoQueryExecutor implements QueryExecutor {
  readonly databaseType = "mongodb" as const;
  private readonly clients = new LruPoolCache<MongoClient>((client) => client.close());

  private async getClient(databaseId: string, connectionString: string): Promise<MongoClient> {
    const cached = this.clients.get(databaseId);
    if (cached && cached.connectionString === connectionString) return cached.value;

    const client = new MongoClient(connectionString, {
      maxPoolSize: 3,
      connectTimeoutMS: 10_000,
      serverSelectionTimeoutMS: 10_000
    });
    await client.connect();
    await this.clients.set(databaseId, client, connectionString);
    return client;
  }

  async execute(input: {
    databaseId: string;
    connectionString: string;
    query: StructuredQuerySpec;
    timeoutMs: number;
    maxRows: number;
  }): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number; truncated: boolean }> {
    if (input.query.dialect !== "mongodb") {
      throw new Error(`MongoQueryExecutor cannot execute a "${input.query.dialect}" query.`);
    }
    const spec = input.query;
    const client = await this.getClient(input.databaseId, input.connectionString);
    const collection = client.db().collection(spec.collection);

    if (spec.operation === "count") {
      const count = await collection.countDocuments(spec.filter, { maxTimeMS: input.timeoutMs });
      return { rows: [{ count }], rowCount: 1, truncated: false };
    }

    if (spec.operation === "aggregate") {
      const pipeline = spec.pipeline ?? [];
      const cursor = collection.aggregate(pipeline, { maxTimeMS: input.timeoutMs });
      const rows = (await cursor.toArray()) as Array<Record<string, unknown>>;
      const bounded = rows.slice(0, input.maxRows);
      return { rows: bounded, rowCount: bounded.length, truncated: rows.length > input.maxRows };
    }

    const cursor = collection
      .find(spec.filter, { projection: spec.projection, maxTimeMS: input.timeoutMs })
      .limit(input.maxRows);
    if (spec.sort) cursor.sort(spec.sort);
    const rows = (await cursor.toArray()) as Array<Record<string, unknown>>;
    return { rows, rowCount: rows.length, truncated: rows.length >= input.maxRows };
  }

  async healthCheck(connectionString: string, timeoutMs: number): Promise<{ healthy: boolean; latencyMs: number; message?: string }> {
    const start = Date.now();
    const client = new MongoClient(connectionString, {
      connectTimeoutMS: timeoutMs,
      serverSelectionTimeoutMS: timeoutMs
    });
    try {
      await client.connect();
      await client.db().command({ ping: 1 });
      return { healthy: true, latencyMs: Date.now() - start };
    } catch (error) {
      return { healthy: false, latencyMs: Date.now() - start, message: error instanceof Error ? error.message : "connection failed" };
    } finally {
      await client.close();
    }
  }

  async closeAll(): Promise<void> {
    await this.clients.closeAll();
  }
}
