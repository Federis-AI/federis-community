import { createServer, type Server as HttpServer } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { syncConnector } from "../src/infrastructure/connector-sync.js";
import type { DataConnector } from "@federis/contracts";

// Regression coverage for the real (non-fake) sync pipeline behind
// POST /api/admin/connectors/:id/sync-now and the hourly background sync
// job in platform.ts. Live verification against real Postgres and MinIO
// already confirmed the same code paths pull genuine content and make it
// genuinely retrievable (including trust-based exclusion on
// reject/expire); these tests pin the validation/dispatch behavior with a
// lightweight in-process HTTP fixture so they run in CI without Docker.
describe("syncConnector", () => {
  let httpServer: HttpServer;
  let httpPort: number;

  const baseConnector = {
    id: "conn-sync-test",
    name: "Sync Test Connector",
    status: "ACTIVE" as const,
    approvalStatus: "APPROVED" as const,
    registeredBy: "test",
    registeredAt: new Date().toISOString(),
    lastFreshnessCheck: new Date().toISOString(),
    tenant: "tenant_federis_internal",
    workspace: "workspace_mission_ops",
    dataDomain: "domain_air_surveillance",
    purpose: "sync test",
    retention: "1 Year",
    sourceOwner: "test"
  };

  beforeAll(async () => {
    httpServer = createServer((request, response) => {
      if (request.url === "/array") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify([{ id: "R1", note: "first" }, { id: "R2", note: "second" }]));
      } else if (request.url === "/object") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "SOLO", note: "single record" }));
      } else if (request.url === "/text") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("plain text feed body");
      } else if (request.url === "/paginated/page1") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          data: [{ id: "P1", note: "page one, record one" }, { id: "P2", note: "page one, record two" }],
          next: `http://127.0.0.1:${httpPort}/paginated/page2`
        }));
      } else if (request.url === "/paginated/page2") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          data: [{ id: "P3", note: "page two, record one" }]
          // No "next" field — this is the last page.
        }));
      } else {
        response.writeHead(500, { "content-type": "application/json" });
        response.end("{}");
      }
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    httpPort = (httpServer.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => httpServer.close(resolve));
  });

  describe("database connectors (core_banking, data_warehouse, database connection strings)", () => {
    it("are never copied into the knowledge base — they're queried live", async () => {
      for (const connector of [
        { ...baseConnector, type: "core_banking", config: { host: "127.0.0.1", database: "core", query: "SELECT * FROM accounts" } },
        { ...baseConnector, type: "data_warehouse", config: { dbEngine: "mongodb", host: "127.0.0.1", database: "dw", collection: "loans" } },
        { ...baseConnector, type: "geospatial", config: { connectionString: "postgresql://reader@127.0.0.1:5432/gis" } }
      ] as DataConnector[]) {
        const result = await syncConnector(connector);
        expect(result).toMatchObject({ success: false, recordsIndexed: 0, documents: [] });
        expect(result.message).toMatch(/queried live/u);
      }
    });
  });

  describe("API/feed types (aml, helpline_case, ticketing_case, incident_management)", () => {
    it("fails when endpoint is missing", async () => {
      const connector: DataConnector = { ...baseConnector, type: "aml", config: {} };
      const result = await syncConnector(connector);
      expect(result.success).toBe(false);
      expect(result.message).toContain("endpoint");
    });

    it("turns a JSON array response into one document per record, stamped with sourceId", async () => {
      const connector: DataConnector = {
        ...baseConnector,
        type: "helpline_case",
        config: { endpoint: `http://127.0.0.1:${httpPort}/array` }
      };
      const result = await syncConnector(connector);
      expect(result.success).toBe(true);
      expect(result.recordsIndexed).toBe(2);
      expect(result.documents.every((d) => d.sourceId === connector.id)).toBe(true);
      expect(result.documents[0]?.body).toContain("first");
    });

    it("turns a JSON object response into a single document", async () => {
      const connector: DataConnector = {
        ...baseConnector,
        type: "ticketing_case",
        config: { endpoint: `http://127.0.0.1:${httpPort}/object` }
      };
      const result = await syncConnector(connector);
      expect(result.success).toBe(true);
      expect(result.recordsIndexed).toBe(1);
      expect(result.documents[0]?.body).toContain("single record");
    });

    it("falls back to a single raw-text document for a non-JSON response", async () => {
      const connector: DataConnector = {
        ...baseConnector,
        type: "incident_management",
        config: { endpoint: `http://127.0.0.1:${httpPort}/text` }
      };
      const result = await syncConnector(connector);
      expect(result.success).toBe(true);
      expect(result.recordsIndexed).toBe(1);
      expect(result.documents[0]?.body).toBe("plain text feed body");
    });

    it("treats HTTP 5xx as a failure, not a pass", async () => {
      const connector: DataConnector = {
        ...baseConnector,
        type: "aml",
        config: { endpoint: `http://127.0.0.1:${httpPort}/fail` }
      };
      const result = await syncConnector(connector);
      expect(result.success).toBe(false);
      expect(result.recordsIndexed).toBe(0);
    });

    // Regression for the fix that replaced a hard cap (first N records,
    // forever, every sync) with real pagination: a response that
    // advertises a "next" page link (the { data: [...], next: "..." }
    // envelope shape) must have every page followed and combined, not
    // just the first one.
    it("follows a 'next' page link across multiple pages instead of stopping at the first", async () => {
      const connector: DataConnector = {
        ...baseConnector,
        type: "helpline_case",
        config: { endpoint: `http://127.0.0.1:${httpPort}/paginated/page1` }
      };
      const result = await syncConnector(connector);
      expect(result.success).toBe(true);
      expect(result.recordsIndexed).toBe(3);
      expect(result.documents.map((d) => d.body)).toEqual([
        expect.stringContaining("page one, record one"),
        expect.stringContaining("page one, record two"),
        expect.stringContaining("page two, record one")
      ]);
      expect(result.message).toContain("across 2 page(s)");
    });
  });

  describe("object storage types (document_store, policy_repo)", () => {
    it("fails when bucket is missing", async () => {
      const connector: DataConnector = { ...baseConnector, type: "document_store", config: { provider: "AWS S3" } };
      const result = await syncConnector(connector);
      expect(result.success).toBe(false);
      expect(result.message).toContain("bucket");
    });

    it("reports unsupported providers honestly instead of faking a pass", async () => {
      const connector: DataConnector = {
        ...baseConnector,
        type: "policy_repo",
        config: { provider: "Azure Blob", bucket: "whatever" }
      };
      const result = await syncConnector(connector);
      expect(result.success).toBe(false);
      expect(result.message).toContain("isn't implemented");
    });

    it("fails against an S3-compatible endpoint with no server behind it", async () => {
      const connector: DataConnector = {
        ...baseConnector,
        type: "document_store",
        config: { provider: "Local MinIO", bucket: "whatever", endpoint: "http://127.0.0.1:1" }
      };
      const result = await syncConnector(connector);
      expect(result.success).toBe(false);
      expect(result.recordsIndexed).toBe(0);
    }, 10_000);
  });

  describe("generic types (geospatial, isr_radar, partner_intel, emergency_resource, public_source_monitor)", () => {
    it("fails when connectionString is missing", async () => {
      const connector: DataConnector = { ...baseConnector, type: "geospatial", config: {} };
      const result = await syncConnector(connector);
      expect(result.success).toBe(false);
      expect(result.message).toContain("connectionString");
    });

    it("dispatches an http(s) connectionString to the real API-feed sync", async () => {
      const connector: DataConnector = {
        ...baseConnector,
        type: "isr_radar",
        config: { connectionString: `http://127.0.0.1:${httpPort}/array` }
      };
      const result = await syncConnector(connector);
      expect(result.success).toBe(true);
      expect(result.recordsIndexed).toBe(2);
    });

    it("has no real protocol to sync for a raw host:port connectionString", async () => {
      const connector: DataConnector = {
        ...baseConnector,
        type: "emergency_resource",
        config: { connectionString: "tcp://127.0.0.1:9999" }
      };
      const result = await syncConnector(connector);
      expect(result.success).toBe(false);
      expect(result.message).toContain("no defined protocol");
    });
  });

  it("respects an explicit dataResidencyRegion override, defaulting to IN otherwise", async () => {
    const defaulted: DataConnector = {
      ...baseConnector,
      type: "aml",
      config: { endpoint: `http://127.0.0.1:${httpPort}/object` }
    };
    const defaultedResult = await syncConnector(defaulted);
    expect(defaultedResult.documents[0]?.region).toBe("IN");

    const overridden: DataConnector = {
      ...baseConnector,
      type: "aml",
      config: { endpoint: `http://127.0.0.1:${httpPort}/object`, dataResidencyRegion: "EU" }
    };
    const overriddenResult = await syncConnector(overridden);
    expect(overriddenResult.documents[0]?.region).toBe("EU");
  });
});
