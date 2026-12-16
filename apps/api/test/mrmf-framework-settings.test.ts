import { describe, expect, it } from "vitest";

import {
  SETTING_DOCS,
  BUNDLED_POLICY,
  type FrameworkSettings,
  controlProfileSettings,
  describeFrameworkSettings,
  validateFrameworkSettings,
  type SettingsVocabulary
} from "../src/domain/mrmf/policy/index.js";

// The settings a framework draft puts to the RMCB, as Platform Admin or
// Compliance edit them. BDD: bdd-specs/mrmf/framework-board-approval.feature.

const vocabulary: SettingsVocabulary = {
  "byTier.*.approvalAuthorityRole": ["COMPLIANCE", "RMCB_ADMIN", "PLATFORM_ADMIN"],
  "humanHandoff.handlerRoles": ["COMPLIANCE", "PLATFORM_ADMIN"],
  datasetLineageModelTypes: ["STATISTICAL", "ML", "AI_GENERATIVE", "FOUNDATION_MODEL", "HYBRID"]
};
const regulatory = BUNDLED_POLICY.regulatory;
const settings = () => structuredClone(controlProfileSettings(BUNDLED_POLICY.baseline)) as FrameworkSettings;

describe("framework settings", () => {
  it("accepts the settings in force", () => {
    expect(validateFrameworkSettings(settings(), regulatory, vocabulary)).toMatchObject({ ok: true });
  });

  it("refuses anything weaker than the regulation, rather than quietly correcting it", () => {
    const weaker = { ...settings(), retentionMinimumYears: 7, validationReportCommitteeMonths: 6 };
    const result = validateFrameworkSettings(weaker, regulatory, vocabulary);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors).toEqual([
      expect.stringMatching(/^retentionMinimumYears: at least 10 \(§23/),
      expect.stringMatching(/^validationReportCommitteeMonths: at most 3 \(§33/)
    ]);
  });

  it("refuses a role or model type the platform does not know, a missing setting and inconsistent thresholds", () => {
    const value = settings();
    value.byTier.HIGH.approvalAuthorityRole = "CHIEF_RISK_OFFICER";
    value.datasetLineageModelTypes = ["ML", "SPREADSHEET"];
    const unknown = validateFrameworkSettings(value, regulatory, vocabulary);
    expect(!unknown.ok && unknown.errors).toEqual([
      expect.stringContaining('byTier.HIGH.approvalAuthorityRole: "CHIEF_RISK_OFFICER"'),
      expect.stringContaining('datasetLineageModelTypes: "SPREADSHEET"')
    ]);

    const missing = settings();
    delete (missing.byTier.LOW as Partial<FrameworkSettings["byTier"]["LOW"]>).drift;
    expect(validateFrameworkSettings(missing, regulatory, vocabulary)).toMatchObject({ ok: false });

    const inverted = settings();
    inverted.byTier.MEDIUM.driftPsiWatch = 0.5;
    const result = validateFrameworkSettings(inverted, regulatory, vocabulary);
    expect(!result.ok && result.errors.join()).toMatch(/driftPsiWatch must not exceed driftPsiFail/);
  });

  it("documents every editable setting in plain words, and nothing that is not one", () => {
    const fields = describeFrameworkSettings(regulatory, vocabulary);
    for (const field of fields) {
      expect(field.label?.trim().length, `${field.path} label`).toBeGreaterThan(2);
      expect(field.description?.trim().length, `${field.path} description`).toBeGreaterThan(30);
    }
    // Labels tell settings apart.
    const labels = fields.map((field) => field.label);
    expect(new Set(labels).size).toBe(labels.length);
    // No documentation for a setting that does not exist (a renamed or removed one).
    expect(Object.keys(SETTING_DOCS).sort()).toEqual(fields.map((field) => field.path).sort());
    // The regulation's own numbers are not copied into the text, where they would go stale.
    for (const field of fields) expect(field.description).not.toMatch(/\b(10 years|3 months)\b/u);
  });

  it("states the gating of every assurance control the same way, and the bounds a setting must keep", () => {
    const docs = (path: string) => SETTING_DOCS[path]!.description;
    for (const control of ["fairness", "hallucination", "outOfSample", "redTeam", "explainability", "drift", "stability", "robustness"]) {
      expect(docs(`byTier.*.${control}`)).toMatch(/Require pass[\s\S]*Block on fail[\s\S]*Informational/u);
    }
    expect(docs("retentionMinimumYears")).toMatch(/regulatory minimum/u);
    expect(docs("validationReportCommitteeMonths")).toMatch(/regulatory maximum/u);
    expect(docs("byTier.*.driftPsiFail")).toMatch(/not below the watch/iu);
  });

  it("describes each setting for the editor from the schema, the vocabulary and the regulation", () => {
    const fields = describeFrameworkSettings(regulatory, vocabulary);
    const field = (path: string) => fields.find((candidate) => candidate.path === path);
    expect(field("byTier.*.fairness")).toMatchObject({ path: "byTier.*.fairness", kind: "choice", options: ["BLOCK_ON_FAIL", "REQUIRE_PASS", "INFORMATIONAL"] });
    expect(field("byTier.*.approvalAuthorityRole")).toMatchObject({ kind: "choice", options: vocabulary["byTier.*.approvalAuthorityRole"] });
    expect(field("byTier.*.requiredAttestations")).toMatchObject({ kind: "choices" });
    expect(field("byTier.*.requireRmcbApproval")).toMatchObject({ path: "byTier.*.requireRmcbApproval", kind: "boolean" });
    expect(field("byTier.*.hallucinationMaxRate")).toMatchObject({ kind: "number", integer: false, min: 0, max: 1 });
    expect(field("retentionMinimumYears")).toMatchObject({ kind: "number", integer: true, min: 10 });
    expect(field("validationReportCommitteeMonths")).toMatchObject({ kind: "number", max: 3 });
    expect(field("tierReview.earlyReviewBreachSeverities")).toMatchObject({ kind: "choices", options: ["CRITICAL", "HIGH", "MEDIUM", "LOW"] });
    // Every setting a draft carries is editable.
    const leaves = (value: Record<string, unknown>, prefix: string): string[] =>
      Object.entries(value).flatMap(([key, child]) =>
        child !== null && typeof child === "object" && !Array.isArray(child) ? leaves(child as Record<string, unknown>, `${prefix}${key}.`) : [`${prefix}${key}`]
      );
    const paths = leaves(settings() as unknown as Record<string, unknown>, "").map((path) => path.replace(/^byTier\.(LOW|MEDIUM|HIGH|CRITICAL)\./, "byTier.*."));
    expect([...new Set(paths)].filter((path) => !field(path))).toEqual([]);
  });
});
