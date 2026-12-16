import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DatabaseCatalogRepository } from "../src/infrastructure/database-query/database-catalog-repository.js";
import { SchemaCatalogRepository } from "../src/infrastructure/database-query/schema-catalog-repository.js";
import { DatabaseCatalogService } from "../src/infrastructure/database-query/database-catalog-service.js";
import { PostgresSchemaIntrospector } from "../src/infrastructure/database-query/schema-introspection-postgres.js";
import { PostgresQueryExecutor, MongoQueryExecutor } from "../src/infrastructure/database-query/query-execution.js";
import { EnvDatabaseCredentialResolver } from "../src/infrastructure/database-query/credential-resolver.js";
import { MongoSchemaIntrospector } from "../src/infrastructure/database-query/schema-introspection-mongodb.js";
import { validateStructuredQuery, buildAllowedSchema } from "../src/infrastructure/database-query/query-validation.js";

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;

// Uses the same CI PostgreSQL instance both as the control-plane store (for
// the catalog/schema repositories) AND as the "connected external
// database" the catalog registers and introspects — a real DB is needed
// for RLS + information_schema behavior, and standing up a second
// PostgreSQL service just to be "the other database" would test nothing
// that querying a second schema/table in the same instance doesn't already
// cover.
describe.runIf(Boolean(databaseUrl))("Database Catalog / Schema Catalog against PostgreSQL", () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const suffix = randomUUID().replace(/-/g, "_").slice(0, 12);
  const testTable = `test_orders_${suffix}`;
  const tenantA = `tenant_dbcatalog_a_${suffix}`;
  const tenantB = `tenant_dbcatalog_b_${suffix}`;

  const catalogRepository = new DatabaseCatalogRepository(pool, "on-prem");
  const schemaRepository = new SchemaCatalogRepository(pool, "on-prem");
  const credentialResolver = new EnvDatabaseCredentialResolver();
  const catalogService = new DatabaseCatalogService(
    catalogRepository,
    schemaRepository,
    credentialResolver,
    [new PostgresSchemaIntrospector(), new MongoSchemaIntrospector()],
    [new PostgresQueryExecutor(), new MongoQueryExecutor()]
  );

  let databaseId: string;

  beforeAll(async () => {
    process.env.FEDERIS_TEST_DB_CATALOG_PASSWORD = "federis";
    const client = await pool.connect();
    try {
      await client.query(
        `CREATE TABLE IF NOT EXISTS ${testTable} (
           id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
           customer_id TEXT NOT NULL,
           amount NUMERIC NOT NULL,
           created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`
      );
      await client.query(`INSERT INTO ${testTable} (customer_id, amount) VALUES ('c1', 100), ('c2', 250)`);
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    const client = await pool.connect();
    try {
      await client.query(`DROP TABLE IF EXISTS ${testTable}`);
    } finally {
      client.release();
    }
    await pool.end();
  });

  it("registers a database and auto-syncs its schema to active", async () => {
    const url = new URL(databaseUrl!);

    const entry = await catalogService.register({
      tenantId: tenantA,
      displayName: "CI Test Postgres",
      databaseType: "postgres",
      connectionRef: {
        host: url.hostname,
        port: Number(url.port || 5432),
        databaseName: url.pathname.replace(/^\//, ""),
        username: url.username || "postgres"
      },
      credentialRef: "env:FEDERIS_TEST_DB_CATALOG_PASSWORD",
      environment: "development",
      region: "IN",
      businessDomains: ["sales"],
      description: "CI-registered test database"
    });

    databaseId = entry.databaseId;
    expect(entry.status).toBe("active");
    expect(entry.schemaVersion).toBeGreaterThan(0);
  });

  it("discovers the registered table with its columns via progressive schema retrieval", async () => {
    const tables = await schemaRepository.listTables(tenantA, databaseId, "public");
    const match = tables.find((t) => t.tableName === testTable);
    expect(match).toBeDefined();

    const detail = await schemaRepository.getTableDetail(tenantA, databaseId, "public", [testTable]);
    const columnNames = detail[0]?.columns.map((c) => c.columnName).sort();
    expect(columnNames).toEqual(["amount", "created_at", "customer_id", "id"]);
    expect(detail[0]?.columns.find((c) => c.columnName === "id")?.isPrimaryKey).toBe(true);
  });

  it("enforces RLS: a different tenant cannot see this database in the catalog", async () => {
    const fromOtherTenant = await catalogRepository.getById(tenantB, databaseId);
    expect(fromOtherTenant).toBeUndefined();

    const listForOtherTenant = await catalogRepository.list(tenantB);
    expect(listForOtherTenant.find((d) => d.databaseId === databaseId)).toBeUndefined();
  });

  it("executes a validated, generated-shape query against the live connection and returns real rows", async () => {
    const entry = await catalogService.get(tenantA, databaseId);
    expect(entry).toBeDefined();

    const detail = await schemaRepository.getTableDetail(tenantA, databaseId, "public", [testTable]);
    const allowed = buildAllowedSchema("public", detail);

    const candidateSql = {
      dialect: "postgres" as const,
      sql: `SELECT customer_id, amount FROM ${testTable} WHERE amount > $1`,
      parameters: [50]
    };
    const validation = validateStructuredQuery(candidateSql, allowed, 100);
    expect(validation.valid).toBe(true);

    const password = await credentialResolver.resolve(entry!.credentialRef);
    const connectionString = catalogService.resolveConnectionString(entry!, password);
    const executor = new PostgresQueryExecutor();
    try {
      const result = await executor.execute({
        databaseId,
        connectionString,
        query: validation.normalizedQuery!,
        timeoutMs: 5_000,
        maxRows: 100
      });
      expect(result.rowCount).toBe(2);
      expect(result.rows.map((r) => r.customer_id).sort()).toEqual(["c1", "c2"]);
    } finally {
      await executor.closeAll();
    }
  });

  it("rejects a write even if it reached the executor directly, bypassing validation — defense in depth", async () => {
    const entry = await catalogService.get(tenantA, databaseId);
    const password = await credentialResolver.resolve(entry!.credentialRef);
    const connectionString = catalogService.resolveConnectionString(entry!, password);
    const executor = new PostgresQueryExecutor();
    try {
      // Simulates a validator bypass: a real write statement handed
      // straight to the executor, never passed through
      // validateStructuredQuery(). The executor's own
      // `SET default_transaction_read_only = on` (query-execution.ts)
      // must reject this at the database level regardless.
      await expect(
        executor.execute({
          databaseId,
          connectionString,
          query: { dialect: "postgres", sql: `UPDATE ${testTable} SET amount = 999999`, parameters: [] },
          timeoutMs: 5_000,
          maxRows: 100
        })
      ).rejects.toThrow(/read-only transaction/i);

      // And confirm nothing was actually written.
      const client = await pool.connect();
      try {
        const check = await client.query(`SELECT amount FROM ${testTable} WHERE customer_id = 'c1'`);
        expect(check.rows[0]?.amount).not.toBe("999999");
      } finally {
        client.release();
      }
    } finally {
      await executor.closeAll();
    }
  });

  it("deactivates the database", async () => {
    await catalogService.deactivate(tenantA, databaseId);
    const entry = await catalogService.get(tenantA, databaseId);
    expect(entry?.status).toBe("inactive");
  });
});
