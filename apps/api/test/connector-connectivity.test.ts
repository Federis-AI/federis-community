import { createServer, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { checkConnectorConnectivity } from "../src/infrastructure/connector-connectivity.js";

// Regression coverage for the real (non-fake) connectivity checks behind
// checkConnectorHealth / POST /api/admin/connectors/test-connection. Live
// verification against real Postgres/MinIO already confirmed the same code
// paths against genuine external services; these tests pin the behavior
// with lightweight in-process fixtures so they run in CI without Docker.
describe("checkConnectorConnectivity", () => {
  let httpServer: HttpServer;
  let httpPort: number;
  let tcpServer: TcpServer;
  let tcpPort: number;

  beforeAll(async () => {
    httpServer = createServer((request, response) => {
      if (request.url === "/fail") {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "down" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    httpPort = (httpServer.address() as { port: number }).port;

    tcpServer = createTcpServer((socket) => socket.end());
    await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
    tcpPort = (tcpServer.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => httpServer.close(resolve));
    await new Promise((resolve) => tcpServer.close(resolve));
  });

  describe("relational DB types (core_banking, data_warehouse)", () => {
    it("fails with a clear message when required fields are missing", async () => {
      const result = await checkConnectorConnectivity("core_banking", {});
      expect(result.success).toBe(false);
      expect(result.message).toContain("host, database");
    });

    it("fails honestly against an unreachable host instead of faking a pass", async () => {
      const result = await checkConnectorConnectivity("data_warehouse", {
        host: "127.0.0.1",
        port: 1, // reserved, nothing listens here
        database: "whatever"
      });
      expect(result.success).toBe(false);
    }, 10_000);
  });

  describe("API/feed types (aml, helpline_case, ticketing_case, incident_management)", () => {
    it("fails when endpoint is missing", async () => {
      const result = await checkConnectorConnectivity("aml", {});
      expect(result.success).toBe(false);
      expect(result.message).toContain("endpoint");
    });

    it("succeeds against a real reachable HTTP endpoint", async () => {
      const result = await checkConnectorConnectivity("helpline_case", {
        endpoint: `http://127.0.0.1:${httpPort}/ok`
      });
      expect(result.success).toBe(true);
    });

    it("treats HTTP 5xx as a failure, not a pass", async () => {
      const result = await checkConnectorConnectivity("ticketing_case", {
        endpoint: `http://127.0.0.1:${httpPort}/fail`
      });
      expect(result.success).toBe(false);
    });

    it("sends a bearer auth header when configured", async () => {
      let receivedAuth: string | undefined;
      const server = createServer((request, response) => {
        receivedAuth = request.headers.authorization;
        response.writeHead(200).end("{}");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      try {
        const result = await checkConnectorConnectivity("incident_management", {
          endpoint: `http://127.0.0.1:${port}/`,
          authType: "bearer",
          authToken: "secret-token-123"
        });
        expect(result.success).toBe(true);
        expect(receivedAuth).toBe("Bearer secret-token-123");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe("object storage types (document_store, policy_repo)", () => {
    it("fails when bucket is missing", async () => {
      const result = await checkConnectorConnectivity("document_store", { provider: "AWS S3" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("bucket");
    });

    it("reports unsupported providers honestly instead of faking a pass", async () => {
      const result = await checkConnectorConnectivity("policy_repo", {
        provider: "Google Cloud Storage",
        bucket: "whatever"
      });
      expect(result.success).toBe(false);
      expect(result.message).toContain("isn't implemented");
    });

    it("fails against an S3-compatible endpoint with no server behind it", async () => {
      const result = await checkConnectorConnectivity("document_store", {
        provider: "Local MinIO",
        bucket: "some-bucket",
        endpoint: "http://127.0.0.1:1", // reserved, nothing listens here
        accessKeyId: "x",
        secretAccessKey: "y"
      });
      expect(result.success).toBe(false);
    }, 10_000);
  });

  describe("relational DB types with dbEngine=mongodb (core_banking, data_warehouse)", () => {
    it("fails with a clear message when required fields are missing", async () => {
      const result = await checkConnectorConnectivity("core_banking", { dbEngine: "mongodb" });
      expect(result.success).toBe(false);
      expect(result.message).toContain("connectionString, or host");
    });

    it("fails honestly against an unreachable host instead of faking a pass", async () => {
      const result = await checkConnectorConnectivity("data_warehouse", {
        dbEngine: "mongodb",
        host: "127.0.0.1",
        port: 1, // reserved, nothing listens here
        database: "whatever"
      });
      expect(result.success).toBe(false);
      expect(result.message).toContain("MongoDB");
    }, 15_000);

    it("fails honestly against an unreachable mongodb:// connection string", async () => {
      const result = await checkConnectorConnectivity("core_banking", {
        dbEngine: "mongodb",
        connectionString: "mongodb://127.0.0.1:1/whatever"
      });
      expect(result.success).toBe(false);
    }, 15_000);
  });

  describe("generic types (geospatial, isr_radar, partner_intel, emergency_resource, public_source_monitor)", () => {
    it("fails when connectionString is missing", async () => {
      const result = await checkConnectorConnectivity("geospatial", {});
      expect(result.success).toBe(false);
      expect(result.message).toContain("connectionString");
    });

    it("dispatches http(s) connection strings to a real HTTP check", async () => {
      const result = await checkConnectorConnectivity("isr_radar", {
        connectionString: `http://127.0.0.1:${httpPort}/ok`
      });
      expect(result.success).toBe(true);
    });

    it("dispatches raw host:port connection strings to a real TCP probe", async () => {
      const ok = await checkConnectorConnectivity("emergency_resource", {
        connectionString: `tcp://127.0.0.1:${tcpPort}`
      });
      expect(ok.success).toBe(true);

      const closed = await checkConnectorConnectivity("public_source_monitor", {
        connectionString: "tcp://127.0.0.1:1"
      });
      expect(closed.success).toBe(false);
    }, 10_000);

    it("dispatches mongodb:// connection strings to a real Mongo check", async () => {
      const result = await checkConnectorConnectivity("geospatial", {
        connectionString: "mongodb://127.0.0.1:1/whatever"
      });
      expect(result.success).toBe(false);
      expect(result.message).toContain("MongoDB");
    }, 15_000);
  });
});
