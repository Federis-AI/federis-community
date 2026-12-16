import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import type { ApprovedModelUpsertInput } from "../src/infrastructure/admin-registry.js";

// /v1/embeddings for a deployed catalog embedding model (Model Factory's
// bge-m3, say) is answered by that model, at its own endpoint and served name
// — it used to go to the platform's configured embedding provider while the
// response named the requested model.
describe("/v1/embeddings for a deployed catalog embedding model", () => {
  let server: Server;
  let base: string;
  const received: Array<{ path: string; body: { model?: string; input?: string[] } }> = [];

  beforeEach(async () => {
    received.length = 0;
    server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => (raw += chunk));
      request.on("end", () => {
        const body = JSON.parse(raw || "{}") as { model?: string; input?: string[] };
        received.push({ path: request.url ?? "", body });
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ object: "list", data: (body.input ?? []).map((_, index) => ({ object: "embedding", index, embedding: Array.from({ length: 1024 }, () => 0.01) })) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => new Promise<void>((resolve) => server.close(() => resolve())));

  it("calls the model's own /embeddings under its served name, and leaves other names on the configured provider", async () => {
    const app = createApp({
      config: { FEDERIS_CONTROL_PLANE_STORE_MODE: "file", FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true", FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local" }
    });
    try {
      await app.ready();
      const existing = (await app.platform.adminRegistry.getModelCatalog()).models[0]!;
      await app.platform.adminRegistry.upsertModel({
        ...(existing as unknown as ApprovedModelUpsertInput),
        id: "federis-bge-m3",
        providerModelId: "BAAI/bge-m3",
        runtimeTarget: "vllm",
        task: "embed",
        endpointUrl: `${base}/v1`
      });

      const response = await app.inject({
        method: "POST",
        url: "/v1/embeddings",
        payload: { model: "federis-bge-m3", user: "analyst_l2_india", input: ["daily cash limit", "ATM limit"] }
      });
      expect(response.statusCode, response.body).toBe(200);
      expect((response.json() as { data: Array<{ embedding: number[] }> }).data[0]!.embedding).toHaveLength(1024);
      expect(received).toEqual([{ path: "/v1/embeddings", body: { input: ["daily cash limit", "ATM limit"], model: "federis-bge-m3" } }]);

      const other = await app.inject({
        method: "POST",
        url: "/v1/embeddings",
        payload: { model: "federis-embedding-local", user: "analyst_l2_india", input: ["secure AI control plane"] }
      });
      expect(other.statusCode).toBe(200);
      expect((other.json() as { data: Array<{ embedding: number[] }> }).data[0]!.embedding).toHaveLength(384);
      expect(received).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});
