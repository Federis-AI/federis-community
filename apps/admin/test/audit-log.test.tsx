import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AuditOutcomeBadge } from "../src/components/audit/AuditOutcomeBadge.js";
import { GovPager } from "../src/components/GovPager.js";
import { getAuditEventOutcome, getAuditRuleResults, isAuditEventRelevantToTenant } from "../src/lib/audit-events.js";
import { disasterRecovery, networkSegmentation, operationsFigures } from "../src/lib/sovereignty-console.js";

// The Audit Log page: the cryptographic ledger and the sovereignty and failover evidence.

const event = (type: string, detail: Record<string, unknown>) => ({ id: "e1", type, detail, actorUserId: "u1", summary: "s", traceId: "t", sequence: 1, occurredAt: "2026-10-22T10:00:00Z" }) as never;

describe("Audit event outcome", () => {
  it("reads a denial's verdict and reason from the event detail", () => {
    const outcome = getAuditEventOutcome(event("request_denied", { reasons: ["Model is not registered"] }));
    expect(outcome?.tone).toBe("deny");
  });

  it("has no verdict for an event that makes no decision", () => {
    expect(getAuditEventOutcome(event("inference_executed", {}))).toBeNull();
  });

  it("lists the rule results a policy event carries", () => {
    expect(getAuditRuleResults({ ruleResults: [{ policyId: "p1" }, null, "x"] })).toEqual([{ policyId: "p1" }]);
  });

  it("keeps an event for the tenant it belongs to, and drops another tenant's", () => {
    const own = { ...(event("action_executed", {}) as object), tenantId: "BankHQ" } as never;
    const other = { ...(event("action_executed", {}) as object), tenantId: "FinanceMinistry" } as never;
    expect(isAuditEventRelevantToTenant(own, "BankHQ")).toBe(true);
    expect(isAuditEventRelevantToTenant(other, "BankHQ")).toBe(false);
  });
});

describe("Outcome badge", () => {
  it("shows the verdict, or a dash when there is none", () => {
    expect(renderToStaticMarkup(createElement(AuditOutcomeBadge, { outcome: { label: "DENY", tone: "deny", reason: "no" } }))).toContain("DENY");
    expect(renderToStaticMarkup(createElement(AuditOutcomeBadge, { outcome: null }))).toContain("—");
  });
});

describe("Pager", () => {
  const pager = (page: number) => renderToStaticMarkup(createElement(GovPager, { total: 1370, page, pageSize: 50, onPageChange: () => undefined }));

  it("shows the rows on the page and the page count", () => {
    const html = pager(2);
    expect(html).toContain("51–100 of 1370");
    expect(html).toContain("Page 2 of 28");
  });

  it("cannot go back from the first page or on from the last", () => {
    expect(pager(1)).toMatch(/disabled=""[^>]*>Previous/);
    expect(pager(28)).toMatch(/disabled=""[^>]*>Next/);
  });
});

describe("Sovereignty and failover figures", () => {
  const center = {
    operations: { requestsTotal: 200, refusedTotal: 3, deniedTotal: 2 },
    deployment: { privateNetworkOnly: true },
    integrations: { serviceMtlsMode: "strict", serviceTrustReady: true, runtimeStatus: "ready" },
    auditVault: { mirrored: true }
  } as never;

  it("works out the refusal rate and the private routing share", () => {
    expect(operationsFigures(center)).toEqual({ refusalRatePercent: 2.5, sovereignPercentage: 100 });
  });

  it("marks every component's mTLS strict only when the mesh is", () => {
    const overview = { integrations: [{ id: "a", name: "A", status: "READY", runtimeStatus: "Configured", nextSteps: [], evidence: ["x", "y", "z"] }] } as never;
    const result = networkSegmentation(center, overview);
    expect(result.status).toBe("VERIFIED");
    expect(result.zones[0]).toMatchObject({ mtls: "STRICT", notes: ["x", "y"] });
  });

  it("says plainly when no drill or backup was reported", () => {
    const result = disasterRecovery(center, { backupTargets: [], drDrills: [] } as never);
    expect(result).toMatchObject({ rpo: "No DR drill evidence", lastBackup: "No successful backup reported", strategy: "Mirrored append-only audit vault" });
  });
});

describe("Audit Log page", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("is its own page, routed from App, and no longer part of ConfigPages", () => {
    expect(read("../src/App.tsx")).toContain("<AuditLogPage");
    const configPages = read("../src/components/ConfigPages.tsx");
    expect(configPages).not.toContain("Chain-Of-Custody Ledger Records");
    expect(configPages).not.toContain("renderCioConsole");
    expect(configPages).not.toContain("Platform Forensics");
    expect(configPages).not.toContain("<SovereigntyFailoverConsole");
  });
});

describe("Pager when the rows shrink", () => {
  it("moves a page past the end back to the last page", () => {
    const source = readFileSync(new URL("../src/components/GovPager.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/if \(total > 0 && page > pageCount\) onPageChange\(pageCount\)/);
  });
});
