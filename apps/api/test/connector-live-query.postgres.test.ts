/**
 * End to end against a real PostgreSQL (FEDERIS_POSTGRES_TEST_URL): an
 * approved Data Connector's database is linked into the catalog with the
 * connector's own credentials, its schema (with the owners' comments and the
 * values code-like columns hold) is introspected, and a question is answered
 * by running the generated read-only query — scoped like the connector.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CatalogedSchema, DataConnector } from "@federis/contracts";

import { DatabaseCatalogRepository } from "../src/infrastructure/database-query/database-catalog-repository.js";
import { SchemaCatalogRepository } from "../src/infrastructure/database-query/schema-catalog-repository.js";
import { DatabaseCatalogService } from "../src/infrastructure/database-query/database-catalog-service.js";
import { PostgresSchemaIntrospector } from "../src/infrastructure/database-query/schema-introspection-postgres.js";
import { MongoSchemaIntrospector } from "../src/infrastructure/database-query/schema-introspection-mongodb.js";
import { PostgresQueryExecutor, MongoQueryExecutor } from "../src/infrastructure/database-query/query-execution.js";
import { ConnectorAwareCredentialResolver } from "../src/infrastructure/database-query/credential-resolver.js";
import { DiscoveryService } from "../src/infrastructure/database-query/discovery-service.js";
import { DatabaseQueryRetrievalProvider } from "../src/infrastructure/database-query/database-query-retrieval-provider.js";
import { describeSchemaForPrompt } from "../src/infrastructure/database-query/query-generation.js";
import {
  connectorPassword,
  connectorSchemaSummary,
  connectorScope,
  linkConnectorToCatalog,
  unlinkConnectorFromCatalog
} from "../src/infrastructure/database-query/connector-catalog-link.js";

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;

describe.runIf(Boolean(databaseUrl))("Data Connector live query against PostgreSQL", { timeout: 60_000 }, () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const suffix = randomUUID().replace(/-/g, "_").slice(0, 12);
  const customers = `customers_${suffix}`;
  const loans = `loans_${suffix}`;
  const tenant = `tenant_connector_live_${suffix}`;

  // The connector is registered with the database address pasted into the
  // host field — unpacked into host/port/user/password for live querying.
  const connector = {
    id: `conn-${suffix}`,
    name: "Core Loans DB",
    type: "core_banking",
    config: { host: databaseUrl },
    status: "ACTIVE",
    approvalStatus: "APPROVED",
    tenant,
    department: "Risk",
    dataDomain: "credit",
    purpose: "Loan book questions",
    retention: "7 Years",
    sourceOwner: "cro",
    registeredBy: "maker",
    registeredAt: new Date().toISOString(),
    approvalHistory: []
  } as unknown as DataConnector;

  const catalogRepository = new DatabaseCatalogRepository(pool, "on-prem");
  const schemaRepository = new SchemaCatalogRepository(pool, "on-prem");
  const credentialResolver = new ConnectorAwareCredentialResolver(async (id) => (id === connector.id ? connectorPassword(connector) : undefined));
  const executors = [new PostgresQueryExecutor(), new MongoQueryExecutor()];
  const catalog = new DatabaseCatalogService(
    catalogRepository,
    schemaRepository,
    credentialResolver,
    [new PostgresSchemaIntrospector(), new MongoSchemaIntrospector()],
    executors
  );

  beforeAll(async () => {
    await pool.query(`CREATE TABLE ${customers} (id INT PRIMARY KEY, name TEXT NOT NULL, segment TEXT NOT NULL)`);
    await pool.query(
      `CREATE TABLE ${loans} (id INT PRIMARY KEY, customer_id INT NOT NULL REFERENCES ${customers}(id), outstanding NUMERIC NOT NULL, status TEXT NOT NULL)`
    );
    await pool.query(`COMMENT ON TABLE ${loans} IS 'Retail and SME loan book, one row per loan account'`);
    await pool.query(`COMMENT ON COLUMN ${loans}.outstanding IS 'Principal outstanding in INR'`);
    await pool.query(`INSERT INTO ${customers} VALUES (1, 'Asha Traders', 'SME'), (2, 'Ravi Agro', 'SME'), (3, 'Meera Rao', 'RETAIL')`);
    await pool.query(
      `INSERT INTO ${loans} VALUES (1, 1, 120000, 'ACTIVE'), (2, 2, 45000, 'ACTIVE'), (3, 3, 8000, 'CLOSED'), (4, 1, 30000, 'OVERDUE'),
         (5, 3, 5000, 'CLOSED'), (6, 2, 2000, 'CLOSED'), (7, 3, 1000, 'CLOSED'), (8, 2, 3000, 'OVERDUE')`
    );
    // Planner statistics are what the introspector reads the code values from.
    await pool.query(`ANALYZE ${customers}`);
    await pool.query(`ANALYZE ${loans}`);
  });

  afterAll(async () => {
    await pool.query(`DROP TABLE IF EXISTS ${loans}`);
    await pool.query(`DROP TABLE IF EXISTS ${customers}`);
    await pool.end();
  });

  it("links the connector's database and reads its schema with the connector's credentials", async () => {
    const result = await linkConnectorToCatalog(catalog, connector, { region: "IN" });
    expect(result).toMatchObject({ linked: true, schemaSynced: true });
    const summary = await connectorSchemaSummary(catalog, schemaRepository, connector);
    expect(summary).toMatchObject({ linked: true, status: "active" });
    expect(summary.tables.map((entry) => entry.tableName)).toEqual(expect.arrayContaining([customers, loans]));
    // Re-linking (e.g. after a config edit) updates the same entry.
    await linkConnectorToCatalog(catalog, connector, { region: "IN" });
    expect((await catalog.list(tenant)).length).toBe(1);
  });

  it("records the owners' comments and the values code-like columns hold", async () => {
    const [entry] = await catalog.list(tenant);
    const [loanTable] = await schemaRepository.getTableDetail(tenant, entry!.databaseId, "public", [loans]);
    expect(loanTable?.description).toBe("Retail and SME loan book, one row per loan account");
    const column = (name: string) => loanTable?.columns.find((candidate) => candidate.columnName === name);
    expect(column("outstanding")?.description).toBe("Principal outstanding in INR");
    expect(column("status")?.description).toMatch(/Values: .*'ACTIVE'/u);
    expect(column("status")?.description).toMatch(/'OVERDUE'/u);
    // Customer names are never listed, even in a table this small.
    const [customerTable] = await schemaRepository.getTableDetail(tenant, entry!.databaseId, "public", [customers]);
    expect(customerTable?.columns.find((candidate) => candidate.columnName === "name")?.description).toBe("");
  });

  it("answers from the relevant tables only — plus the table they join to — with a join query", async () => {
    let shownSchema: CatalogedSchema[] = [];
    const generate = vi.fn(async (generationInput: { schema: CatalogedSchema[] }) => {
      shownSchema = generationInput.schema;
      return {
        ok: true,
        query: {
          dialect: "postgres" as const,
          sql: `SELECT c.name, SUM(l.outstanding) AS outstanding FROM public.${loans} l JOIN public.${customers} c ON c.id = l.customer_id WHERE l.status = 'ACTIVE' GROUP BY c.name ORDER BY outstanding DESC`,
          parameters: []
        }
      };
    });
    const provider = new DatabaseQueryRetrievalProvider(
      {
        classify: async () => ({
          route: "DATABASE",
          confidence: 0.9,
          userIntent: "largest active loans",
          requirements: { entities: ["loans"], metrics: ["outstanding"], dimensions: [], domains: [] },
          sourceRequirements: [],
          constraints: { readOnly: true, maxRows: 50 },
          reasoning: []
        })
      } as never,
      catalog,
      schemaRepository,
      new DiscoveryService(catalog),
      { generate } as never,
      new Map(executors.map((executor) => [executor.databaseType, executor])),
      credentialResolver,
      undefined,
      "fallback-model",
      15_000,
      async () => connectorScope(connector)
    );
    const base = {
      question: "Which borrowers have the largest outstanding active loans?",
      tenantId: tenant,
      allowedRegions: ["IN" as const],
      maxClassification: "CONFIDENTIAL" as const,
      blockedSourceTypes: [],
      limit: 5,
      requestedModel: "federis-gemma4-e2b"
    };

    const [match] = await provider.search({ ...base, requesterDepartment: "Risk" });
    // This scratch database holds the whole control plane (100+ tables):
    // the model is shown the loans table the question names and the
    // customers table it joins to — not the rest.
    const shownTables = shownSchema.flatMap((schema) => schema.tables.map((table) => table.tableName));
    expect(shownTables).toEqual(expect.arrayContaining([loans, customers]));
    expect(shownTables.length).toBeLessThanOrEqual(10);
    expect(describeSchemaForPrompt(shownSchema, "postgres")).toMatch(new RegExp(`customer_id .*join: ${loans}.customer_id = ${customers}.id`, "u"));

    expect(match?.document.body).toContain("| name | outstanding |");
    expect(match?.document.body).toContain("| Asha Traders | 120000 |");
    expect(match?.document.body).toContain("| Ravi Agro | 45000 |");
    expect(match?.document).toMatchObject({ allowedDepartments: ["Risk"], dataDomainId: "credit", sourceType: "STRUCTURED_DATABASE" });

    expect(await provider.search({ ...base, requesterDepartment: "Treasury" })).toEqual([]);
  });

  it("stops querying the database once the connector is removed", async () => {
    expect(await unlinkConnectorFromCatalog(catalog, connector)).toBe(true);
    expect((await catalog.list(tenant, { status: "active" })).length).toBe(0);
  });
});
