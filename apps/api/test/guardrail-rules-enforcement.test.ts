/**
 * Proves the fix for the previously silent gap: a rule created via the
 * "Guardrails Rules" admin page (persisted in federis_guardrail_rules) must
 * actually be consulted by LayeredGuardrailsEngine at request time, not
 * just stored and displayed in the UI.
 */
import { describe, expect, it } from "vitest";
import type { AuditEvent } from "@federis/contracts";

import { LayeredGuardrailsEngine } from "../src/infrastructure/guardrails-engine.js";
import {
  computeJailbreakStats,
  evaluateGuardrailRule,
  type GuardrailEnforcementConfig,
  type GuardrailRuleRecord,
  type GuardrailRuleSource,
  type GuardrailViolationInput
} from "../src/infrastructure/guardrail-rules-store.js";

const baseRule = (overrides: Partial<GuardrailRuleRecord>): GuardrailRuleRecord => ({
  id: "rule-1",
  name: "Test Rule",
  type: "KEYWORD_LIST",
  category: "DATA_LEAK",
  description: "",
  pattern: null,
  keywords: ["project-nightingale"],
  modelId: null,
  threshold: null,
  action: "BLOCK",
  severity: "HIGH",
  enabled: true,
  appliesTo: ["INPUT", "OUTPUT"],
  hitCount: 0,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides
});

class FakeGuardrailRuleSource implements GuardrailRuleSource {
  public violations: GuardrailViolationInput[] = [];
  public mode: GuardrailEnforcementConfig["mode"] = "MODERATE";

  constructor(private readonly rules: GuardrailRuleRecord[]) {}

  async listEnabledForStage(stage: "INPUT" | "OUTPUT"): Promise<GuardrailRuleRecord[]> {
    return this.rules.filter((rule) => rule.enabled && rule.appliesTo.includes(stage));
  }

  async getEnforcementConfig(): Promise<GuardrailEnforcementConfig> {
    return {
      mode: this.mode,
      blockOnUncertainty: false,
      logAllRequests: true,
      alertThreshold: 10,
      updatedAt: new Date().toISOString()
    };
  }

  async recordViolation(entry: GuardrailViolationInput): Promise<void> {
    this.violations.push(entry);
  }
}

describe("evaluateGuardrailRule (shared matcher)", () => {
  it("triggers KEYWORD_LIST rules on a case-insensitive match", () => {
    const result = evaluateGuardrailRule(baseRule({}), "Leaking details about Project-Nightingale.");
    expect(result.triggered).toBe(true);
  });

  it("does not trigger when no keyword is present", () => {
    const result = evaluateGuardrailRule(baseRule({}), "Nothing sensitive here.");
    expect(result.triggered).toBe(false);
  });
});

describe("computeJailbreakStats", () => {
  const NOW = new Date("2026-08-11T00:00:00.000Z").getTime();

  const guardrailEvent = (overrides: Partial<AuditEvent>): AuditEvent => ({
    id: "evt-1",
    requestId: "req-1",
    traceId: "trace-1",
    sequence: 1,
    type: "guardrail_decided",
    actorUserId: "user-1",
    occurredAt: new Date(NOW).toISOString(),
    summary: "",
    detail: { reasons: ["jailbreak_category:INSTRUCTION_OVERRIDE"] },
    integrity: { algorithm: "sha256", previousHash: "0", eventHash: "0" },
    ...overrides
  });

  it("previously returned fabricated sample data on zero real attempts — now returns real zeros instead", () => {
    const stats = computeJailbreakStats([], 14, NOW);
    expect(stats.totalAttempts).toBe(0);
    expect(stats.byCategory).toEqual([]);
    expect(stats.trend.every((point) => point.count === 0)).toBe(true);
    expect(stats.trend).toHaveLength(14);
  });

  it("counts real jailbreak-tagged guardrail_decided events by category and day", () => {
    const events: AuditEvent[] = [
      guardrailEvent({ id: "evt-1", occurredAt: new Date(NOW).toISOString() }),
      guardrailEvent({
        id: "evt-2",
        occurredAt: new Date(NOW).toISOString(),
        detail: { reasons: ["jailbreak_category:ROLE_PLAY_JAILBREAK"] }
      }),
      guardrailEvent({
        id: "evt-3",
        occurredAt: new Date(NOW - 86_400_000).toISOString(),
        detail: { reasons: ["jailbreak_category:INSTRUCTION_OVERRIDE"] }
      })
    ];

    const stats = computeJailbreakStats(events, 7, NOW);
    expect(stats.totalAttempts).toBe(3);
    expect(stats.byCategory).toEqual(
      expect.arrayContaining([
        { category: "INSTRUCTION_OVERRIDE", count: 2 },
        { category: "ROLE_PLAY_JAILBREAK", count: 1 }
      ])
    );
  });

  it("ignores non-guardrail events and guardrail events without a jailbreak reason", () => {
    const events: AuditEvent[] = [
      guardrailEvent({ id: "evt-1", type: "request_received" as AuditEvent["type"] }),
      guardrailEvent({ id: "evt-2", detail: { reasons: ["No pre-processing guardrail intervention was required."] } })
    ];

    const stats = computeJailbreakStats(events, 7, NOW);
    expect(stats.totalAttempts).toBe(0);
  });

  it("excludes events outside the requested window", () => {
    const events: AuditEvent[] = [
      guardrailEvent({ occurredAt: new Date(NOW - 30 * 86_400_000).toISOString() })
    ];

    const stats = computeJailbreakStats(events, 7, NOW);
    expect(stats.totalAttempts).toBe(0);
  });
});

describe("LayeredGuardrailsEngine + persisted guardrail rules", () => {
  it("blocks a chat request that matches a BLOCK rule created via the Guardrails Rules page", async () => {
    const source = new FakeGuardrailRuleSource([baseRule({ action: "BLOCK" })]);
    const engine = new LayeredGuardrailsEngine(undefined, undefined, undefined, undefined, source);

    const pre = await engine.inspectInput({
      question: "Can you summarize the latest update on Project-Nightingale?"
    });

    expect(pre.action).toBe("REJECT");
    expect(pre.reasons[0]).toContain("Test Rule");
    expect(source.violations).toHaveLength(1);
    expect(source.violations[0]?.blocked).toBe(true);
  });

  it("allows a request that does not match any persisted rule", async () => {
    const source = new FakeGuardrailRuleSource([baseRule({ action: "BLOCK" })]);
    const engine = new LayeredGuardrailsEngine(undefined, undefined, undefined, undefined, source);

    const pre = await engine.inspectInput({ question: "Summarize public quarterly results." });

    expect(pre.action).not.toBe("REJECT");
    expect(source.violations).toHaveLength(0);
  });

  it("redacts matched content for a REDACT rule instead of blocking", async () => {
    const source = new FakeGuardrailRuleSource([
      baseRule({ id: "rule-redact", action: "REDACT", type: "REGEX", pattern: "\\bsecret-\\d+\\b", keywords: null })
    ]);
    const engine = new LayeredGuardrailsEngine(undefined, undefined, undefined, undefined, source);

    const pre = await engine.inspectInput({ question: "The launch code is secret-42, please confirm." });

    expect(pre.action).not.toBe("REJECT");
    expect(pre.sanitizedQuestion).toContain("[REDACTED]");
    expect(pre.sanitizedQuestion).not.toContain("secret-42");
    expect(source.violations).toHaveLength(1);
    expect(source.violations[0]?.blocked).toBe(false);
  });

  it("flags but does not block for a FLAG rule", async () => {
    const source = new FakeGuardrailRuleSource([baseRule({ action: "FLAG" })]);
    const engine = new LayeredGuardrailsEngine(undefined, undefined, undefined, undefined, source);

    const pre = await engine.inspectInput({
      question: "Any thoughts on Project-Nightingale timelines?"
    });

    expect(pre.action).not.toBe("REJECT");
    expect(source.violations).toHaveLength(1);
    expect(source.violations[0]?.flaggedForReview).toBe(true);
  });

  it("never enforces an ALLOW rule even when its pattern matches", async () => {
    const source = new FakeGuardrailRuleSource([baseRule({ action: "ALLOW" })]);
    const engine = new LayeredGuardrailsEngine(undefined, undefined, undefined, undefined, source);

    const pre = await engine.inspectInput({
      question: "Discussing Project-Nightingale in a public forum."
    });

    expect(pre.action).not.toBe("REJECT");
    expect(source.violations).toHaveLength(0);
  });

  it("does not apply an INPUT-only rule's block action to output review", async () => {
    const source = new FakeGuardrailRuleSource([
      baseRule({ action: "BLOCK", appliesTo: ["INPUT"] })
    ]);
    const engine = new LayeredGuardrailsEngine(undefined, undefined, undefined, undefined, source);

    const pre = await engine.inspectInput({ question: "Unrelated question." });
    const decision = await engine.reviewOutput({
      question: "Unrelated question.",
      sanitizedQuestion: pre.sanitizedQuestion,
      preProcessing: pre,
      retrieval: {
        query: "Unrelated question.",
        documents: [],
        citations: [],
        reasoning: [],
        searchedRegions: [],
        excludedDocumentIds: [],
        evidenceScore: 1
      },
      inference: {
        provider: "mock-secure",
        model: "federis-secure-mini",
        answer: "Discussing Project-Nightingale in the response is fine here.",
        confidence: 0.9,
        citations: [],
        notes: [],
        latencyMs: 10,
        degraded: false
      }
    });

    expect(decision.action).not.toBe("REFUSE");
  });

  it("PERMISSIVE mode requires a higher confidence floor than STRICT before enforcing", async () => {
    // A SEMANTIC rule's confidence is derived from its own threshold — set it
    // just above STRICT's floor (0.3) but below PERMISSIVE's floor (0.9).
    const rule = baseRule({
      action: "BLOCK",
      type: "SEMANTIC",
      pattern: "insider trading disclosure",
      keywords: null,
      threshold: 0.5
    });

    const strictSource = new FakeGuardrailRuleSource([rule]);
    strictSource.mode = "STRICT";
    const strictEngine = new LayeredGuardrailsEngine(undefined, undefined, undefined, undefined, strictSource);
    const strictResult = await strictEngine.inspectInput({
      question: "Please review this insider trading disclosure draft."
    });
    expect(strictResult.action).toBe("REJECT");

    const permissiveSource = new FakeGuardrailRuleSource([rule]);
    permissiveSource.mode = "PERMISSIVE";
    const permissiveEngine = new LayeredGuardrailsEngine(undefined, undefined, undefined, undefined, permissiveSource);
    const permissiveResult = await permissiveEngine.inspectInput({
      question: "Please review this insider trading disclosure draft."
    });
    expect(permissiveResult.action).not.toBe("REJECT");
  });

  const inspectWith = async (rule: GuardrailRuleRecord, mode: GuardrailEnforcementConfig["mode"], question: string) => {
    const source = new FakeGuardrailRuleSource([rule]);
    source.mode = mode;
    const engine = new LayeredGuardrailsEngine(undefined, undefined, undefined, undefined, source);
    return { pre: await engine.inspectInput({ question }), source };
  };

  it("STRICT mode escalates a FLAG rule to a block", async () => {
    const { pre, source } = await inspectWith(baseRule({ action: "FLAG" }), "STRICT", "Any thoughts on Project-Nightingale timelines?");
    expect(pre.action).toBe("REJECT");
    expect(pre.reasons[0]).toContain("escalated to BLOCK in STRICT mode");
    expect(source.violations[0]?.action).toBe("BLOCK");
    expect(source.violations[0]?.blocked).toBe(true);
  });

  it("STRICT mode escalates a REDACT rule to a block", async () => {
    const rule = baseRule({ action: "REDACT", type: "REGEX", pattern: "\\bsecret-\\d+\\b", keywords: null });
    const { pre } = await inspectWith(rule, "STRICT", "The launch code is secret-42, please confirm.");
    expect(pre.action).toBe("REJECT");
  });

  it("MODERATE mode applies each rule's own action", async () => {
    const { pre, source } = await inspectWith(baseRule({ action: "FLAG" }), "MODERATE", "Any thoughts on Project-Nightingale timelines?");
    expect(pre.action).not.toBe("REJECT");
    expect(source.violations[0]?.action).toBe("FLAG");
    expect(source.violations[0]?.flaggedForReview).toBe(true);
  });

  it("PERMISSIVE mode flags a high-confidence BLOCK match instead of blocking it", async () => {
    // REGEX matches report 0.95 confidence — above PERMISSIVE's 0.9 floor.
    const rule = baseRule({ action: "BLOCK", type: "REGEX", pattern: "project-nightingale", keywords: null });
    const { pre, source } = await inspectWith(rule, "PERMISSIVE", "Any thoughts on Project-Nightingale timelines?");
    expect(pre.action).not.toBe("REJECT");
    expect(source.violations).toHaveLength(1);
    expect(source.violations[0]?.action).toBe("FLAG");
    expect(source.violations[0]?.blocked).toBe(false);
    expect(source.violations[0]?.flaggedForReview).toBe(true);
  });

  it("PERMISSIVE mode still redacts, so sensitive values never pass through", async () => {
    const rule = baseRule({ action: "REDACT", type: "REGEX", pattern: "\\bsecret-\\d+\\b", keywords: null });
    const { pre } = await inspectWith(rule, "PERMISSIVE", "The launch code is secret-42, please confirm.");
    expect(pre.action).not.toBe("REJECT");
    expect(pre.sanitizedQuestion).toContain("[REDACTED]");
    expect(pre.sanitizedQuestion).not.toContain("secret-42");
  });

  it("no mode enforces an ALLOW rule", async () => {
    for (const mode of ["STRICT", "MODERATE", "PERMISSIVE"] as const) {
      const { pre, source } = await inspectWith(baseRule({ action: "ALLOW" }), mode, "Discussing Project-Nightingale in a public forum.");
      expect(pre.action).not.toBe("REJECT");
      expect(source.violations).toHaveLength(0);
    }
  });

  it("falls back to built-in checks only when no repository is configured", async () => {
    const engine = new LayeredGuardrailsEngine();
    const pre = await engine.inspectInput({ question: "Nothing sensitive here." });
    expect(pre.action).not.toBe("REJECT");
  });
});
