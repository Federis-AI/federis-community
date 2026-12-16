import { readFileSync } from "node:fs";

import type { AuditEvent } from "@federis/contracts";
import { describe, expect, it } from "vitest";

import { auditCsv, csvCell, datetimeLocalToIso } from "../src/lib/audit-events.js";

// Forensics and the audit ledger: how a typed time becomes a server filter, and
// how the matching events become a CSV that a spreadsheet will not run.

const event = (overrides: Partial<AuditEvent> = {}): AuditEvent =>
  ({
    id: "e1",
    sequence: 7,
    type: "request_received",
    actorUserId: "user-1",
    occurredAt: "2026-10-26T06:00:00.000Z",
    requestId: "req-1",
    traceId: "trace-1",
    summary: 'Setting "x" changed, then saved',
    detail: { requestContext: { resource: { tenantId: "tenant_a", workspaceId: "ws-9" } } },
    integrity: { eventHash: "hash-7", previousHash: "hash-6" },
    ...overrides
  }) as AuditEvent;

describe("Time filters", () => {
  it("turns a datetime-local value into an instant, and nothing for an empty or invalid one", () => {
    expect(datetimeLocalToIso("2026-10-26T11:52", "start")).toBe(new Date("2026-10-26T11:52").toISOString());
    expect(datetimeLocalToIso("", "start")).toBeUndefined();
    expect(datetimeLocalToIso("not a time", "end")).toBeUndefined();
  });

  it("runs an end with no seconds to the end of that minute, and leaves one with seconds alone", () => {
    expect(datetimeLocalToIso("2026-10-26T11:52", "end")).toBe(new Date(new Date("2026-10-26T11:52").getTime() + 59_999).toISOString());
    expect(datetimeLocalToIso("2026-10-26T11:52:10", "end")).toBe(new Date("2026-10-26T11:52:10").toISOString());
  });
});

describe("CSV export", () => {
  it("quotes a cell and doubles its quotes", () => {
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvCell(null)).toBe('""');
    expect(csvCell(7)).toBe('"7"');
  });

  it("makes a cell a spreadsheet would run as a formula literal", () => {
    expect(csvCell("=SUM(A1)")).toBe(`"'=SUM(A1)"`);
    expect(csvCell("+1")).toBe(`"'+1"`);
    expect(csvCell("-1")).toBe(`"'-1"`);
    expect(csvCell("@cmd")).toBe(`"'@cmd"`);
  });

  it("writes a header and one line per event, with its tenant, workspace and hashes", () => {
    const lines = auditCsv([event(), event({ id: "e2", sequence: 8, actorUserId: "=evil" })], "fallback-tenant").split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('"Timestamp"');
    expect(lines[1]).toContain('"2026-10-26T06:00:00.000Z"');
    expect(lines[1]).toContain('"tenant_a"');
    expect(lines[1]).toContain('"ws-9"');
    expect(lines[1]).toContain('"hash-7","hash-6"');
    expect(lines[1]).toContain('"Setting ""x"" changed, then saved"');
    expect(lines[2]).toContain(`"'=evil"`);
  });

  it("falls back to the given tenant when the event names none", () => {
    expect(auditCsv([event({ detail: {} })], "fallback-tenant").split("\n")[1]).toContain('"fallback-tenant"');
  });
});

describe("Audit Log page", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("opens for the old Forensics tab too, which is no longer a copy of its own", () => {
    const app = read("../src/App.tsx");
    expect(app).toContain('activeTab === "forensics"');
    expect(app).not.toContain("<ForensicsPage");
    expect(app).not.toContain('label: "Forensics"');
    expect(read("../src/components/ConfigPages.tsx")).not.toContain("auditFilterDateFrom");
  });

  it("pages the ledger on the server, 30 to a page", () => {
    const section = read("../src/components/audit/AuditLedgerSection.tsx");
    expect(section).toContain("const DEFAULT_PAGE_SIZE = 30;");
    expect(section).toContain("limit: pageSize, offset: (page - 1) * pageSize");
    expect(section).not.toContain("isAuditEventRelevantToTenant");
  });

  it("shows a request's whole trace when an event is inspected", () => {
    expect(read("../src/components/audit/AuditEvidenceModal.tsx")).toContain("<AuditTraceEvidence");
  });
});

// What one request left in the trail, read from all of its events.
const traceEvent = (type: string, sequence: number, detail: Record<string, unknown>): AuditEvent =>
  ({ id: `t${sequence}`, sequence, type, actorUserId: "u1", occurredAt: "2026-10-26T06:00:00.000Z", requestId: "r", traceId: "tr", summary: `${type} summary`, detail, integrity: { eventHash: "h", previousHash: "p", algorithm: "sha256" } }) as AuditEvent;

describe("A request's trace", async () => {
  const { sortTrace, traceGuardrails, traceIdentity, traceModel, tracePii, tracePolicies, traceRag } = await import("../src/lib/audit-trace.js");
  const trace = [
    traceEvent("response_delivered", 6, {}),
    traceEvent("request_received", 1, { requestContext: { question: "Send it to [EMAIL_1] please", subject: { userId: "u1", roleId: "analyst", department: "risk", clearance: "SECRET" }, resource: { tenantId: "t-a", workspaceId: "ws-1" } } }),
    traceEvent("policy_evaluated", 2, { outcome: "ALLOW", reasons: ["Within clearance"], appliedPolicyIds: ["P-1"], ruleResults: [{ policyId: "P-1", effect: "ALLOW" }] }),
    traceEvent("guardrail_decided", 3, { action: "REDACT", reasons: ["PII"], preProcessing: { interventions: [{ type: "PII", token: "[EMAIL_1]", phase: "pre" }] }, postProcessing: { interventions: [{ type: "TONE", phase: "post" }] } }),
    traceEvent("routing_decided", 4, { selectedModel: "gemma", requestedModel: "auto" }),
    traceEvent("inference_executed", 5, { provider: "vllm", latencyMs: 812, confidence: 0.9 }),
    traceEvent("retrieval_executed", 5, { query: "limits", evidenceScore: 0.7, citations: [{ title: "Policy A", excerpt: "x" }, { title: "Policy B" }] })
  ];

  it("puts the events in the order they happened", () => {
    expect(sortTrace(trace).map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 5, 6]);
  });

  it("reads who asked, from the request event", () => {
    expect(traceIdentity(trace)).toEqual({ actorUserId: "u1", userId: "u1", roleId: "analyst", tenantId: "t-a", workspaceId: "ws-1", department: "risk", clearance: "SECRET" });
    expect(traceIdentity([]).roleId).toBe("unknown");
  });

  it("reads each policy and guardrail decision, with its reasons, rules and interventions", () => {
    expect(tracePolicies(trace)).toMatchObject([{ outcome: "ALLOW", reasons: ["Within clearance"], appliedPolicyIds: ["P-1"], ruleResults: [{ policyId: "P-1" }] }]);
    const [guardrail] = traceGuardrails(trace);
    expect(guardrail).toMatchObject({ action: "REDACT", reasons: ["PII"] });
    expect(guardrail!.interventions.map((item) => item.phase)).toEqual(["pre", "post"]);
  });

  it("reads the redacted tokens from the prompt and from the interventions, once each", () => {
    expect(tracePii(trace)).toMatchObject({ sanitizedPrompt: "Send it to [EMAIL_1] please", tokens: ["[EMAIL_1]"] });
    expect(tracePii([]).tokens).toEqual([]);
  });

  it("reads the model, and the retrieval query with its chunks", () => {
    expect(traceModel(trace)).toEqual({ selectedModel: "gemma", requestedModel: "auto", provider: "vllm", latencyMs: 812, confidence: 0.9 });
    expect(traceModel([]).selectedModel).toBe("unknown");
    const rag = traceRag(trace);
    expect(rag.query).toBe("limits");
    expect(rag.chunks).toHaveLength(2);
    expect(traceRag([]).chunks).toEqual([]);
  });
});
