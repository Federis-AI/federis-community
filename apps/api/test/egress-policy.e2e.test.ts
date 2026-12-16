import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// The egress URL policy routes: mode, rules, and the URL check. A rule
// records who added it from the signed-in caller, never from the body.

let app: ReturnType<typeof createApp>;
const admin = { authorization: "Bearer local-token-platform-admin" };
const analyst = { authorization: "Bearer local-token-analyst" };
const call = (method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: object, headers = admin) =>
  app.inject({ method, url, headers, ...(payload ? { payload } : {}) });

beforeAll(() => {
  app = createApp({
    config: {
      FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
      FEDERIS_AUTH_MODE: "disabled",
      FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
      FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
    }
  });
});
afterAll(async () => {
  await app.close();
});

describe("egress policy", () => {
  it("records the signed-in caller as who added a rule, whatever the body says", async () => {
    const session = (await call("GET", "/api/auth/session")).json();
    const added = await call("POST", "/api/admin/egress/rules", { pattern: "api.example.com", action: "DENY", reason: "External API", addedBy: "someone-else" });
    expect(added.statusCode).toBe(201);
    expect(added.json().addedBy).toBe(session.userId);
    expect(added.json().addedBy).not.toBe("someone-else");
  });

  it("adds a rule without being told who adds it", async () => {
    expect((await call("POST", "/api/admin/egress/rules", { pattern: "b.example.com", action: "ALLOW", reason: "Needed" })).statusCode).toBe(201);
  });

  it("changes mode, and the URL check follows the rules", async () => {
    await call("PUT", "/api/admin/egress/policy", { mode: "denylist" });
    expect((await call("GET", "/api/admin/egress/policy")).json().mode).toBe("denylist");
    const blocked = (await call("POST", "/api/admin/egress/check", { url: "https://api.example.com/v1" })).json();
    expect(blocked).toMatchObject({ allowed: false });
    expect(blocked.reason).toContain("External API");
  });

  it("removes a rule, and answers 404 for one that is gone", async () => {
    const rule = (await call("POST", "/api/admin/egress/rules", { pattern: "gone.example.com", action: "DENY", reason: "Temp" })).json();
    expect((await call("DELETE", `/api/admin/egress/rules/${rule.id}`)).statusCode).toBe(204);
    expect((await call("DELETE", `/api/admin/egress/rules/${rule.id}`)).statusCode).toBe(404);
  });

  it("rejects a rule with no pattern or reason, and an unknown mode", async () => {
    expect((await call("POST", "/api/admin/egress/rules", { pattern: "", action: "DENY", reason: "x" })).statusCode).toBe(400);
    expect((await call("POST", "/api/admin/egress/rules", { pattern: "x.com", action: "DENY" })).statusCode).toBe(400);
    expect((await call("PUT", "/api/admin/egress/policy", { mode: "open" })).statusCode).toBe(400);
  });

  it("refuses a caller who is not a platform admin", async () => {
    expect((await call("GET", "/api/admin/egress/policy", undefined, analyst)).statusCode).toBe(403);
    expect((await call("POST", "/api/admin/egress/rules", { pattern: "x.com", action: "DENY", reason: "x" }, analyst)).statusCode).toBe(403);
  });
});
