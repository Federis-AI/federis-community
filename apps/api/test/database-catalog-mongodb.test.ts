import { randomUUID } from "node:crypto";
import pg from "pg";
import { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DatabaseCatalogRepository } from "../src/infrastructure/database-query/database-catalog-repository.js";
import { SchemaCatalogRepository } from "../src/infrastructure/database-query/schema-catalog-repository.js";
import { DatabaseCatalogService } from "../src/infrastructure/database-query/database-catalog-service.js";
import { PostgresSchemaIntrospector } from "../src/infrastructure/database-query/schema-introspection-postgres.js";
import { MongoSchemaIntrospector } from "../src/infrastructure/database-query/schema-introspection-mongodb.js";
import { PostgresQueryExecutor, MongoQueryExecutor } from "../src/infrastructure/database-query/query-execution.js";
import { EnvDatabaseCredentialResolver } from "../src/infrastructure/database-query/credential-resolver.js";
import { validateStructuredQuery, buildAllowedSchema } from "../src/infrastructure/database-query/query-validation.js";

// Postgres remains the control-plane store even in this MongoDB-focused
// test — the catalog/schema repositories always live in the control-plane
// database (spec section 5: never Milvus/OpenSearch, and here specifically
// never the connected database itself). Only the *connected, introspected*
// database is MongoDB.
const postgresUrl = process.env.FEDERIS_POSTGRES_TEST_URL;
const mongoUrl = process.env.FEDERIS_MONGODB_TEST_URL;

describe.runIf(Boolean(postgresUrl) && Boolean(mongoUrl))(
  "Database Catalog / Schema Catalog against a connected MongoDB",
  () => {
    const pool = new pg.Pool({ connectionString: postgresUrl });
    const suffix = randomUUID().replace(/-/g, "_").slice(0, 12);
    const testCollection = `test_orders_${suffix}`;
    const tenantId = `tenant_dbcatalog_mongo_${suffix}`;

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
      process.env.FEDERIS_TEST_MONGO_PASSWORD = new URL(mongoUrl!).password || "unused";
      const client = new MongoClient(mongoUrl!);
      try {
        await client.connect();
        const collection = client.db().collection(testCollection);
        await collection.insertMany([
          { customer_id: "c1", amount: 100, tags: ["a", "b"] },
          { customer_id: "c2", amount: 250, tags: ["c"] }
        ]);
      } finally {
        await client.close();
      }
    });

    afterAll(async () => {
      const client = new MongoClient(mongoUrl!);
      try {
        await client.connect();
        await client.db().collection(testCollection).drop();
      } catch {
        // best-effort cleanup
      } finally {
        await client.close();
      }
      await pool.end();
    });

    it("registers a MongoDB database and auto-syncs its schema (sampled) to active", async () => {
      const url = new URL(mongoUrl!);
      const entry = await catalogService.register({
        tenantId,
        displayName: "CI Test MongoDB",
        databaseType: "mongodb",
        connectionRef: {
          host: url.hostname,
          port: Number(url.port || 27017),
          databaseName: (url.pathname || "/test").replace(/^\//, "") || "test",
          username: url.username || "root",
          ...(url.searchParams.get("authSource") ? { authSource: url.searchParams.get("authSource")! } : {})
        },
        credentialRef: "env:FEDERIS_TEST_MONGO_PASSWORD",
        environment: "development",
        region: "IN",
        businessDomains: ["sales"],
        description: "CI-registered test MongoDB database"
      });

      databaseId = entry.databaseId;
      expect(entry.status).toBe("active");
    });

    it("infers columns for the sampled collection under the 'default' schema", async () => {
      const tables = await schemaRepository.listTables(tenantId, databaseId, "default");
      const match = tables.find((t) => t.tableName === testCollection);
      expect(match).toBeDefined();

      const detail = await schemaRepository.getTableDetail(tenantId, databaseId, "default", [testCollection]);
      const columnNames = detail[0]?.columns.map((c) => c.columnName).sort();
      expect(columnNames).toEqual(expect.arrayContaining(["_id", "amount", "customer_id", "tags"]));
      expect(detail[0]?.columns.every((c) => c.inferred)).toBe(true);
      expect(detail[0]?.columns.find((c) => c.columnName === "_id")?.isPrimaryKey).toBe(true);
    });

    it("validates and executes a find query against the live MongoDB connection", async () => {
      const entry = await catalogService.get(tenantId, databaseId);
      expect(entry).toBeDefined();

      const detail = await schemaRepository.getTableDetail(tenantId, databaseId, "default", [testCollection]);
      const allowed = buildAllowedSchema("default", detail);

      const validation = validateStructuredQuery(
        { dialect: "mongodb", collection: testCollection, operation: "find", filter: { amount: { $gt: 50 } } },
        allowed,
        100
      );
      expect(validation.valid).toBe(true);

      const password = await credentialResolver.resolve(entry!.credentialRef);
      const connectionString = catalogService.resolveConnectionString(entry!, password);
      const executor = new MongoQueryExecutor();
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

    it("rejects an aggregate pipeline containing a disallowed $out stage before it ever reaches the connection", async () => {
      const detail = await schemaRepository.getTableDetail(tenantId, databaseId, "default", [testCollection]);
      const allowed = buildAllowedSchema("default", detail);
      const validation = validateStructuredQuery(
        {
          dialect: "mongodb",
          collection: testCollection,
          operation: "aggregate",
          filter: {},
          pipeline: [{ $match: {} }, { $out: "exfiltrated" }]
        },
        allowed,
        100
      );
      expect(validation.valid).toBe(false);
    });

    it("deactivates the database", async () => {
      await catalogService.deactivate(tenantId, databaseId);
      const entry = await catalogService.get(tenantId, databaseId);
      expect(entry?.status).toBe("inactive");
    });
  }
);
