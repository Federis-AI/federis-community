import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

// The sovereignty page reads what is enforced and what the audit trail says
// was decided. It is not behind the external-provider switch, and it shows no
// invented zones, latencies or compliance scores.

const config = {
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo",
  FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "true",
  FEDERIS_AUTH_MODE: "disabled",
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
};
const admin = { authorization: "Bearer local-token-platform-admin" };
const analyst = { authorization: "Bearer local-token-analyst" };
let app: ReturnType<typeof createApp>;
const get = (path: string, headers = admin) => app.inject({ method: "GET", url: `/api/admin/sovereignty-enforcement/${path}`, headers });
const now = new Date().toISOString();
const append = (requestId: string, region: string, outcome: string, extra: Record<string, unknown> = {}, tenantId?: string) =>
  app.platform.auditVault.append({
    id: `${requestId}-pe`, requestId, traceId: requestId, sequence: 0, type: "policy_evaluated", actorUserId: "alice", occurredAt: now, summary: "s",
    detail: { outcome, requestContext: { targetRegion: region, userId: "alice", tenantId: tenantId ?? "t" }, ...extra },
    ...(tenantId ? { tenantId } : {})
  } as never);

beforeAll(() => {
  app = createApp({ config });
  append("r1", "IN", "ALLOW");
  append("r2", "IN", "ALLOW_WITH_CONSTRAINTS");
  append("r3", "US", "DENY", { ruleResults: [{ policyId: "policy_published_data_sovereignty", title: "Published boundary", category: "SOVEREIGNTY", effect: "DENY", reason: "Region US is not permitted." }] });
  append("r4", "EU", "DENY", { ruleResults: [{ policyId: "rbac", title: "Role", category: "RBAC", effect: "DENY", reason: "no" }] });
  append("r5", "IN", "DENY", { ruleResults: [{ policyId: "x", title: "X", category: "SOVEREIGNTY", effect: "DENY", reason: "y" }] }, "another-tenant");
});
afterAll(async () => {
  await app.close();
});

describe("GET /api/admin/sovereignty-enforcement/overview", () => {
  it("states what is enforced, from the sovereign policy configuration", async () => {
    const body = (await get("overview")).json();
    expect(body.enforcement).toMatchObject({ sovereignControls: expect.stringMatching(/ENABLED|DISABLED|NOT_CONFIGURED/u) });
    expect(Object.keys(body.enforcement)).toEqual(expect.arrayContaining(["defaultRegion", "clearanceCeiling", "publishedAllowedRegions", "rbiResidency"]));
  });

  it("counts each request once by its region, with denials and sovereignty denials apart", async () => {
    const { regions, totals } = (await get("overview")).json();
    const byRegion = Object.fromEntries(regions.map((region: { region: string }) => [region.region, region]));
    expect(byRegion.IN).toMatchObject({ requests: 2, denied: 0 });
    expect(byRegion.US).toMatchObject({ requests: 1, denied: 1, sovereigntyDenied: 1 });
    expect(byRegion.EU).toMatchObject({ requests: 1, denied: 1, sovereigntyDenied: 0 });
    expect(totals).toMatchObject({ requests: 4, denied: 2, sovereigntyDenied: 1, constrained: 1 });
  });

  it("does not count another tenant's requests", async () => {
    const { totals } = (await get("overview")).json();
    expect(totals.requests).toBe(4);
  });

  it("answers for a window of days, and refuses one out of range", async () => {
    expect((await get("overview?days=7")).json().windowDays).toBe(7);
    expect((await get("overview?days=0")).statusCode).toBe(400);
    expect((await get("overview?days=400")).statusCode).toBe(400);
  });

  it("refuses a caller without a security or compliance role", async () => {
    expect((await get("overview", analyst)).statusCode).toBe(403);
  });
});

describe("GET /api/admin/sovereignty-enforcement/violations", () => {
  it("lists the requests a sovereignty rule denied, with the rule and its reason, newest first", async () => {
    const body = (await get("violations")).json();
    expect(body.total).toBe(1);
    expect(body.violations[0]).toMatchObject({ requestId: "r3", targetRegion: "US", rule: "Published boundary", reason: "Region US is not permitted." });
  });

  it("pages, and says the total", async () => {
    const body = (await get("violations?limit=1&offset=0")).json();
    expect(body).toMatchObject({ limit: 1, offset: 0, total: 1 });
    expect((await get("violations?limit=1&offset=1")).json().violations).toEqual([]);
    expect((await get("violations?limit=0")).statusCode).toBe(400);
  });
});

describe("supported regions", () => {
  it("lists every region the platform supports, whether or not it has traffic", async () => {
    const { regions } = (await get("overview")).json();
    expect(regions.map((region: { region: string }) => region.region)).toEqual(expect.arrayContaining(["IN", "US", "EU", "GLOBAL"]));
  });
});

describe("GET /api/admin/sovereignty-enforcement/routing", () => {
  it("returns requests per region in time buckets, from the audit trail only", async () => {
    const body = (await get("routing?minutes=60")).json();
    expect(body).toMatchObject({ windowMinutes: 60, bucketMinutes: 5 });
    const byRegion = Object.fromEntries(body.regions.map((region: { region: string }) => [region.region, region]));
    expect(byRegion.IN).toMatchObject({ requests: 2, denied: 0 });
    expect(byRegion.IN.series).toHaveLength(12);
    expect(byRegion.IN.series.reduce((sum: number, count: number) => sum + count, 0)).toBe(2);
    expect(byRegion.US).toMatchObject({ requests: 1, denied: 1, sovereigntyDenied: 1 });
  });

  it("does not count another tenant's requests", async () => {
    const body = (await get("routing?minutes=60")).json();
    expect(body.regions.find((region: { region: string }) => region.region === "IN").requests).toBe(2);
  });

  it("rejects a window outside 5 to 1440 minutes", async () => {
    expect((await get("routing?minutes=2")).statusCode).toBe(400);
    expect((await get("routing?minutes=5000")).statusCode).toBe(400);
  });

  it("refuses a caller without a sovereignty role", async () => {
    expect((await get("routing", analyst)).statusCode).toBe(403);
  });
});
