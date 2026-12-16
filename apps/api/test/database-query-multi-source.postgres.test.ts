/**
 * Against a real PostgreSQL (FEDERIS_POSTGRES_TEST_URL): a logistics company
 * with one database per region, each holding the same `shipments` table,
 * registered as Data Connectors. A record that lives in only one region is
 * found even when the first database tried doesn't have it; a question
 * spanning the regions gets each region's real figure; a region limited to
 * another department is never queried; and in a database with 100+ tables
 * the look-alike table a question singles out is the one the model sees.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CatalogedSchema, DataConnector } from "@federis/contracts";

import { DatabaseCatalogRepository } from "../src/infrastructure/database-query/database-catalog-repository.js";
import { SchemaCatalogRepository } from "../src/infrastructure/database-query/schema-catalog-repository.js";
import { DatabaseCatalogService } from "../src/infrastructure/database-query/database-catalog-service.js";
import { PostgresSchemaIntrospector } from "../src/infrastructure/database-query/schema-introspection-postgres.js";
import { PostgresQueryExecutor } from "../src/infrastructure/database-query/query-execution.js";
import { ConnectorAwareCredentialResolver, connectorIdFromCredentialRef } from "../src/infrastructure/database-query/credential-resolver.js";
import { DiscoveryService } from "../src/infrastructure/database-query/discovery-service.js";
import { DatabaseQueryRetrievalProvider } from "../src/infrastructure/database-query/database-query-retrieval-provider.js";
import { connectorPassword, connectorScope, linkConnectorToCatalog } from "../src/infrastructure/database-query/connector-catalog-link.js";

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;

describe.runIf(Boolean(databaseUrl))("several databases with similar tables, against PostgreSQL", { timeout: 120_000 }, () => {
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
  const tenant = `tenant_multi_source_${suffix}`;
  const regions = ["north", "south", "west"] as const;
  const regionDb = (region: string) => `shipments_${region}_${suffix}`;
  // The describe body runs even when the suite is skipped (no database).
  const urlFor = (database: string) => {
    if (!databaseUrl) return "";
    const url = new URL(databaseUrl);
    url.pathname = `/${database}`;
    return url.toString();
  };

  const connectors: DataConnector[] = regions.map(
    (region) =>
      ({
        id: `conn-${region}-${suffix}`,
        name: `${region[0]!.toUpperCase()}${region.slice(1)} Shipments DB`,
        type: "data_warehouse",
        config: { host: urlFor(regionDb(region)) },
        status: "ACTIVE",
        approvalStatus: "APPROVED",
        tenant,
        // The west region's database belongs to Finance only.
        department: region === "west" ? "Finance" : "Operations",
        purpose: `Parcels handled by the ${region} region hubs`,
        retention: "1 Year",
        sourceOwner: "ops",
        registeredBy: "maker",
        registeredAt: new Date().toISOString(),
        approvalHistory: []
      }) as unknown as DataConnector
  );
  const connectorById = new Map(connectors.map((connector) => [connector.id, connector]));

  const catalogRepository = new DatabaseCatalogRepository(admin, "on-prem");
  const schemaRepository = new SchemaCatalogRepository(admin, "on-prem");
  const credentialResolver = new ConnectorAwareCredentialResolver(async (id) => {
    const connector = connectorById.get(id);
    return connector ? connectorPassword(connector) : undefined;
  });
  const executor = new PostgresQueryExecutor();
  const catalog = new DatabaseCatalogService(catalogRepository, schemaRepository, credentialResolver, [new PostgresSchemaIntrospector()], [executor]);

  beforeAll(async () => {
    const parcels: Record<(typeof regions)[number], Array<[string, string]>> = {
      north: [["TRK-100", "DELIVERED"], ["TRK-101", "IN_TRANSIT"], ["TRK-102", "IN_TRANSIT"]],
      south: [["TRK-778", "DELAYED"], ["TRK-779", "DELIVERED"]],
      west: [["TRK-900", "IN_TRANSIT"]]
    };
    for (const region of regions) {
      await admin.query(`CREATE DATABASE ${regionDb(region)}`);
      const pool = new pg.Pool({ connectionString: urlFor(regionDb(region)) });
      await pool.query("CREATE TABLE shipments (tracking_no TEXT PRIMARY KEY, status TEXT NOT NULL, hub TEXT NOT NULL)");
      for (const [trackingNo, status] of parcels[region]) {
        await pool.query("INSERT INTO shipments VALUES ($1, $2, $3)", [trackingNo, status, `${region}-hub`]);
      }
      await pool.end();
    }
    for (const connector of connectors) {
      expect(await linkConnectorToCatalog(catalog, connector, { region: "IN" })).toMatchObject({ linked: true, schemaSynced: true });
    }
  });

  afterAll(async () => {
    for (const entry of await catalog.list(tenant)) await catalog.deactivate(tenant, entry.databaseId);
    for (const region of regions) await admin.query(`DROP DATABASE IF EXISTS ${regionDb(region)} WITH (FORCE)`);
    await admin.end();
  });

  const provider = (targets: string[] | undefined, writeSql: (tables: string[]) => string) => {
    const generate = vi.fn(async (input: { databaseId: string; schema: CatalogedSchema[] }) => ({
      ok: true,
      query: { dialect: "postgres" as const, sql: writeSql(input.schema.flatMap((schema) => schema.tables.map((table) => table.tableName))), parameters: [] }
    }));
    const execute = vi.spyOn(executor, "execute");
    execute.mockClear();
    const subject = new DatabaseQueryRetrievalProvider(
      {
        classify: async () => ({
          route: "DATABASE",
          confidence: 0.9,
          userIntent: "",
          requirements: { entities: [], metrics: [], dimensions: [], domains: [] },
          sourceRequirements: [],
          constraints: { readOnly: true, maxRows: 100 },
          reasoning: [],
          ...(targets ? { targetDatabases: targets } : {})
        })
      } as never,
      catalog,
      schemaRepository,
      new DiscoveryService(catalog),
      { generate } as never,
      new Map([["postgres", executor]]),
      credentialResolver,
      undefined,
      "fallback-model",
      15_000,
      async (entry) => {
        const connector = connectorById.get(connectorIdFromCredentialRef(entry.credentialRef) ?? "");
        return connector ? connectorScope(connector) : undefined;
      }
    );
    const search = (department = "Operations", question = "Where is the parcel?") =>
      subject.search({
        question,
        tenantId: tenant,
        requesterDepartment: department,
        allowedRegions: ["IN"],
        maxClassification: "CONFIDENTIAL",
        blockedSourceTypes: [],
        limit: 10,
        requestedModel: "chat-model"
      });
    const databasesQueried = async () => {
      const names = new Map((await catalog.list(tenant)).map((entry) => [entry.databaseId, entry.displayName]));
      return execute.mock.calls.map(([call]) => names.get(call.databaseId));
    };
    return { search, databasesQueried };
  };

  const source = (title: string) => title.replace(/ — live query result$/u, "");

  it("finds a parcel that only one region holds, after the named region has no record of it", async () => {
    const { search, databasesQueried } = provider(["North Shipments DB"], () => "SELECT tracking_no, status, hub FROM public.shipments WHERE tracking_no = 'TRK-778'");
    const matches = await search();
    expect(matches.map((match) => source(match.document.title))).toEqual(["South Shipments DB"]);
    expect(matches[0]!.document.body).toContain("| TRK-778 | DELAYED | south-hub |");
    expect((await databasesQueried())[0]).toBe("North Shipments DB");
    // Finance's database is never tried for an Operations user.
    expect(await databasesQueried()).not.toContain("West Shipments DB");
  });

  it("answers a question spanning the regions with each region's real figure", async () => {
    const { search } = provider(["North Shipments DB", "South Shipments DB"], () =>
      "SELECT status, COUNT(*) AS parcels FROM public.shipments GROUP BY status ORDER BY status"
    );
    const matches = await search();
    const bySource = Object.fromEntries(matches.map((match) => [source(match.document.title), match.document.body]));
    expect(Object.keys(bySource).sort()).toEqual(["North Shipments DB", "South Shipments DB"]);
    expect(bySource["North Shipments DB"]).toContain("| IN_TRANSIT | 2 |");
    expect(bySource["South Shipments DB"]).toContain("| DELAYED | 1 |");
    for (const match of matches) expect(match.document.allowedDepartments).toEqual(["Operations"]);
  });

  it("reports that no region holds a parcel nobody has", async () => {
    const { search } = provider(["North Shipments DB"], () => "SELECT tracking_no FROM public.shipments WHERE tracking_no = 'TRK-404'");
    const matches = await search();
    expect(matches.length).toBeGreaterThan(0);
    for (const match of matches) expect(match.document.body).toContain("returned no rows");
    expect(matches.map((match) => source(match.document.title))).not.toContain("West Shipments DB");
  });

  it("queries the Finance region for a Finance user", async () => {
    const { search } = provider(["West Shipments DB"], () => "SELECT tracking_no FROM public.shipments");
    const matches = await search("Finance");
    expect(matches.map((match) => source(match.document.title))).toEqual(["West Shipments DB"]);
    expect(matches[0]!.document.body).toContain("| TRK-900 |");
  });

  describe("look-alike tables in one large database", () => {
    // The control-plane database (100+ tables) plus six shipment tables;
    // the cold-chain one's name says nothing — only its comment does.
    const tables = ["air_shipments", "road_shipments", "rail_shipments", "sea_shipments", "courier_shipments", "zx_lane_c"].map(
      (name) => `${name}_${suffix}`
    );
    const big: DataConnector = {
      ...connectors[0]!,
      id: `conn-ops-${suffix}`,
      name: "Operations Warehouse",
      department: "Operations",
      config: { host: databaseUrl },
      purpose: "Every shipment mode"
    } as DataConnector;

    beforeAll(async () => {
      connectorById.set(big.id, big);
      for (const table of tables) await admin.query(`CREATE TABLE ${table} (id INT PRIMARY KEY, status TEXT NOT NULL)`);
      await admin.query(`COMMENT ON TABLE ${tables[5]} IS 'Cold-chain shipments of temperature-controlled pharmaceuticals'`);
      await admin.query(`INSERT INTO ${tables[5]} VALUES (1, 'DELAYED')`);
      expect(await linkConnectorToCatalog(catalog, big, { region: "IN" })).toMatchObject({ linked: true, schemaSynced: true });
    });

    afterAll(async () => {
      for (const table of tables) await admin.query(`DROP TABLE IF EXISTS ${table}`);
    });

    it("shows the model the table the question singles out — found by its comment — first", async () => {
      let shown: string[] = [];
      const { search } = provider(["Operations Warehouse"], (shownTables) => {
        shown = shownTables;
        return `SELECT id, status FROM public.${tables[5]} WHERE status = 'DELAYED'`;
      });
      const matches = await search("Operations", "Which cold-chain shipments are delayed?");
      expect(shown[0]).toBe(tables[5]);
      expect(shown.length).toBeLessThanOrEqual(10);
      expect(matches[0]!.document.body).toContain("| 1 | DELAYED |");
    });
  });
});
