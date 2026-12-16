/**
 * An approved Postgres/MongoDB Data Connector is also queried live: its
 * database is linked into the database catalog with the connector's own
 * credentials, and results carry the connector's scope
 * (connector-catalog-link.ts, database-query-retrieval-provider.ts).
 */
import { describe, expect, it, vi } from "vitest";
import type { CatalogedTable, DatabaseCatalogEntry, DataConnector } from "@federis/contracts";

import {
  connectorDatabase,
  linkConnectorToCatalog,
  unlinkConnectorFromCatalog
} from "../src/infrastructure/database-query/connector-catalog-link.js";
import {
  ConnectorAwareCredentialResolver,
  connectorCredentialRef
} from "../src/infrastructure/database-query/credential-resolver.js";
import { DatabaseQueryRetrievalProvider } from "../src/infrastructure/database-query/database-query-retrieval-provider.js";
import { QueryGenerationService } from "../src/infrastructure/database-query/query-generation.js";
import type { DatabaseCatalogService } from "../src/infrastructure/database-query/database-catalog-service.js";

const connector = (overrides: Partial<DataConnector> = {}): DataConnector =>
  ({
    id: "conn-1",
    name: "Core Credit DB",
    type: "core_banking",
    config: { host: "db.internal", port: 5432, database: "accounts", username: "reader", password: "s3cret" },
    status: "ACTIVE",
    approvalStatus: "APPROVED",
    tenant: "tenant-a",
    purpose: "credit risk",
    retention: "7 Years",
    sourceOwner: "cro",
    registeredBy: "maker",
    registeredAt: "2026-10-05T00:00:00.000Z",
    approvalHistory: [],
    ...overrides
  }) as DataConnector;

const entry = (overrides: Partial<DatabaseCatalogEntry> = {}): DatabaseCatalogEntry =>
  ({
    databaseId: "db-1",
    tenantId: "tenant-a",
    displayName: "Core Credit DB",
    databaseType: "postgres",
    connectionRef: { host: "db.internal", port: 5432, databaseName: "accounts", username: "reader" },
    credentialRef: connectorCredentialRef("conn-1"),
    environment: "production",
    region: "IN",
    businessDomains: [],
    description: "",
    status: "active",
    capabilities: { readOnly: true, supportsJoins: true, supportsAggregations: true, supportsTimeSeries: false, sourceKind: "primary", dataFreshness: "real_time" },
    schemaVersion: 1,
    healthStatus: "healthy",
    rowVersion: 1,
    createdAt: "2026-10-05T00:00:00.000Z",
    updatedAt: "2026-10-05T00:00:00.000Z",
    ...overrides
  }) as DatabaseCatalogEntry;

const fakeCatalog = (existing: DatabaseCatalogEntry[] = []) => {
  const catalog = {
    list: vi.fn(async () => existing),
    register: vi.fn(async (request: { credentialRef: string }) => entry({ status: "pending_schema_sync", credentialRef: request.credentialRef })),
    update: vi.fn(async () => existing[0]),
    syncSchema: vi.fn(async () => ({ ok: true })),
    deactivate: vi.fn(async () => undefined),
    get: vi.fn(async () => existing[0])
  };
  return catalog;
};

describe("which connectors are queried live", () => {
  it("reads the database a Postgres or MongoDB connector points at", () => {
    expect(connectorDatabase(connector())).toMatchObject({ databaseType: "postgres", host: "db.internal", port: 5432, databaseName: "accounts" });
    expect(
      connectorDatabase(connector({ config: { dbEngine: "mongodb", host: "mongo", database: "core", username: "u", ssl: true } }))
    ).toMatchObject({ databaseType: "mongodb", port: 27017, sslMode: "require" });
  });

  it("leaves out connectors that aren't a database it can address", () => {
    expect(connectorDatabase(connector({ type: "aml" }))).toBeUndefined();
    expect(connectorDatabase(connector({ config: { dbEngine: "mongodb", connectionString: "mongodb+srv://x", database: "core" } }))).toBeUndefined();
  });
});

describe("linking a connector to the database catalog", () => {
  it("registers it with the connector's own credentials and reads its schema", async () => {
    const catalog = fakeCatalog();
    const result = await linkConnectorToCatalog(catalog as unknown as DatabaseCatalogService, connector({ dataDomain: "credit" }), { region: "IN" });
    expect(catalog.register).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: "tenant-a", credentialRef: "connector:conn-1", region: "IN", businessDomains: ["credit"] })
    );
    expect(catalog.syncSchema).toHaveBeenCalledWith("tenant-a", "db-1");
    expect(result).toMatchObject({ linked: true, databaseId: "db-1", schemaSynced: true });
  });

  it("updates and reactivates an existing link instead of registering it twice", async () => {
    const catalog = fakeCatalog([entry({ status: "inactive" })]);
    await linkConnectorToCatalog(catalog as unknown as DatabaseCatalogService, connector({ name: "Renamed" }), { region: "IN" });
    expect(catalog.register).not.toHaveBeenCalled();
    expect(catalog.update).toHaveBeenCalledWith("tenant-a", "db-1", expect.objectContaining({ displayName: "Renamed", status: "pending_schema_sync" }), undefined);
    expect(catalog.syncSchema).toHaveBeenCalled();
  });

  it("stops live querying when the connector is rejected or deleted", async () => {
    const catalog = fakeCatalog([entry()]);
    expect(await unlinkConnectorFromCatalog(catalog as unknown as DatabaseCatalogService, connector())).toBe(true);
    expect(catalog.deactivate).toHaveBeenCalledWith("tenant-a", "db-1", undefined);
  });
});

describe("connector credentials", () => {
  it("resolves a connector reference from the connector's stored password, anything else from the environment", async () => {
    const resolver = new ConnectorAwareCredentialResolver(async (id) => (id === "conn-1" ? "s3cret" : undefined));
    await expect(resolver.resolve("connector:conn-1")).resolves.toBe("s3cret");
    await expect(resolver.resolve("connector:gone")).rejects.toThrow(/no longer exists/u);
    process.env.FEDERIS_TEST_DB_PASSWORD = "from-env";
    await expect(resolver.resolve("env:FEDERIS_TEST_DB_PASSWORD")).resolves.toBe("from-env");
  });
});

describe("live query results", () => {
  const ORDERS: CatalogedTable = {
    tableName: "orders",
    description: "",
    columns: [
      { columnName: "id", dataType: "int", description: "", isNullable: false, isPrimaryKey: true, inferred: false },
      { columnName: "amount", dataType: "numeric", description: "", isNullable: false, isPrimaryKey: false, inferred: false }
    ],
    relationships: []
  };

  type GenerateInput = { requestedModel: string; previousAttempt?: { error: string } };
  const build = (options: {
    scope?: { department?: string; workspace?: string; dataDomain?: string };
    queries?: string[];
    rows?: Array<Record<string, unknown>>;
  } = {}) => {
    const queries = [...(options.queries ?? ["SELECT id, amount FROM orders"])];
    const generate = vi.fn(async (input: GenerateInput) => ({
      ...(void input, {}),
      ok: true,
      query: { dialect: "postgres" as const, sql: queries.shift() ?? queries[0] ?? "SELECT id FROM orders", parameters: [] }
    }));
    const classify = vi.fn(async (input: { databaseSummaries?: string[] }) => ({
      ...(void input, {}),
      route: "DATABASE",
      confidence: 0.9,
      userIntent: "",
      requirements: { entities: [], metrics: [], dimensions: [], domains: [] },
      sourceRequirements: [],
      constraints: { readOnly: true, maxRows: 100 },
      reasoning: []
    }));
    const execute = vi.fn(async () => {
      const rows = options.rows ?? [{ id: 1, amount: 250 }];
      return { rows, rowCount: rows.length, truncated: false };
    });
    const provider = new DatabaseQueryRetrievalProvider(
      { classify } as never,
      { list: async () => [entry()], get: async () => entry(), resolveConnectionString: () => "postgresql://x" } as never,
      {
        listTables: async () => [{ schemaName: "public", tableName: "orders", description: "", rowCountEstimate: 10 }],
        searchTables: async () => [],
        getTableDetail: async () => [ORDERS]
      } as never,
      { discoverDatabases: async () => [{ databaseId: "db-1", score: 0.9, reasons: [] }] } as never,
      { generate } as never,
      new Map([["postgres", { databaseType: "postgres", execute, healthCheck: vi.fn() }]]) as never,
      { resolve: async () => "pw" },
      undefined,
      "fallback-model",
      15_000,
      async () => options.scope
    );
    return { provider, generate, execute, classify };
  };

  const input = {
    question: "total order amount",
    tenantId: "tenant-a",
    requesterDepartment: "Risk",
    allowedRegions: ["IN" as const],
    maxClassification: "CONFIDENTIAL" as const,
    blockedSourceTypes: [],
    limit: 5,
    requestedModel: "federis-gemma4-e2b"
  };

  it("tells the router which tables each database holds", async () => {
    const { provider, classify } = build();
    await provider.search(input);
    expect(classify.mock.calls[0]?.[0].databaseSummaries).toEqual(['"Core Credit DB". Tables: orders']);
  });

  it("has the conversation's own model write the query", async () => {
    const { provider, generate } = build();
    await provider.search(input);
    expect(generate).toHaveBeenCalledWith(expect.objectContaining({ requestedModel: "federis-gemma4-e2b" }));
  });

  it("returns the result as one evidence item: the query and every row, also in the excerpt the gateway reads", async () => {
    const { provider } = build({ rows: [{ id: 1, amount: 250 }, { id: 2, amount: 90 }] });
    const matches = await provider.search(input);
    expect(matches).toHaveLength(1);
    const body = matches[0]!.document.body;
    // The validated query, as the validator normalised it (quoted names, LIMIT).
    expect(body).toMatch(/Query: SELECT .*amount.* FROM .*orders.* LIMIT 100/iu);
    expect(body).toContain("Result: 2 row(s)");
    expect(body).toContain("| id | amount |");
    expect(body).toContain("| 2 | 90 |");
    expect(matches[0]!.excerpt).toBe(body);
    expect(matches[0]!.document.id.startsWith("dbq_")).toBe(true);
  });

  it("says so when the query finds nothing, instead of returning no evidence", async () => {
    const { provider } = build({ rows: [] });
    const [match] = await provider.search(input);
    expect(match?.document.body).toContain("returned no rows");
  });

  it("asks the model to correct a rejected query once, with the reason", async () => {
    const { provider, generate, execute } = build({ queries: ["SELECT secret FROM orders", "SELECT amount FROM orders"] });
    const matches = await provider.search(input);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1]?.[0].previousAttempt?.error).toMatch(/secret/u);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(matches).toHaveLength(1);
  });

  it("carries the connector's department, workspace and data domain on its results", async () => {
    const { provider } = build({ scope: { department: "Risk", workspace: "ws-credit", dataDomain: "credit" } });
    const [match] = await provider.search(input);
    expect(match?.document).toMatchObject({ allowedDepartments: ["Risk"], workspaceId: "ws-credit", dataDomainId: "credit" });
  });

  it("never describes or queries a database limited to another department", async () => {
    const { provider, execute, classify } = build({ scope: { department: "Treasury" } });
    expect(await provider.search(input)).toEqual([]);
    expect(classify.mock.calls[0]?.[0].databaseSummaries).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("query writing", () => {
  it("asks the model as a raw instruction with a JSON shape, showing values, joins and today's date", async () => {
    const generate = vi.fn(async (call: { question: string; task?: string; responseSchema?: unknown }) => ({
      ...(void call, {}),
      answer: '{"dialect":"postgres","sql":"SELECT 1","parameters":[]}'
    }));
    const service = new QueryGenerationService({ generate } as never, { getUserById: () => ({ id: "u1" }) } as never);
    const result = await service.generate({
      question: "How many active loans?",
      dialect: "postgres",
      databaseId: "db-1",
      requesterUserId: "u1",
      requestedModel: "federis-gemma4-e2b",
      targetRegion: "IN",
      maxRows: 100,
      today: new Date("2026-10-05T00:00:00.000Z"),
      schema: [
        {
          schemaName: "public",
          tables: [
            {
              tableName: "loans",
              description: "Loan book",
              columns: [
                { columnName: "id", dataType: "integer", description: "", isNullable: false, isPrimaryKey: true, inferred: false },
                { columnName: "customer_id", dataType: "integer", description: "", isNullable: false, isPrimaryKey: false, inferred: false },
                { columnName: "status", dataType: "text", description: "Values: 'ACTIVE', 'CLOSED'", isNullable: false, isPrimaryKey: false, inferred: false }
              ],
              relationships: [
                { id: "fk1", fromTable: "loans", targetTable: "customers", relationshipType: "many_to_one", joinCondition: "loans.customer_id = customers.id" }
              ]
            }
          ]
        }
      ]
    });
    expect(result.ok).toBe(true);
    const call = generate.mock.calls[0]![0];
    expect(call.task).toBe("instruction");
    expect(call.responseSchema).toBeDefined();
    expect(call.question).toContain("Today is 2026-10-05");
    expect(call.question).toContain("status text — Values: 'ACTIVE', 'CLOSED'");
    expect(call.question).toContain("customer_id integer (join: loans.customer_id = customers.id)");
    expect(call.question).toContain("Table public.loans — Loan book");
  });
});
