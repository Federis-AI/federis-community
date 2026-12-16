import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// POST /api/admin/config/test checks the endpoints this deployment is
// configured with, from the API, and reports what each one answered. It never
// takes an address from the caller.

let upstream: Server;
let base = "";
let app: ReturnType<typeof createApp>;
const admin = { authorization: "Bearer local-token-platform-admin" };
const analyst = { authorization: "Bearer local-token-analyst" };
const test = async (target: unknown, headers = admin) =>
  app.inject({ method: "POST", url: "/api/admin/config/test", headers, payload: { target } });

beforeAll(async () => {
  upstream = createServer((request, response) => {
    const url = request.url ?? "";
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (url === "/realms/federis/.well-known/openid-configuration") return json(200, { issuer: `${base}/realms/federis` });
    if (url === "/realms/federis/protocol/openid-connect/certs") return json(200, { keys: [{ kid: "k1" }] });
    if (url === "/health") return json(200, {});
    if (url === "/v1/policies") return json(200, { result: [{ id: "policies/control-plane.rego", ast: { package: { path: [{ value: "data" }, { value: "federis" }, { value: "control_plane" }] } } }] });
    if (url === "/v2/health/ready") return json(503, {});
    if (url === "/readyz") return json(200, {});
    json(404, {});
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  app = createApp({
    config: {
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
      FEDERIS_AUTH_MODE: "disabled",
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
      FEDERIS_KEYCLOAK_ISSUER: `${base}/realms/federis`,
      FEDERIS_KEYCLOAK_JWKS_URL: `${base}/realms/federis/protocol/openid-connect/certs`,
      FEDERIS_OPA_URL: base,
      FEDERIS_VLLM_RUNTIME_URL: base,
      FEDERIS_TRITON_RUNTIME_URL: base,
      FEDERIS_QDRANT_URL: base
    }
  });
});
afterAll(async () => {
  await app.close();
  await new Promise((resolve) => upstream.close(resolve));
});

describe("POST /api/admin/config/test", () => {
  it("checks the identity provider's discovery document and signing keys", async () => {
    const body = (await test("identity")).json();
    expect(body).toMatchObject({ target: "identity", ok: true });
    expect(body.checks.map((c: { name: string; status: string }) => [c.name, c.status])).toEqual([
      ["Issuer discovery", "PASS"],
      ["Signing keys (JWKS)", "PASS"]
    ]);
  });

  it("checks that OPA is healthy and has the configured decision path's policy loaded", async () => {
    const body = (await test("policy")).json();
    expect(body.ok).toBe(true);
    expect(body.checks.map((c: { name: string; status: string }) => [c.name, c.status])).toContainEqual(["OPA health", "PASS"]);
    expect(body.checks.map((c: { name: string; status: string }) => [c.name, c.status])).toContainEqual(["OPA policy loaded", "PASS"]);
  });

  it("fails the policy check when no loaded policy declares the decision path's package", async () => {
    const other = createApp({
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_OPA_URL: base,
        FEDERIS_OPA_POLICY_PATH: "/v1/data/other/package/decision"
      }
    });
    const body = (await other.inject({ method: "POST", url: "/api/admin/config/test", headers: admin, payload: { target: "policy" } })).json();
    await other.close();
    expect(body.ok).toBe(false);
    const loaded = body.checks.find((c: { name: string }) => c.name === "OPA policy loaded");
    expect(loaded).toMatchObject({ status: "FAIL" });
    expect(loaded.message).toContain("other.package");
  });

  it("fails the target when one endpoint answers unhealthy, and says which", async () => {
    const body = (await test("inference")).json();
    expect(body.ok).toBe(false);
    const triton = body.checks.find((c: { name: string }) => c.name === "Triton runtime");
    expect(triton).toMatchObject({ status: "FAIL" });
    expect(triton.message).toContain("503");
    expect(body.checks.find((c: { name: string }) => c.name === "vLLM runtime")).toMatchObject({ status: "PASS" });
  });

  it("fails an endpoint nothing listens on, with a bounded wait", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const lonely = createApp({
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_VLLM_RUNTIME_URL: `http://127.0.0.1:${port}`
      }
    });
    const started = Date.now();
    const body = (await lonely.inject({ method: "POST", url: "/api/admin/config/test", headers: admin, payload: { target: "inference" } })).json();
    await lonely.close();
    expect(Date.now() - started).toBeLessThan(6000);
    expect(body.ok).toBe(false);
    expect(body.checks.find((c: { name: string }) => c.name === "vLLM runtime")).toMatchObject({ status: "FAIL" });
  });

  it("skips what this deployment does not configure, and does not call that a pass", async () => {
    const body = (await test("telemetry")).json();
    for (const check of body.checks) expect(["SKIPPED", "PASS", "FAIL"]).toContain(check.status);
    const skipped = body.checks.filter((c: { status: string }) => c.status === "SKIPPED");
    expect(skipped.length).toBeGreaterThan(0);
    expect(skipped[0].message.length).toBeGreaterThan(0);
  });

  it("never takes an address from the caller", async () => {
    const response = await app.inject({ method: "POST", url: "/api/admin/config/test", headers: admin, payload: { target: "policy", url: "http://169.254.169.254/" } });
    expect(response.statusCode).toBe(200);
    expect(JSON.stringify(response.json())).not.toContain("169.254.169.254");
  });

  it("rejects an unknown target", async () => {
    expect((await test("everything")).statusCode).toBe(400);
  });

  it("refuses a caller without the platform roles", async () => {
    expect((await test("identity", analyst)).statusCode).toBe(403);
  });
});
