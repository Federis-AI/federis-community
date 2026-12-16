import type { AuditEvent } from "@federis/contracts";
import { describe, expect, it } from "vitest";

import { routingSeries, sovereigntyDecisions, summarizeRegions } from "../src/domain/sovereignty-overview.js";

// The sovereignty page's arithmetic: each request once, by the region it
// targeted, and which requests a sovereignty rule denied.

const ev = (requestId: string, type: string, detail: Record<string, unknown>, at = "2026-10-05T10:00:00.000Z"): AuditEvent =>
  ({ id: `${requestId}-${type}`, requestId, traceId: requestId, sequence: 1, type, actorUserId: "alice", occurredAt: at, summary: "s", detail, integrity: { algorithm: "sha256", previousHash: "p", eventHash: "h" } }) as AuditEvent;
const context = (region: string, userId = "alice") => ({ requestContext: { targetRegion: region, userId, tenantId: "t" } });

describe("sovereigntyDecisions", () => {
  it("counts a request once however many evaluations it has, by the region it targeted", () => {
    const decisions = sovereigntyDecisions([
      ev("r1", "policy_evaluated", { outcome: "ALLOW", ...context("IN") }),
      ev("r1", "final_policy_evaluated", { outcome: "ALLOW", ...context("IN") }),
      ev("r2", "policy_evaluated", { outcome: "ALLOW_WITH_CONSTRAINTS", ...context("US") })
    ]);
    expect(decisions.map((d) => [d.requestId, d.targetRegion, d.outcome])).toEqual([["r1", "IN", "ALLOWED"], ["r2", "US", "CONSTRAINED"]]);
  });

  it("names the sovereignty rule that denied a request, and no other rule", () => {
    const decisions = sovereigntyDecisions([
      ev("r1", "policy_evaluated", { outcome: "DENY", ...context("EU"), ruleResults: [{ policyId: "rbac", title: "Role", category: "RBAC", effect: "DENY", reason: "no" }, { policyId: "policy_published_data_sovereignty", title: "Published boundary", category: "SOVEREIGNTY", effect: "DENY", reason: "Region EU is not permitted." }] })
    ]);
    expect(decisions[0]).toMatchObject({ outcome: "DENIED", sovereigntyRule: { policyId: "policy_published_data_sovereignty", title: "Published boundary", reason: "Region EU is not permitted." } });
  });

  it("does not call a denial a sovereignty violation when a different rule denied it", () => {
    const [decision] = sovereigntyDecisions([ev("r1", "policy_evaluated", { outcome: "DENY", ...context("IN"), ruleResults: [{ policyId: "rbac", category: "RBAC", effect: "DENY", reason: "x" }] })]);
    expect(decision).toMatchObject({ outcome: "DENIED" });
    expect(decision!.sovereigntyRule).toBeUndefined();
  });

  it("skips events that carry no request context, and takes the earliest time of a request", () => {
    const decisions = sovereigntyDecisions([ev("r1", "policy_evaluated", { outcome: "ALLOW" }), ev("r2", "final_policy_evaluated", { outcome: "ALLOW", ...context("IN") }, "2026-10-05T10:00:02.000Z"), ev("r2", "policy_evaluated", { outcome: "ALLOW", ...context("IN") }, "2026-10-05T10:00:01.000Z")]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.occurredAt).toBe("2026-10-05T10:00:01.000Z");
  });
});

describe("summarizeRegions", () => {
  it("counts requests and denials per region, newest activity not required", () => {
    const decisions = sovereigntyDecisions([
      ev("r1", "policy_evaluated", { outcome: "ALLOW", ...context("IN") }),
      ev("r2", "policy_evaluated", { outcome: "DENY", ...context("IN"), ruleResults: [{ policyId: "s", title: "S", category: "SOVEREIGNTY", effect: "DENY", reason: "x" }] }),
      ev("r3", "policy_evaluated", { outcome: "DENY", ...context("US"), ruleResults: [{ policyId: "s", title: "S", category: "SOVEREIGNTY", effect: "DENY", reason: "x" }] })
    ]);
    expect(summarizeRegions(decisions)).toEqual({
      IN: { requests: 2, denied: 1, sovereigntyDenied: 1 },
      US: { requests: 1, denied: 1, sovereigntyDenied: 1 }
    });
  });
});

describe("routingSeries", () => {
  const now = Date.parse("2026-10-05T10:00:00.000Z");
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const decide = (id: string, region: string, minutesAgo: number, outcome = "ALLOW") => sovereigntyDecisions([ev(id, "policy_evaluated", { outcome, ...context(region) }, at(minutesAgo))])[0]!;

  it("splits the window into equal buckets, oldest first, and counts each request in the one it fell in", () => {
    const series = routingSeries([decide("a", "IN", 1), decide("b", "IN", 1.5), decide("c", "IN", 29), decide("d", "US", 59)], now, 60, 6);
    expect(series.bucketMinutes).toBe(10);
    expect(series.regions.find((r) => r.region === "IN")!.series).toEqual([0, 0, 0, 1, 0, 2]);
    expect(series.regions.find((r) => r.region === "US")!.series).toEqual([1, 0, 0, 0, 0, 0]);
  });

  it("leaves out requests outside the window and counts denials apart", () => {
    const series = routingSeries([decide("a", "IN", 90), decide("b", "IN", 2, "DENY")], now, 60, 6);
    expect(series.regions).toHaveLength(1);
    expect(series.regions[0]).toMatchObject({ region: "IN", requests: 1, denied: 1 });
  });

  it("names the latest request time of a region", () => {
    const series = routingSeries([decide("a", "IN", 20), decide("b", "IN", 3)], now, 60, 6);
    expect(series.regions[0]!.lastRequestAt).toBe(at(3));
  });
});
