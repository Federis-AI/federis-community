import { describe, expect, it } from "vitest";
import type { DatabaseCatalogEntry } from "@federis/contracts";
import { DiscoveryService } from "../src/infrastructure/database-query/discovery-service.js";
import type { DatabaseCatalogService } from "../src/infrastructure/database-query/database-catalog-service.js";

const baseEntry = (overrides: Partial<DatabaseCatalogEntry>): DatabaseCatalogEntry => ({
  databaseId: "db_default",
  tenantId: "tenant_1",
  displayName: "Default",
  databaseType: "postgres",
  connectionRef: { host: "h", port: 5432, databaseName: "d", username: "u" },
  credentialRef: "env:X",
  environment: "production",
  region: "IN",
  businessDomains: [],
  description: "",
  status: "active",
  capabilities: {
    readOnly: true,
    supportsJoins: true,
    supportsAggregations: true,
    supportsTimeSeries: false,
    sourceKind: "primary",
    dataFreshness: "real_time"
  },
  schemaVersion: 1,
  healthStatus: "healthy",
  rowVersion: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides
});

const fakeCatalogService = (entries: DatabaseCatalogEntry[]): DatabaseCatalogService =>
  ({ list: async () => entries } as unknown as DatabaseCatalogService);

describe("DiscoveryService.discoverDatabases", () => {
  it("excludes inactive/deprecated/schema-sync-failed databases", async () => {
    const service = new DiscoveryService(
      fakeCatalogService([
        baseEntry({ databaseId: "db_active", status: "active" }),
        baseEntry({ databaseId: "db_inactive", status: "inactive" }),
        baseEntry({ databaseId: "db_deprecated", status: "deprecated" })
      ])
    );
    const candidates = await service.discoverDatabases({ tenantId: "tenant_1", question: "revenue", domains: [] });
    expect(candidates.map((c) => c.databaseId)).toEqual(["db_active"]);
  });

  it("ranks a business-domain match above a database with no domain overlap", async () => {
    const service = new DiscoveryService(
      fakeCatalogService([
        baseEntry({ databaseId: "db_sales", businessDomains: ["sales"] }),
        baseEntry({ databaseId: "db_unrelated", businessDomains: ["hr"] })
      ])
    );
    const candidates = await service.discoverDatabases({ tenantId: "tenant_1", question: "revenue", domains: ["sales"] });
    expect(candidates[0]?.databaseId).toBe("db_sales");
    expect(candidates[0]!.score).toBeGreaterThan(candidates.find((c) => c.databaseId === "db_unrelated")!.score);
  });

  it("ranks an explicitly named database above others", async () => {
    const service = new DiscoveryService(
      fakeCatalogService([
        baseEntry({ databaseId: "db_sales", displayName: "Sales DB" }),
        baseEntry({ databaseId: "db_hr", displayName: "HR DB" })
      ])
    );
    const candidates = await service.discoverDatabases({
      tenantId: "tenant_1",
      question: "orders in the sales database",
      domains: [],
      explicitDatabaseMention: "sales"
    });
    expect(candidates[0]?.databaseId).toBe("db_sales");
  });

  it("penalizes an unhealthy/degraded database but does not always exclude it", async () => {
    const service = new DiscoveryService(
      fakeCatalogService([
        baseEntry({ databaseId: "db_healthy", healthStatus: "healthy" }),
        baseEntry({ databaseId: "db_degraded", healthStatus: "degraded" })
      ])
    );
    const candidates = await service.discoverDatabases({ tenantId: "tenant_1", question: "revenue", domains: [] });
    const healthy = candidates.find((c) => c.databaseId === "db_healthy")!;
    const degraded = candidates.find((c) => c.databaseId === "db_degraded")!;
    expect(healthy.score).toBeGreaterThan(degraded.score);
  });

  it("returns candidates with non-empty reasons for observability", async () => {
    const service = new DiscoveryService(fakeCatalogService([baseEntry({ databaseId: "db_1" })]));
    const candidates = await service.discoverDatabases({ tenantId: "tenant_1", question: "revenue", domains: [] });
    expect(candidates[0]?.reasons.length).toBeGreaterThan(0);
  });

  it("returns no candidates for a tenant with no eligible databases", async () => {
    const service = new DiscoveryService(fakeCatalogService([]));
    const candidates = await service.discoverDatabases({ tenantId: "tenant_1", question: "revenue", domains: [] });
    expect(candidates).toEqual([]);
  });
});
