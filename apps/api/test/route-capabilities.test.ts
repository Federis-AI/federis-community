import Fastify from "fastify";
import { describe, expect, it } from "vitest";

import { requireRole } from "../src/middleware/require-role.js";
import { requireRoles } from "../src/routes/access-control.js";
import { RouteCapabilities } from "../src/routes/route-capabilities.js";

// The console shows an action only when its route is in the caller's
// capability list, built from the same role gates the routes enforce.

describe("route capabilities", () => {
  const build = async () => {
    const app = Fastify();
    const capabilities = new RouteCapabilities();
    app.addHook("onRoute", capabilities.observe);
    app.post("/api/models/:modelId/governance/board-appetite", { preHandler: requireRoles(["RMCB_ADMIN"], "board") }, async () => ({}));
    app.post("/api/models/:modelId/governance/evidence", { preHandler: [requireRoles(["PLATFORM_ADMIN", "COMPLIANCE"], "evidence")] }, async () => ({}));
    app.get("/api/models/:modelId/governance/evidence", { preHandler: requireRoles(["AUDITOR"], "read") }, async () => ({}));
    app.post("/api/open", async () => ({}));
    await app.ready();
    return capabilities;
  };

  it("lists each gated state-changing route the roles pass, and nothing else", async () => {
    const capabilities = await build();
    expect(capabilities.allowed(["PLATFORM_ADMIN"])).toEqual(["POST /api/models/:modelId/governance/evidence"]);
    expect(capabilities.allowed(["rmcb-admin"])).toEqual(["POST /api/models/:modelId/governance/board-appetite"]);
    // Reads and ungated routes are not capabilities; an unknown role gets none.
    expect(capabilities.allowed(["AUDITOR"])).toEqual([]);
    expect(capabilities.allowed(["SOMEONE"])).toEqual([]);
  });

  it("lists a route gated by exact role names for exactly those names, never their aliases", async () => {
    const app = Fastify();
    const capabilities = new RouteCapabilities();
    app.addHook("onRoute", capabilities.observe);
    app.post("/api/deploy/:id", { preHandler: requireRole(app, "DEVOPS") }, async () => ({}));
    app.post("/api/request", { preHandler: [requireRole(app, "ANALYST_L2", "end-user"), requireRoles(["DEVELOPER"], "dev")] }, async () => ({}));
    await app.ready();
    expect(capabilities.allowed(["devops"])).toEqual(["POST /api/deploy/:id"]);
    // OPERATOR aliases DEVOPS in requireRoles, but this gate names DEVOPS only.
    expect(capabilities.allowed(["OPERATOR"])).toEqual([]);
    expect(capabilities.allowed(["END_USER"])).toEqual([]);
    // Every gate on the route must admit the caller.
    expect(capabilities.allowed(["END_USER", "DEVELOPER"])).toEqual(["POST /api/request"]);
    expect(capabilities.allowed(["SOMEONE"])).toEqual([]);
  });
});
