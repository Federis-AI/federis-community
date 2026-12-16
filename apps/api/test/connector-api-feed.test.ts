/**
 * API feed Data Connectors (AML, helpline, ticketing, incident) against a
 * real local HTTP server: how they authenticate, which requests they make,
 * how they page, and what Test Connection reports.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DataConnector } from "@federis/contracts";

import { checkConnectorConnectivity } from "../src/infrastructure/connector-connectivity.js";
import { syncConnector } from "../src/infrastructure/connector-sync.js";

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };

describe("API feed connectors", () => {
  const seen: Seen[] = [];
  let server: Server;
  let base = "";

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        seen.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
        const url = new URL(request.url ?? "/", "http://local");
        const json = (status: number, value: unknown) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(value));
        };
        switch (url.pathname) {
          case "/cases":
            return request.headers["x-api-key"] === "k-123" || request.headers.authorization === "Bearer t-123"
              ? json(200, { data: [{ id: "C1", status: "open" }, { id: "C2", status: "closed" }] })
              : json(401, { error: "unauthorized" });
          case "/search":
            return request.method === "POST" ? json(200, { results: [{ id: JSON.parse(body || "{}").status ?? "none" }] }) : json(405, {});
          case "/linked":
            return url.searchParams.get("page") === "2"
              ? json(200, { items: [{ id: "L2" }] })
              : json(200, { items: [{ id: "L1" }], next: "/linked?page=2" });
          case "/cursor":
            return url.searchParams.get("cursor") === "abc"
              ? json(200, { items: [{ id: "K2" }] })
              : json(200, { items: [{ id: "K1" }], nextCursor: "abc" });
          case "/elsewhere":
            return json(200, { items: [{ id: "E1" }], next: "https://other.example/steal" });
          case "/broken":
            return url.searchParams.get("page") === "2" ? json(500, {}) : json(200, { items: [{ id: "B1" }], next: "/broken?page=2" });
          case "/nested":
            return json(200, { payload: { cases: [{ id: "N1" }, { id: "N2" }, { id: "N3" }] } });
          default:
            return json(404, {});
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const connector = (config: Record<string, unknown>): DataConnector =>
    ({
      id: "conn-api",
      name: "AML Cases",
      type: "aml",
      config,
      status: "ACTIVE",
      approvalStatus: "APPROVED",
      tenant: "tenant-a",
      purpose: "aml",
      retention: "7 Years",
      sourceOwner: "cco",
      registeredBy: "maker",
      registeredAt: "2026-10-05T00:00:00.000Z",
      approvalHistory: []
    }) as unknown as DataConnector;

  const recordIds = (documents: Array<{ body: string }>) => documents.map((doc) => JSON.parse(doc.body).id);

  it("sends an API key in its own header, and a token as Bearer", async () => {
    const apiKey = await syncConnector(connector({ endpoint: `${base}/cases`, authType: "API Key", authToken: "k-123" }));
    expect(apiKey.success).toBe(true);
    expect(recordIds(apiKey.documents)).toEqual(["C1", "C2"]);
    const bearer = await syncConnector(connector({ endpoint: `${base}/cases`, authType: "Bearer Token", authToken: "t-123" }));
    expect(bearer.recordsIndexed).toBe(2);
  });

  it("reports wrong credentials or a wrong path as a failed connection test", async () => {
    const wrongKey = await checkConnectorConnectivity("aml", { endpoint: `${base}/cases`, authType: "API Key", authToken: "nope" });
    expect(wrongKey).toMatchObject({ success: false });
    expect(wrongKey.message).toMatch(/rejected the credentials/u);
    const wrongPath = await checkConnectorConnectivity("aml", { endpoint: `${base}/missing`, authType: "None" });
    expect(wrongPath.message).toMatch(/no such endpoint/u);
    expect(await checkConnectorConnectivity("aml", { endpoint: `${base}/cases`, authType: "API Key", authToken: "k-123" })).toMatchObject({ success: true });
  });

  it("reads a search-style feed with POST and its JSON body, and never writes with PUT/PATCH", async () => {
    const result = await syncConnector(connector({ endpoint: `${base}/search`, method: "POST", requestBody: '{"status":"open"}' }));
    expect(recordIds(result.documents)).toEqual(["open"]);
    const put = await syncConnector(connector({ endpoint: `${base}/search`, method: "PUT" }));
    expect(put).toMatchObject({ success: false });
    expect(seen.some((request) => request.method === "PUT")).toBe(false);
  });

  it("follows next-page links and, with a cursor parameter, cursors", async () => {
    expect(recordIds((await syncConnector(connector({ endpoint: `${base}/linked` }))).documents)).toEqual(["L1", "L2"]);
    const withoutParam = await syncConnector(connector({ endpoint: `${base}/cursor` }));
    expect(recordIds(withoutParam.documents)).toEqual(["K1"]);
    expect(withoutParam.message).toMatch(/cursor parameter/u);
    expect(recordIds((await syncConnector(connector({ endpoint: `${base}/cursor`, cursorParam: "cursor" }))).documents)).toEqual(["K1", "K2"]);
  });

  it("never follows a next link to another host (the credentials would go with it)", async () => {
    const result = await syncConnector(connector({ endpoint: `${base}/elsewhere`, authType: "Bearer Token", authToken: "t-123" }));
    expect(recordIds(result.documents)).toEqual(["E1"]);
  });

  it("fails rather than replacing the indexed copy when a later page fails", async () => {
    const result = await syncConnector(connector({ endpoint: `${base}/broken` }));
    expect(result).toMatchObject({ success: false, documents: [] });
    expect(result.message).toMatch(/Stopped at page 2/u);
  });

  it("reads records from a nested path", async () => {
    const result = await syncConnector(connector({ endpoint: `${base}/nested`, recordsPath: "payload.cases" }));
    expect(recordIds(result.documents)).toEqual(["N1", "N2", "N3"]);
  });

  it("calls nothing the egress policy blocks", async () => {
    const before = seen.length;
    const blocked = { checkUrl: () => ({ allowed: false, reason: "denylisted host" }) };
    expect(await syncConnector(connector({ endpoint: `${base}/cases` }), blocked)).toMatchObject({ success: false });
    expect((await checkConnectorConnectivity("aml", { endpoint: `${base}/cases` }, blocked)).message).toMatch(/egress policy/u);
    expect(seen.length).toBe(before);
  });
});
