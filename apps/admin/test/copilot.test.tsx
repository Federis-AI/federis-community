import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ControlCenterSnapshot } from "@federis/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

const getJson = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/api.js", () => ({ getApiBaseUrl: () => "http://api.test", getJson: (...args: unknown[]) => getJson(...args), getCustomApiBearerToken: () => "" }));

import { Markdown, mentionedPages } from "../src/components/AssistantPanel.js";
import { answerFromSnapshot, askModel, buildSystemPrompt, isPromptEcho, QUICK_QUESTIONS, quickQuestionId, resetCopilotModelCache } from "../src/lib/copilot.js";

// The Federis AI Copilot: instant answers from the snapshot, a governed model for the rest.

const snapshot = {
  operations: { requestsTotal: 1200, answeredTotal: 1100, deniedTotal: 60, refusedTotal: 40, guardrailInterventionsTotal: 25, auditEventsTotal: 900, rateLimitRejectionsTotal: 3 },
  posture: { overallStatus: "DEGRADED", secureBootstrap: true, retrievalReady: true, providersReady: false, auditIntegrityVerified: true, activeAlerts: [{ summary: "Provider circuit open", severity: "HIGH" }] },
  providers: [
    { label: "vLLM Mumbai", kind: "SELF_HOSTED", state: "HEALTHY", degraded: false },
    { label: "Backup", kind: "SELF_HOSTED", state: "UNKNOWN", degraded: false }
  ],
  recentAuditEvents: [{ type: "POLICY_CHANGED", summary: "Policy v4 published" }]
} as unknown as ControlCenterSnapshot;

const pages = [
  { id: "audit", label: "Audit Log", hint: "The tamper-evident trail" },
  { id: "guardrails", label: "Guardrails", hint: "Rules on prompts and answers" }
];

afterEach(() => {
  getJson.mockReset();
  vi.unstubAllGlobals();
  resetCopilotModelCache();
});

describe("Copilot quick questions", () => {
  it("recognises exactly the four offered questions", () => {
    expect(QUICK_QUESTIONS).toHaveLength(4);
    for (const question of QUICK_QUESTIONS) expect(quickQuestionId(question.text)).toBe(question.id);
    expect(quickQuestionId("Tell me a joke")).toBeUndefined();
    expect(quickQuestionId("what is the current platform health summary?")).toBeUndefined();
  });

  it("answers health from the snapshot, with its numbers and alerts", () => {
    const text = answerFromSnapshot("health", snapshot)!;
    expect(text).toContain("DEGRADED");
    expect(text).toContain("1,200 total");
    expect(text).toContain("Provider circuit open [HIGH]");
  });

  it("answers incidents, providers and guardrails", () => {
    expect(answerFromSnapshot("incidents", snapshot)).toContain("POLICY_CHANGED: Policy v4 published");
    const providers = answerFromSnapshot("providers", snapshot)!;
    expect(providers).toContain("vLLM Mumbai: online");
    expect(providers).toContain("Backup: not used yet");
    expect(answerFromSnapshot("guardrails", snapshot)).toContain("Interventions so far: 25");
    const named = answerFromSnapshot("guardrails", snapshot, [{ name: "PII masking", category: "PII", action: "REDACT", severity: "HIGH", enabled: true, appliesTo: ["INPUT", "OUTPUT"] }])!;
    expect(named).toContain("- PII masking: prompts and answers, redact, high, on");
    const many = answerFromSnapshot("guardrails", snapshot, Array.from({ length: 12 }, (_, index) => ({ name: `Rule ${index}`, category: "PII", action: "BLOCK", severity: "LOW", enabled: true, appliesTo: ["INPUT"] })))!;
    expect(many).toContain("- Rule 9:");
    expect(many).not.toContain("- Rule 10:");
    expect(many).toContain("and 2 more on the Guardrails Rules page");
  });

  it("gives no answer when no snapshot is loaded, so the model is asked instead", () => {
    for (const question of QUICK_QUESTIONS) expect(answerFromSnapshot(question.id, null)).toBeUndefined();
  });
});

describe("Copilot system prompt", () => {
  it("limits the copilot to the control plane and carries the live state and page map", () => {
    const prompt = buildSystemPrompt({ userId: "u1", tenant: "federis-bank", role: "DEVOPS", snapshot, pages });
    expect(prompt).toContain("Answer only about the Federis control plane");
    expect(prompt).toContain("role DEVOPS, tenant federis-bank");
    expect(prompt).toContain("Requests 1200");
    expect(prompt).toContain("- Audit Log: The tamper-evident trail");
    expect(prompt).toContain("Provider circuit open [HIGH]");
  });

  it("summarises the guardrails without their names, which the platform's own injection check would trip on", () => {
    const prompt = buildSystemPrompt({ snapshot, pages, guardrails: [{ name: "PII masking", category: "PII", action: "REDACT", severity: "HIGH", enabled: true, appliesTo: ["INPUT", "OUTPUT"] }] });
    expect(prompt).toContain("1 in all, 1 on; by kind: pii 1");
    expect(prompt).not.toContain("PII masking");
  });

  it("says live numbers are unavailable when there is no snapshot", () => {
    expect(buildSystemPrompt({ snapshot: null, pages })).toContain("live numbers are unavailable");
  });
});

describe("Copilot model call", () => {
  const call = () => askModel({ system: "s", history: [], question: "Where is audit?", token: "t", userId: "u1", signal: new AbortController().signal });
  const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

  it("asks the first model the session offers, governed as SECRET in India, and returns the answer", async () => {
    getJson.mockResolvedValue({ models: ["auto", "other"] });
    const fetchMock = vi.fn<(url: string, init: unknown) => Promise<unknown>>(async () => reply({ choices: [{ message: { content: "Open Audit Log." } }] }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await call()).toEqual({ ok: true, content: "Open Audit Log." });
    expect(String(fetchMock.mock.calls[0]![0])).toBe("http://api.test/v1/chat/completions");
    const init = fetchMock.mock.calls[0]![1] as unknown as { headers: Record<string, string>; body: string };
    expect(JSON.parse(init.body).model).toBe("auto");
    expect(init.headers["x-federis-classification"]).toBe("SECRET");
    expect(init.headers["x-federis-target-region"]).toBe("IN");
    expect(init.headers.authorization).toBe("Bearer t");
  });

  it("reports the platform's reason when the call is refused", async () => {
    getJson.mockResolvedValue({ models: ["auto"] });
    vi.stubGlobal("fetch", vi.fn(async () => reply({ error: { message: "Denied by policy." } }, 403)));
    expect(await call()).toEqual({ ok: false, status: 403, message: "Denied by policy." });
  });

  it("fails closed when no model is assigned", async () => {
    getJson.mockResolvedValue({ models: [] });
    const result = await call();
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ message: expect.stringContaining("No approved AI model") });
  });
});

describe("Copilot prompt echo", () => {
  const many = Array.from({ length: 8 }, (_, index) => ({ id: `p${index}`, label: `Page ${index}`, hint: `Hint ${index}` }));

  it("spots a reply that recites the page map and leaves a real answer alone", () => {
    expect(isPromptEcho(many.map((page) => `${page.label}: ${page.hint}`).join("\n"), many)).toBe(true);
    expect(isPromptEcho("*   **Page 1:** Hint 1\n*   **Page 2:** Hint 2", many)).toBe(true);
    expect(isPromptEcho("Open Page 1 for that.", many)).toBe(false);
    expect(isPromptEcho("Audit Log: The tamper-evident trail", pages)).toBe(false);
  });
});

describe("Copilot reply rendering", () => {
  it("renders headings, bullets, numbered lists, bold, code and muted notes", () => {
    const html = renderToStaticMarkup(createElement(Markdown, { text: "## Title\n- one **bold**\n- two `code`\n1. first\n2. second\n_a note_" }));
    expect(html).toContain("<h4>Title</h4>");
    expect(html).toContain("<ul><li>one <strong>bold</strong></li><li>two <code>code</code></li></ul>");
    expect(html).toContain("<ol><li>first</li><li>second</li></ol>");
    expect(html).toContain('<p class="cop-note">a note</p>');
  });

  it("offers an Open button for each console page an answer names", () => {
    expect(mentionedPages("See the Audit Log and Guardrails.", pages).map((page) => page.id)).toEqual(["audit", "guardrails"]);
    expect(mentionedPages("Nothing here.", pages)).toEqual([]);
    expect(mentionedPages("Audit Log Guardrails", pages, 1)).toHaveLength(1);
  });
});
