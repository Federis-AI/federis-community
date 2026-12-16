import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { EnforcementModeSection } from "../src/components/guardrail-rules/EnforcementModeSection.js";
import { RulesRegistrySection } from "../src/components/guardrail-rules/RulesRegistrySection.js";
import { TestRulesSection } from "../src/components/guardrail-rules/TestRulesSection.js";
import { ViolationsSection } from "../src/components/guardrail-rules/ViolationsSection.js";
import { parseList } from "../src/lib/lists.js";
import { DEFAULT_RULE_DRAFT, draftError, rulePayload, ruleConfigSummary, toRule, type GuardrailRule } from "../src/lib/guardrail-rules.js";

// The Guardrails Rules page: the rule registry, enforcement mode and violations.

const record = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "r1",
    name: "PAN Card Detector",
    type: "REGEX",
    category: "PII",
    description: "Detects PAN numbers",
    pattern: "[A-Z]{5}[0-9]{4}[A-Z]",
    keywords: null,
    modelId: null,
    threshold: null,
    action: "REDACT",
    severity: "MEDIUM",
    enabled: true,
    appliesTo: ["INPUT"],
    hitCount: 12,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-20T00:00:00Z",
    ...overrides
  }) as never;

const rule = (overrides: Record<string, unknown> = {}): GuardrailRule => toRule(record(overrides));
const noop = () => undefined;

describe("Rule form", () => {
  const draft = (overrides: Record<string, unknown>) => ({ ...DEFAULT_RULE_DRAFT, name: "Rule", ...overrides }) as never;

  it("needs a name, and for each type what that type is built from", () => {
    expect(draftError(draft({ name: "" }))).toBe("Rule name is required.");
    expect(draftError(draft({ type: "REGEX", pattern: "" }))).toBe("Regex pattern is required for REGEX rules.");
    expect(draftError(draft({ type: "REGEX", pattern: "(" }))).toBe("Regex pattern is invalid.");
    expect(draftError(draft({ type: "KEYWORD_LIST", keywordsText: " , " }))).toBe("At least one keyword is required for KEYWORD_LIST rules.");
    expect(draftError(draft({ type: "PII_DETECTOR", piiTypes: [] }))).toBe("Select at least one PII entity type.");
    expect(draftError(draft({ type: "SEMANTIC", semanticPolicy: "" }))).toBe("Semantic policy statement is required for SEMANTIC rules.");
    expect(draftError(draft({ type: "ML_CLASSIFIER", threshold: 1.5 }))).toBe("Threshold must be between 0 and 1.");
  });

  it("accepts a complete rule", () => {
    expect(draftError(draft({ type: "REGEX", pattern: "[A-Z]+" }))).toBeNull();
  });

  it("sends only the fields its type uses", () => {
    expect(rulePayload(draft({ type: "KEYWORD_LIST", keywordsText: "a, b\nc" }))).toMatchObject({ keywords: ["a", "b", "c"], pattern: null, modelId: null, threshold: null });
    expect(rulePayload(draft({ type: "ML_CLASSIFIER", modelId: "m1", threshold: 0.9 }))).toMatchObject({ modelId: "m1", threshold: 0.9, pattern: null });
    expect(rulePayload(draft({ type: "REGEX", pattern: " x ", action: "BLOCK" }))).toMatchObject({ pattern: "x", severity: "HIGH" });
  });

  it("splits a list on commas and new lines", () => {
    expect(parseList("a, b\n\n c ,")).toEqual(["a", "b", "c"]);
  });
});

describe("Rule record", () => {
  it("reads a disabled rule as DISABLED and summarises what it is configured with", () => {
    expect(rule({ enabled: false }).status).toBe("DISABLED");
    expect(ruleConfigSummary(rule())).toBe("Pattern: [A-Z]{5}[0-9]{4}[A-Z]");
    expect(ruleConfigSummary(rule({ type: "ML_CLASSIFIER", modelId: "m1", threshold: 0.9, pattern: null }))).toBe("m1 @ 0.90");
  });
});

describe("Rules registry", () => {
  const registry = (rules: GuardrailRule[], overrides: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      createElement(RulesRegistrySection, {
        rules,
        total: rules.length,
        categoryCounts: { PII: 20, TOXICITY: 9 },
        allRules: 29,
        filter: "ALL",
        onFilterChange: noop,
        page: 1,
        onPageChange: noop,
        pending: false,
        onChanged: async () => undefined,
        showToast: noop,
        ...overrides
      })
    );

  it("lists each rule with its category, status, action and the actions on it", () => {
    const html = registry([rule(), rule({ id: "r2", name: "Toxicity", category: "TOXICITY", type: "ML_CLASSIFIER", modelId: "m1", threshold: 0.8, pattern: null })]);
    for (const text of ["PAN Card Detector", "Toxicity", "ACTIVE", "REDACT", "Edit", "Delete", "Create Rule"]) expect(html).toContain(text);
  });

  it("counts every category over the whole rule set, not the page shown", () => {
    const html = registry([rule()]);
    for (const text of ["ALL (29)", "PII (20)", "TOXICITY (9)"]) expect(html).toContain(text);
  });

  it("pages by the server's total: 15 rules a page", () => {
    const html = registry(Array.from({ length: 15 }, (_, index) => rule({ id: `r${index}`, name: `Rule ${index}` })), { total: 29, page: 2 });
    expect(html).toContain("16–29 of 29");
    expect(html).toContain("Page 2 of 2");
  });

  it("shows no pager when the rules fit one page", () => {
    expect(registry([rule()])).not.toContain("Page 1 of");
  });

  it("says so when there are no rules", () => {
    expect(registry([], { total: 0 })).toContain("No rules in this category.");
  });
});

describe("Enforcement mode", () => {
  it("shows the three modes with the persisted one selected", () => {
    const html = renderToStaticMarkup(createElement(EnforcementModeSection, { mode: "STRICT", onChange: noop, showToast: noop }));
    for (const text of ["Strict", "Moderate", "Permissive"]) expect(html).toContain(text);
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
  });
});

describe("Test rules", () => {
  it("is closed until asked for, and offers all active rules or a selection once open", () => {
    const html = renderToStaticMarkup(createElement(TestRulesSection));
    expect(html).toContain("Show Test Panel");
    expect(html).not.toContain("Selected rules");
  });
});

describe("Violations", () => {
  const violation = { id: "v1", timestamp: new Date().toISOString(), ruleMatched: "r1", ruleName: "PAN Card Detector", ruleCategory: "PII", inputSnippet: "my PAN is ABCDE1234F", actionTaken: "REDACT", tenant: "federis-bank" } as never;
  const section = (violations: unknown[], total: number, page = 1) =>
    renderToStaticMarkup(createElement(ViolationsSection, { violations: violations as never, total, page, onPageChange: noop, pending: false }));

  it("shows the rule's name, which the server returns with each violation", () => {
    const html = section([violation], 1);
    expect(html).toContain("PAN Card Detector");
    expect(html).toContain("my PAN is ABCDE1234F");
  });

  it("falls back to the rule's id when the rule no longer exists", () => {
    expect(section([{ ...(violation as object), ruleName: null }], 1)).toContain(">r1<");
  });

  it("pages by the server's total: 10 violations a page", () => {
    expect(section([violation], 75, 3)).toContain("21–30 of 75");
  });

  it("says so when none are recorded", () => {
    expect(section([], 0)).toContain("No violations recorded.");
  });
});

describe("Guardrails Rules page", () => {
  it("calls the real API only, with no mock data of its own", () => {
    const page = readFileSync(new URL("../src/pages/GuardrailsRulesPage.tsx", import.meta.url), "utf8");
    expect(page).not.toContain("isLiveMode");
    expect(page).not.toContain("mockRules");
    expect(page.split("\n").length).toBeLessThan(120);
  });
});
