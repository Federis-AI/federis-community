/**
 * Which database answers a question when several hold similar data
 * (database-query-retrieval-provider.ts, query-router.ts): the router names
 * the databases that hold the answer and they are queried together; a
 * database whose query finds nothing hands over to the next-ranked one; one
 * result per database that answered reaches the model, sharing one size
 * budget; and inside one large database the tables a question's rarer words
 * single out are the ones the model is shown. Organisations of any kind —
 * a retailer's regional order databases, a hospital, logistics, HR.
 */
import { describe, expect, it, vi } from "vitest";
import type { CatalogedTable, DatabaseCatalogEntry, StructuredQuerySpec } from "@federis/contracts";

import {
  DatabaseQueryRetrievalProvider,
  formatQueryResult,
  resolveTargetDatabases
} from "../src/infrastructure/database-query/database-query-retrieval-provider.js";
import { QueryRouter } from "../src/infrastructure/database-query/query-router.js";
import { selectEvidenceForContext } from "../src/infrastructure/retrieval-engine.js";
import type { RetrievalSearchMatch } from "../src/domain/ports.js";

type Rows = Array<Record<string, unknown>>;

type DatabaseSpec = {
  id: string;
  name: string;
  description?: string;
  engine?: "postgres" | "mongodb";
  department?: string;
  tables: Array<{ name: string; description?: string; columns: string[] }>;
  /** Rows the database returns for a query; throwing fails the query. */
  answer?: (query: StructuredQuerySpec) => Rows | Promise<Rows>;
  /** The query the model writes for this database, given the tables it was shown. */
  write?: (shownTables: string[], attempt: number) => StructuredQuerySpec | { fail: string };
};

const catalogEntry = (spec: DatabaseSpec): DatabaseCatalogEntry =>
  ({
    databaseId: spec.id,
    tenantId: "tenant-a",
    displayName: spec.name,
    databaseType: spec.engine ?? "postgres",
    connectionRef: { host: `${spec.id}.internal`, port: 5432, databaseName: spec.id, username: "reader" },
    credentialRef: `connector:${spec.id}`,
    environment: "production",
    region: "IN",
    businessDomains: [],
    description: spec.description ?? "",
    status: "active",
    capabilities: { readOnly: true, supportsJoins: true, supportsAggregations: true, supportsTimeSeries: false, sourceKind: "primary", dataFreshness: "real_time" },
    schemaVersion: 1,
    healthStatus: "healthy",
    rowVersion: 1,
    createdAt: "2026-10-05T00:00:00.000Z",
    updatedAt: "2026-10-05T00:00:00.000Z"
  }) as DatabaseCatalogEntry;

const schemaName = (spec: DatabaseSpec) => (spec.engine === "mongodb" ? "default" : "public");

const tableDetail = (table: DatabaseSpec["tables"][number]): CatalogedTable => ({
  tableName: table.name,
  description: table.description ?? "",
  columns: table.columns.map((column, index) => ({
    columnName: column,
    dataType: "text",
    description: "",
    isNullable: index > 0,
    isPrimaryKey: index === 0,
    inferred: false
  })),
  relationships: []
});

const defaultWrite = (spec: DatabaseSpec) => (shownTables: string[]): StructuredQuerySpec => {
  const table = spec.tables.find((candidate) => candidate.name === shownTables[0])!;
  return spec.engine === "mongodb"
    ? { dialect: "mongodb", collection: table.name, operation: "find", filter: {} }
    : { dialect: "postgres", sql: `SELECT ${table.columns.join(", ")} FROM ${schemaName(spec)}.${table.name}`, parameters: [] };
};

/**
 * A tenant with the given databases. `targets` is what the router model
 * names; `ranking` is the discovery order (database ids).
 */
const world = (
  databases: DatabaseSpec[],
  options: { targets?: string[]; ranking?: string[]; department?: string; question?: string } = {}
) => {
  const byId = new Map(databases.map((spec) => [spec.id, spec]));
  const shown = new Map<string, string[]>();
  const attempts = new Map<string, number>();

  const classify = vi.fn(async (input: { databaseSummaries?: string[] }) => ({
    ...(void input, {}),
    route: "DATABASE",
    confidence: 0.9,
    userIntent: "",
    requirements: { entities: [], metrics: [], dimensions: [], domains: [] },
    sourceRequirements: [],
    constraints: { readOnly: true, maxRows: 100 },
    reasoning: [],
    ...(options.targets ? { targetDatabases: options.targets } : {})
  }));

  const generate = vi.fn(async (input: { databaseId: string; dialect: string; schema: Array<{ tables: CatalogedTable[] }> }) => {
    const spec = byId.get(input.databaseId)!;
    const tables = input.schema.flatMap((schema) => schema.tables.map((table) => table.tableName));
    shown.set(spec.id, tables);
    const attempt = (attempts.get(spec.id) ?? 0) + 1;
    attempts.set(spec.id, attempt);
    const written = (spec.write ?? defaultWrite(spec))(tables, attempt);
    return "fail" in written ? { ok: false, error: written.fail } : { ok: true, query: written };
  });

  const execute = vi.fn(async (input: { databaseId: string; query: StructuredQuerySpec }) => {
    const rows = await (byId.get(input.databaseId)!.answer ?? (() => [{ id: 1 }]))(input.query);
    return { rows, rowCount: rows.length, truncated: false };
  });

  const provider = new DatabaseQueryRetrievalProvider(
    { classify } as never,
    {
      list: async () => databases.map(catalogEntry),
      resolveConnectionString: (entry: DatabaseCatalogEntry) => `postgresql://${entry.databaseId}`
    } as never,
    {
      listTables: async (_tenant: string, databaseId: string) =>
        byId.get(databaseId)!.tables.map((table) => ({
          schemaName: schemaName(byId.get(databaseId)!),
          tableName: table.name,
          description: table.description ?? "",
          rowCountEstimate: 100
        })),
      searchTables: async () => [],
      getTableDetail: async (_tenant: string, databaseId: string, _schema: string, names: string[]) =>
        byId
          .get(databaseId)!
          .tables.filter((table) => names.includes(table.name))
          .map(tableDetail)
    } as never,
    {
      discoverDatabases: async () =>
        (options.ranking ?? databases.map((spec) => spec.id)).map((databaseId, index) => ({ databaseId, score: 0.9 - index * 0.1, reasons: [] }))
    } as never,
    { generate } as never,
    new Map(
      (["postgres", "mongodb"] as const).map((databaseType) => [databaseType, { databaseType, execute, healthCheck: vi.fn() }])
    ) as never,
    { resolve: async () => "pw" },
    undefined,
    "fallback-model",
    15_000,
    async (entry: DatabaseCatalogEntry) => {
      const department = byId.get(entry.databaseId)?.department;
      return department ? { department } : undefined;
    }
  );

  const search = () =>
    provider.search({
      question: options.question ?? "a question",
      tenantId: "tenant-a",
      requesterDepartment: options.department ?? "Sales",
      requesterUserId: "u1",
      allowedRegions: ["IN"],
      maxClassification: "CONFIDENTIAL",
      blockedSourceTypes: [],
      limit: 10,
      requestedModel: "chat-model"
    });

  const queried = () => execute.mock.calls.map(([call]) => call.databaseId);
  return { search, classify, generate, execute, queried, shown };
};

const queriedIn = (matches: RetrievalSearchMatch[]) => matches.map((match) => match.document.title.replace(/ — live query result$/u, ""));

// A retailer with one order database per region — the same `orders` table
// in each — and an HR database only the HR department may use.
const REGIONS = (answers: Partial<Record<"north" | "south" | "west", Rows>> = {}): DatabaseSpec[] =>
  (["north", "south", "west"] as const).map((region) => ({
    id: `orders-${region}`,
    name: `${region[0]!.toUpperCase()}${region.slice(1)} Orders DB`,
    description: `Orders placed in the ${region} region`,
    tables: [{ name: "orders", columns: ["id", "customer", "amount", "status"] }],
    answer: () => answers[region] ?? []
  }));
const HR: DatabaseSpec = {
  id: "hr",
  name: "People DB",
  description: "Employees and payroll",
  department: "HR",
  tables: [{ name: "employees", columns: ["id", "name", "salary"] }],
  answer: () => [{ id: 7, name: "A. Rao", salary: 90000 }]
};

describe("choosing among databases with similar tables", () => {
  it("queries only the database the router named, even though all three have an orders table", async () => {
    const { search, queried } = world(REGIONS({ south: [{ id: 2, customer: "Acme", amount: 40 }] }), { targets: ["South Orders DB"] });
    const matches = await search();
    expect(queried()).toEqual(["orders-south"]);
    expect(queriedIn(matches)).toEqual(["South Orders DB"]);
  });

  it("queries every named database at once for a question that spans them, one result each", async () => {
    // Each region's query waits until all three have started: run one after
    // another, this would never finish.
    let started = 0;
    let release!: () => void;
    const allStarted = new Promise<void>((resolve) => (release = resolve));
    const regions = REGIONS().map((spec) => ({
      ...spec,
      answer: async () => {
        started += 1;
        if (started === 3) release();
        await allStarted;
        return [{ total: spec.id.length * 100 }];
      }
    }));
    const { search, queried } = world(regions, { targets: ["North Orders DB", "South Orders DB", "West Orders DB"] });
    const matches = await search();
    expect(queried().sort()).toEqual(["orders-north", "orders-south", "orders-west"]);
    expect(queriedIn(matches).sort()).toEqual(["North Orders DB", "South Orders DB", "West Orders DB"]);
    for (const match of matches) {
      expect(match.document.body).toMatch(new RegExp(`^Live query of the ${match.document.title.replace(/ — live query result$/u, "")} database`, "u"));
      expect(match.document.id.startsWith("dbq_")).toBe(true);
    }
    expect(new Set(matches.map((match) => match.document.id)).size).toBe(3);
  });

  it("moves on to the next-ranked database when the named one has no matching records", async () => {
    const { search, queried } = world(REGIONS({ south: [{ id: 9, customer: "Acme", amount: 70 }], west: [{ id: 3 }] }), {
      targets: ["North Orders DB"],
      ranking: ["orders-north", "orders-south", "orders-west"]
    });
    const matches = await search();
    // West is never reached: South answered.
    expect(queried()).toEqual(["orders-north", "orders-south"]);
    expect(queriedIn(matches)).toEqual(["South Orders DB"]);
    expect(matches[0]!.document.body).toContain("| 9 | Acme | 70 |");
  });

  it("moves on to the next-ranked database without a router choice too", async () => {
    const { search, queried } = world(REGIONS({ west: [{ id: 4 }] }), { ranking: ["orders-north", "orders-south", "orders-west"] });
    const matches = await search();
    expect(queried()).toEqual(["orders-north", "orders-south", "orders-west"]);
    expect(queriedIn(matches)).toEqual(["West Orders DB"]);
  });

  it("queries only the best-ranked database when it answers", async () => {
    const { search, queried } = world(REGIONS({ north: [{ id: 1 }], south: [{ id: 2 }] }), { ranking: ["orders-north", "orders-south", "orders-west"] });
    expect(queriedIn(await search())).toEqual(["North Orders DB"]);
    expect(queried()).toEqual(["orders-north"]);
  });

  it("returns only the databases that hold the record when several were named", async () => {
    const { search } = world(REGIONS({ west: [{ id: 5, customer: "Acme" }] }), { targets: ["North Orders DB", "South Orders DB", "West Orders DB"] });
    expect(queriedIn(await search())).toEqual(["West Orders DB"]);
  });

  it("says no records exist — for each database that was checked — when none has any", async () => {
    const { search } = world(REGIONS(), { targets: ["North Orders DB", "South Orders DB"], ranking: ["orders-north", "orders-south", "orders-west"] });
    const matches = await search();
    expect(queriedIn(matches).sort()).toEqual(["North Orders DB", "South Orders DB", "West Orders DB"]);
    for (const match of matches) expect(match.document.body).toContain("returned no rows");
  });

  it("treats a count of zero as an answer, not as a missing record", async () => {
    const { search, queried } = world(REGIONS({ north: [{ count: 0 }], south: [{ count: 12 }] }), { targets: ["North Orders DB"] });
    const matches = await search();
    expect(queried()).toEqual(["orders-north"]);
    expect(matches[0]!.document.body).toContain("| 0 |");
  });

  it("moves on when the named database's query can't be written or run, after one corrected attempt", async () => {
    const regions = REGIONS({ south: [{ id: 6 }] });
    regions[0] = { ...regions[0]!, write: () => ({ dialect: "postgres", sql: "SELECT secret FROM public.orders", parameters: [] }) };
    const { search, generate, queried } = world(regions, { targets: ["North Orders DB"], ranking: ["orders-north", "orders-south"] });
    const matches = await search();
    const northCalls = generate.mock.calls.filter(([call]) => call.databaseId === "orders-north");
    expect(northCalls).toHaveLength(2);
    expect(queried()).toEqual(["orders-south"]);
    expect(queriedIn(matches)).toEqual(["South Orders DB"]);
  });

  it("moves on when the named database is unreachable", async () => {
    const regions = REGIONS({ south: [{ id: 6 }] });
    regions[0] = {
      ...regions[0]!,
      answer: () => {
        throw new Error("connect ECONNREFUSED");
      }
    };
    const { search } = world(regions, { targets: ["North Orders DB"], ranking: ["orders-north", "orders-south"] });
    expect(queriedIn(await search())).toEqual(["South Orders DB"]);
  });

  it("returns nothing when no database could run a query", async () => {
    const regions = REGIONS().map((spec) => ({ ...spec, write: () => ({ fail: "model returned prose" }) }));
    const { search, execute } = world(regions, { targets: ["North Orders DB"] });
    expect(await search()).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("ignores a database name the model invented and falls back to the ranking", async () => {
    const { search, queried } = world(REGIONS({ west: [{ id: 1 }] }), { targets: ["Global Sales Warehouse"], ranking: ["orders-west", "orders-north"] });
    expect(queriedIn(await search())).toEqual(["West Orders DB"]);
    expect(queried()).toEqual(["orders-west"]);
  });

  it("never queries another department's database, even when the router names it", async () => {
    const { search, queried, classify } = world([...REGIONS({ north: [{ id: 1 }] }), HR], {
      targets: ["People DB"],
      ranking: ["hr", "orders-north"],
      department: "Sales"
    });
    const matches = await search();
    expect(queried()).not.toContain("hr");
    expect(queriedIn(matches)).toEqual(["North Orders DB"]);
    expect(classify.mock.calls[0]![0].databaseSummaries!.some((summary) => summary.includes("People DB"))).toBe(false);
  });

  it("queries that database for its own department", async () => {
    const { search } = world([...REGIONS(), HR], { targets: ["People DB"], department: "HR" });
    expect(queriedIn(await search())).toEqual(["People DB"]);
  });

  it("writes each named database's query in its own dialect", async () => {
    const shipments: DatabaseSpec = {
      id: "tracking",
      name: "Tracking Store",
      engine: "mongodb",
      description: "Live parcel tracking events",
      tables: [{ name: "shipments", columns: ["_id", "status", "hub"] }],
      answer: () => [{ _id: "S1", status: "IN_TRANSIT" }]
    };
    const billing: DatabaseSpec = {
      id: "billing",
      name: "Billing DB",
      description: "Invoices per shipment",
      tables: [{ name: "invoices", columns: ["id", "shipment_id", "amount"] }],
      answer: () => [{ id: 1, shipment_id: "S1", amount: 120 }]
    };
    const { search, generate } = world([shipments, billing], { targets: ["Tracking Store", "Billing DB"] });
    const matches = await search();
    expect(Object.fromEntries(generate.mock.calls.map(([call]) => [call.databaseId, call.dialect]))).toEqual({ tracking: "mongodb", billing: "postgres" });
    expect(queriedIn(matches).sort()).toEqual(["Billing DB", "Tracking Store"]);
  });

  it("describes each database to the router by its quoted name, purpose and tables", async () => {
    const { search, classify } = world(REGIONS());
    await search();
    expect(classify.mock.calls[0]![0].databaseSummaries).toEqual([
      '"North Orders DB" — Orders placed in the north region. Tables: orders',
      '"South Orders DB" — Orders placed in the south region. Tables: orders',
      '"West Orders DB" — Orders placed in the west region. Tables: orders'
    ]);
  });

  it("shares one size budget across several results, always showing at least one row of each", async () => {
    const wide = Array.from({ length: 200 }, (_, index) => ({ id: index, note: "x".repeat(120) }));
    const { search } = world(
      REGIONS({ north: wide, south: wide, west: wide }),
      { targets: ["North Orders DB", "South Orders DB", "West Orders DB"] }
    );
    const matches = await search();
    expect(matches).toHaveLength(3);
    const total = matches.reduce((sum, match) => sum + match.document.body.length, 0);
    expect(total).toBeLessThanOrEqual(9_000 + 3 * 400);
    for (const match of matches) {
      expect(match.document.body).toContain("| 0 | x");
      expect(match.document.body).toContain("(remaining rows omitted for length)");
    }
  });
});

describe("matching the router's database names", () => {
  const usable = ["North Orders DB", "South Orders DB", "Orders", "Fleet Telemetry", "People DB", "Lab Results", "Lab Results Archive"].map(
    (displayName) => ({ entry: { displayName } })
  );
  const names = (given: string[]) => resolveTargetDatabases(given, usable).map((item) => item.entry.displayName);

  it("matches names regardless of case, quotes and spacing", () => {
    expect(names(['"north  orders db"', "PEOPLE DB"])).toEqual(["North Orders DB", "People DB"]);
  });

  it("prefers an exact name over names that merely contain it", () => {
    expect(names(["Orders"])).toEqual(["Orders"]);
    expect(names(["Lab Results"])).toEqual(["Lab Results"]);
  });

  it("finds a database from part of its name, or from a longer phrase that contains it", () => {
    expect(names(["Fleet"])).toEqual(["Fleet Telemetry"]);
    expect(names(["the Fleet Telemetry database"])).toEqual(["Fleet Telemetry"]);
  });

  it("drops names that match nothing, very short names and repeats, and keeps the router's order", () => {
    expect(names(["Payroll", "db", "People DB", "people db", "South Orders DB"])).toEqual(["People DB", "South Orders DB"]);
  });

  it("queries at most five databases at once", () => {
    const many = Array.from({ length: 8 }, (_, index) => ({ entry: { displayName: `Store ${index} DB` } }));
    expect(resolveTargetDatabases(many.map((item) => item.entry.displayName), many)).toHaveLength(5);
  });

  it("has nothing to match when the router named nothing", () => {
    expect(resolveTargetDatabases(undefined, usable)).toEqual([]);
  });
});

describe("the router naming databases", () => {
  const router = (answer: string) => {
    const generate = vi.fn(async (call: { question: string }) => ({ ...(void call, {}), answer }));
    return { router: new QueryRouter({ generate } as never, { getUserById: () => ({ id: "u1" }) } as never), generate };
  };
  const input = {
    question: "Compare cancelled appointments between the two clinics",
    databaseSummaries: ['"City Clinic DB" — Outpatient visits. Tables: appointments', '"Riverside Clinic DB" — Outpatient visits. Tables: appointments'],
    knownTableNames: ["appointments"],
    knownDatabaseDomains: [],
    hasRegisteredDatabases: true,
    requesterUserId: "u1",
    model: "chat-model"
  };

  it("returns the databases the model named, trimmed and without repeats", async () => {
    const { router: subject, generate } = router(
      JSON.stringify({
        route: "DATABASE",
        confidence: 0.9,
        userIntent: "compare",
        requirements: { domains: [], entities: [], metrics: [], dimensions: [] },
        databases: [" City Clinic DB", "Riverside Clinic DB", "City Clinic DB", ""],
        reasoning: []
      })
    );
    const plan = await subject.classify(input);
    expect(plan.targetDatabases).toEqual(["City Clinic DB", "Riverside Clinic DB"]);
    const prompt = generate.mock.calls[0]![0].question;
    expect(prompt).toContain('- "City Clinic DB" — Outpatient visits. Tables: appointments');
    expect(prompt).toMatch(/Several databases can hold similar tables/u);
    expect(prompt).toContain('"databases"');
  });

  it("leaves the choice to the ranking when the model names none", async () => {
    const { router: subject } = router(
      JSON.stringify({ route: "DATABASE", confidence: 0.8, userIntent: "", requirements: { domains: [], entities: [], metrics: [], dimensions: [] }, reasoning: [] })
    );
    expect((await subject.classify(input)).targetDatabases).toBeUndefined();
  });

  it("names no database on the fallback path (model unavailable)", async () => {
    const { router: subject } = router("not json");
    const plan = await subject.classify(input);
    expect(plan.route).toBe("DATABASE");
    expect(plan.targetDatabases).toBeUndefined();
  });

  it("never routes to a database when none is registered, whatever the model says", async () => {
    const { router: subject } = router(
      JSON.stringify({ route: "DATABASE", confidence: 0.9, userIntent: "", requirements: { domains: [], entities: [], metrics: [], dimensions: [] }, databases: ["City Clinic DB"], reasoning: [] })
    );
    expect((await subject.classify({ ...input, databaseSummaries: [], hasRegisteredDatabases: false })).route).toBe("DOCUMENT");
  });
});

describe("choosing tables inside one large database", () => {
  // A hospital database: seven appointment tables, one more whose name says
  // nothing ("clinic_slots_c") but whose description does, and a dozen
  // unrelated tables.
  const hospital: DatabaseSpec = {
    id: "hospital",
    name: "Hospital DB",
    tables: [
      ...["cardiology", "oncology", "orthopaedics", "paediatrics", "neurology", "radiology", "ent"].map((unit) => ({
        name: `${unit}_appointments`,
        description: `Appointments booked with ${unit}`,
        columns: ["id", "patient_ref", "status", "slot_at"]
      })),
      { name: "clinic_slots_c", description: "Dermatology appointments booked online", columns: ["id", "patient_ref", "status"] },
      ...["wards", "beds", "staff_rota", "pharmacy_stock", "lab_orders", "invoices", "insurers", "theatres", "ambulances", "suppliers", "audits", "rooms"].map(
        (name) => ({ name, columns: ["id", "label"] })
      )
    ]
  };

  const shownFor = async (question: string) => {
    const { search, shown } = world([hospital], { question });
    await search();
    return shown.get("hospital") ?? [];
  };

  it("puts the table the question singles out first", async () => {
    const tables = await shownFor("How many cardiology appointments were cancelled this week?");
    expect(tables[0]).toBe("cardiology_appointments");
    expect(tables.length).toBeLessThanOrEqual(10);
  });

  it("finds a table from its description when a word in the question only appears there", async () => {
    const tables = await shownFor("How many dermatology appointments are booked for tomorrow?");
    expect(tables[0]).toBe("clinic_slots_c");
  });

  it("shows the tables a general question is about, and none of the unrelated ones", async () => {
    const tables = await shownFor("Which appointments were cancelled today?");
    expect(tables.length).toBeGreaterThanOrEqual(6);
    expect(tables.every((table) => table.endsWith("_appointments") || table === "clinic_slots_c")).toBe(true);
  });

  it("shows a small database whole", async () => {
    const small: DatabaseSpec = { ...hospital, tables: hospital.tables.slice(7, 12) };
    const { search, shown } = world([small], { question: "Which wards have free beds?" });
    await search();
    expect(shown.get("hospital")).toHaveLength(5);
  });
});

describe("evidence the answering model receives", () => {
  const match = (id: string, score: number, body: string, sourceType = "DOCUMENT"): RetrievalSearchMatch =>
    ({
      document: { id, tenantId: "tenant-a", title: id, body, region: "IN", classification: "CONFIDENTIAL", sourceType, createdAt: "2026-10-05T00:00:00.000Z", tags: [], reliabilityScore: 0.9 },
      score,
      excerpt: body
    }) as RetrievalSearchMatch;

  it("keeps every database result — even ones a reranker scored low, and beyond the token budget", () => {
    const big = "| a | b |\n".repeat(900);
    const { selected } = selectEvidenceForContext([
      match("doc-1", 0.92, "Returns policy: 30 days."),
      match("dbq_north_1", 0.2, `North ${big}`, "STRUCTURED_DATABASE"),
      match("dbq_south_1", 0.18, `South ${big}`, "STRUCTURED_DATABASE"),
      match("doc-2", 0.9, "Refunds go back to the original card.")
    ]);
    const ids = selected.map((item) => item.document.id);
    expect(ids).toEqual(expect.arrayContaining(["dbq_north_1", "dbq_south_1", "doc-1"]));
    // Highest score first.
    expect(ids[0]).toBe("doc-1");
  });

  it("is unchanged for document-only questions", () => {
    const { selected } = selectEvidenceForContext([match("doc-1", 0.9, "a"), match("doc-2", 0.1, "b")]);
    expect(selected.map((item) => item.document.id)).toEqual(["doc-1"]);
  });

  it("shows the first row even when the query text alone fills the budget", () => {
    const body = formatQueryResult({
      databaseName: "Fleet DB",
      question: "q",
      query: { dialect: "postgres", sql: `SELECT ${"v.long_column_name, ".repeat(200)}1 FROM public.vehicles v`, parameters: [] },
      rows: [{ plate: "KA01" }, { plate: "KA02" }],
      truncated: false,
      maxChars: 1_000
    });
    expect(body).toContain("| KA01 |");
    expect(body).not.toContain("| KA02 |");
  });
});
