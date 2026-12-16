import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// POST /api/admin/policy-sandbox/{validate,evaluate} compiles a Rego policy in
// OPA under a package of its own, evaluates it against an input, and removes
// it again. The policy never loads under the package it declares, so it cannot
// replace a live policy.

type Call = { method: string; url: string; body: string };
let opa: Server;
let calls: Call[] = [];
let app: ReturnType<typeof createApp>;
const admin = { authorization: "Bearer local-token-platform-admin" };
const analyst = { authorization: "Bearer local-token-analyst" };
const rego = 'package platform.sovereignty\n\ndefault allow = false\nallow {\n  input.action == "query"\n}\n';

const post = (path: string, payload: object, headers = admin) => app.inject({ method: "POST", url: `/api/admin/policy-sandbox/${path}`, headers, payload });

beforeAll(async () => {
  opa = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      // Only the sandbox's own traffic: the API also talks to OPA on its own.
      if ((request.url ?? "").includes("sandbox")) calls.push({ method: request.method ?? "", url: request.url ?? "", body });
      const json = (status: number, value: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (request.method === "PUT" && body.includes("syntax error here")) {
        return json(400, { code: "invalid_parameter", message: "error(s) occurred while compiling module(s)", errors: [{ code: "rego_parse_error", message: "unexpected ident token", location: { row: 3, col: 1 } }] });
      }
      if (request.method === "PUT") return json(200, {});
      if (request.method === "POST") return json(200, { result: { allow: JSON.parse(body).input.action === "query" } });
      if (request.method === "DELETE") return json(200, {});
      json(404, {});
    });
  });
  await new Promise<void>((resolve) => opa.listen(0, "127.0.0.1", resolve));
  app = createApp({
    config: {
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
      FEDERIS_AUTH_MODE: "disabled",
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
      FEDERIS_OPA_URL: `http://127.0.0.1:${(opa.address() as AddressInfo).port}`
    }
  });
});
afterAll(async () => {
  await app.close();
  await new Promise((resolve) => opa.close(resolve));
});

describe("policy sandbox", () => {
  it("validates a policy by compiling it in OPA, and removes it again", async () => {
    calls = [];
    const body = (await post("validate", { rego })).json();
    expect(body).toMatchObject({ valid: true, errors: [] });
    expect(calls.map((c) => c.method)).toEqual(["PUT", "DELETE"]);
  });

  it("loads the policy under a package of its own, never the one it declares", async () => {
    calls = [];
    await post("validate", { rego });
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.url).toMatch(/^\/v1\/policies\/federis-sandbox-/);
    expect(put.body).toMatch(/^package federis_sandbox\.s[0-9a-f]+/);
    expect(put.body).not.toContain("platform.sovereignty");
    expect(put.body).toContain("default allow = false");
  });

  it("returns OPA's own compile errors with their line", async () => {
    const body = (await post("validate", { rego: "package platform.sovereignty\n\nsyntax error here\n" })).json();
    expect(body.valid).toBe(false);
    expect(body.errors[0]).toMatchObject({ message: "unexpected ident token", row: 3, col: 1 });
  });

  it("answers invalid, without asking OPA, for a policy with no package", async () => {
    calls = [];
    const body = (await post("validate", { rego: "allow { true }" })).json();
    expect(body.valid).toBe(false);
    expect(body.errors[0].message).toContain("package");
    expect(calls).toHaveLength(0);
  });

  it("evaluates the policy against the input OPA is given, and removes the policy", async () => {
    calls = [];
    const allowed = (await post("evaluate", { rego, input: { action: "query" } })).json();
    expect(allowed).toMatchObject({ valid: true, result: { allow: true }, decision: "ALLOW" });
    expect(calls.map((c) => c.method)).toEqual(["PUT", "POST", "DELETE"]);
    expect(JSON.parse(calls[1]!.body)).toEqual({ input: { action: "query" } });
    const denied = (await post("evaluate", { rego, input: { action: "other" } })).json();
    expect(denied).toMatchObject({ result: { allow: false }, decision: "DENY" });
  });

  it("returns the errors, and evaluates nothing, for a policy OPA will not compile", async () => {
    calls = [];
    const body = (await post("evaluate", { rego: "package platform.sovereignty\n\nsyntax error here\n", input: {} })).json();
    expect(body.valid).toBe(false);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("rejects an input that is not a JSON object", async () => {
    expect((await post("evaluate", { rego, input: "text" })).statusCode).toBe(400);
  });

  it("refuses a caller who is not a platform admin", async () => {
    expect((await post("validate", { rego }, analyst)).statusCode).toBe(403);
  });

  it("answers 503 when OPA cannot be reached", async () => {
    const down = createApp({
      config: {
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
        FEDERIS_AUTH_MODE: "disabled",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true",
        FEDERIS_OPA_URL: "http://127.0.0.1:9"
      }
    });
    const response = await down.inject({ method: "POST", url: "/api/admin/policy-sandbox/validate", headers: admin, payload: { rego } });
    await down.close();
    expect(response.statusCode).toBe(503);
  });
});
