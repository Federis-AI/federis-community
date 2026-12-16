import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// POST /api/admin/component-statuses/:componentId/probe runs a real health
// check against the dependency behind the component, and the status it stores
// is the result: pass verifies, fail or timeout makes it unavailable, and a
// component with no live probe is left as it was and says so.

const config = {
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
  FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
  FEDERIS_AUTH_MODE: "disabled",
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
};

let app: ReturnType<typeof createApp>;
const admin = { authorization: "Bearer local-token-platform-admin" };
const analyst = { authorization: "Bearer local-token-analyst" };

const probe = async (componentId: string, headers = admin) =>
  app.inject({ method: "POST", url: `/api/admin/component-statuses/${encodeURIComponent(componentId)}/probe`, headers });
const list = async () =>
  (await app.inject({ method: "GET", url: "/api/admin/component-statuses", headers: admin })).json();

beforeAll(async () => {
  app = createApp({ config });
  app.serviceHealth.register("policyEngine", async () => {}, 500);
  app.serviceHealth.register("retrievalEngine", async () => {
    throw new Error("Retrieval health returned 503");
  }, 500);
  app.serviceHealth.register("identityProvider", () => new Promise<void>(() => {}), 100);
  for (const id of ["comp:opa-sidecar", "comp:opensearch", "comp:keycloak", "comp:redis-cache"]) {
    await app.platform.adminRegistry.updateComponentStatus(id, "CONFIGURED", "Registered");
  }
});
afterAll(async () => {
  await app.close();
});

describe("component status probes", () => {
  it("verifies a component whose live check passes, and records the check", async () => {
    const response = await probe("comp:opa-sidecar");
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ componentId: "comp:opa-sidecar", previousStatus: "CONFIGURED", currentStatus: "VERIFIED", probed: true });
    expect(body.checks).toHaveLength(1);
    expect(body.checks[0]).toMatchObject({ checkType: "CONNECTIVITY", status: "PASS" });
    expect(typeof body.checks[0].durationMs).toBe("number");
    const stored = (await list()).components.find((c: { componentId: string }) => c.componentId === "comp:opa-sidecar");
    expect(stored).toMatchObject({ status: "VERIFIED", probeable: true });
    expect(stored.lastVerifiedAt).toBeTruthy();
  });

  it("marks a component unavailable when its live check fails, with the cause", async () => {
    const body = (await probe("comp:opensearch")).json();
    expect(body).toMatchObject({ currentStatus: "UNAVAILABLE", probed: true });
    expect(body.checks[0]).toMatchObject({ status: "FAIL" });
    expect(body.checks[0].message).toContain("Retrieval health returned 503");
  });

  it("fails closed when the live check does not answer in time", async () => {
    const started = Date.now();
    const body = (await probe("comp:keycloak")).json();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(body).toMatchObject({ currentStatus: "UNAVAILABLE", probed: true });
    expect(body.checks[0]).toMatchObject({ status: "FAIL" });
    expect(body.checks[0].message.toLowerCase()).toContain("timed out");
  });

  it("leaves a component with no live probe as it was, and says so", async () => {
    const body = (await probe("comp:redis-cache")).json();
    expect(body).toMatchObject({ previousStatus: "CONFIGURED", currentStatus: "CONFIGURED", probed: false });
    expect(body.checks[0]).toMatchObject({ status: "SKIPPED" });
    const stored = (await list()).components.find((c: { componentId: string }) => c.componentId === "comp:redis-cache");
    expect(stored).toMatchObject({ status: "CONFIGURED", probeable: false });
  });

  it("never checks a data connector against a platform dependency that shares a word with its id", async () => {
    await app.platform.adminRegistry.updateComponentStatus("conn-bank-policy-repo", "CONFIGURED", "Registered");
    const body = (await probe("conn-bank-policy-repo")).json();
    expect(body).toMatchObject({ currentStatus: "CONFIGURED", probed: false });
    expect(body.checks[0]).toMatchObject({ status: "SKIPPED" });
  });

  it("does not turn an unprobed component's status into a pass", async () => {
    const before = (await list()).components.find((c: { componentId: string }) => c.componentId === "comp:redis-cache");
    await probe("comp:redis-cache");
    const after = (await list()).components.find((c: { componentId: string }) => c.componentId === "comp:redis-cache");
    expect(after.status).toBe(before.status);
    expect(after.lastVerifiedAt ?? null).toBe(before.lastVerifiedAt ?? null);
  });

  it("answers 404 for a component that does not exist", async () => {
    expect((await probe("no-such-component")).statusCode).toBe(404);
  });

  it("refuses a caller without the operations mutation roles", async () => {
    expect((await probe("comp:opa-sidecar", analyst)).statusCode).toBe(403);
  });

  it("counts every status in the list summary", async () => {
    const { components, summary } = await list();
    expect(summary.total).toBe(components.length);
    expect(summary.verified).toBe(components.filter((c: { status: string }) => c.status === "VERIFIED").length);
    expect(summary.unavailable).toBe(components.filter((c: { status: string }) => c.status === "UNAVAILABLE").length);
  });
});
