import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// Real end-to-end coverage for the reachability hard-block on
// PUT /api/admin/models/:modelId (the "Register Model" direct catalog-
// write path) — real, confirmed-live gap this closes: an
// external_openai/external_anthropic/bedrock model could previously be
// registered with a typo'd or genuinely offline endpointUrl and zero
// reachability check at all.
describe("PUT /api/admin/models/:modelId — external endpoint reachability hard-block", () => {
  let app: ReturnType<typeof createApp>;
  let stateDir: string;
  let reachableServer: Server;
  let reachableUrl: string;

  beforeEach(async () => {
    stateDir = mkdtempSync(join(tmpdir(), "federis-endpoint-reachability-"));
    app = createApp({
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_ADMIN_MODEL_CATALOG_PATH: join(stateDir, "approved-models.json")
      }
    });
    reachableServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => reachableServer.listen(0, "127.0.0.1", resolve));
    const { port } = reachableServer.address() as AddressInfo;
    reachableUrl = `http://127.0.0.1:${port}/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21`;
  });

  afterEach(async () => {
    await app.close();
    await new Promise<void>((resolve) => reachableServer.close(() => resolve()));
  });

  const basePayload = (endpointUrl: string) => ({
    displayName: "Reachability Test Model",
    status: "APPROVED" as const,
    runtimeTarget: "external_openai" as const,
    providerModelId: "gpt-4o",
    endpointUrl,
    tensorParallelSize: 1,
    pipelineParallelSize: 1,
    minClearance: "PUBLIC" as const,
    approvedBy: "Policy Admin",
    mrmf: {
      lifecycleState: "ACTIVE" as const,
      riskTier: "MEDIUM" as const,
      materiality: "MEDIUM" as const,
      complexity: "MEDIUM" as const,
      autonomy: "LOW" as const,
      businessOwner: "Federis Internal Platform",
      killSwitchEnabled: true
    }
  });

  it("refuses to register a new model with an unreachable endpointUrl", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/models/federis-unreachable-endpoint",
      payload: basePayload("http://127.0.0.1:1/nonexistent")
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("ENDPOINT_UNREACHABLE");

    const catalog = await app.inject({ method: "GET", url: "/api/admin/models" });
    const record = catalog.json().catalog.models.find((m: { id: string }) => m.id === "federis-unreachable-endpoint");
    expect(record).toBeUndefined();
  });

  it("registers a new model with a real, reachable endpointUrl", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/admin/models/federis-reachable-endpoint",
      payload: basePayload(reachableUrl)
    });
    expect(res.statusCode).toBe(200);
    const catalog = await app.inject({ method: "GET", url: "/api/admin/models" });
    const record = catalog.json().catalog.models.find((m: { id: string }) => m.id === "federis-reachable-endpoint");
    expect(record?.endpointUrl).toBe(reachableUrl);
  });

  it("does not re-check reachability on an unrelated edit to an already-registered model (endpointUrl unchanged)", async () => {
    const create = await app.inject({
      method: "PUT",
      url: "/api/admin/models/federis-already-registered",
      payload: basePayload(reachableUrl)
    });
    expect(create.statusCode).toBe(200);

    // Server goes offline — a real edit to an unrelated field (notes) must
    // not get blocked just because the (untouched) endpoint happens to be
    // unreachable at this exact moment.
    await new Promise<void>((resolve) => reachableServer.close(() => resolve()));

    const edited = await app.inject({
      method: "PUT",
      url: "/api/admin/models/federis-already-registered",
      payload: { ...basePayload(reachableUrl), notes: ["Edited after the endpoint went offline."] }
    });
    expect(edited.statusCode).toBe(200);
  });

  it("re-checks reachability when endpointUrl is actually changed on an existing model", async () => {
    const create = await app.inject({
      method: "PUT",
      url: "/api/admin/models/federis-endpoint-swap",
      payload: basePayload(reachableUrl)
    });
    expect(create.statusCode).toBe(200);

    const edited = await app.inject({
      method: "PUT",
      url: "/api/admin/models/federis-endpoint-swap",
      payload: basePayload("http://127.0.0.1:1/nonexistent")
    });
    expect(edited.statusCode).toBe(400);
    expect(edited.json().error).toBe("ENDPOINT_UNREACHABLE");
  });
});
