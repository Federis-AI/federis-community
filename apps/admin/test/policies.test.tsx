import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AdmissionRulesSection } from "../src/components/policies/AdmissionRulesSection.js";
import { GuardrailsSection } from "../src/components/policies/GuardrailsSection.js";
import { getPolicyBoundaryProfile } from "../src/lib/policy-boundary-profile.js";

// The Policies page: sovereign admission rules and safety guardrails.

const policy = {
  tenantIsolation: true,
  workspaceEntitlement: false,
  dataDomainIsolation: true,
  roleBasedModelAccess: true,
  defaultRegion: "IN",
  clearanceCeiling: "SECRET"
};

const admission = (activeTenant = "Federis") =>
  renderToStaticMarkup(
    createElement(AdmissionRulesSection, { policy: policy as never, activeTenant, currentActorId: "admin-1", showToast: () => undefined, onSaved: async () => undefined })
  );

const guardrail = (overrides: Record<string, unknown> = {}) => ({
  id: "gr-pii",
  name: "PII Redaction",
  stage: "PRE",
  type: "pii_masking",
  status: "ENABLED",
  createdAt: "2026-09-23T10:00:00Z",
  ...overrides
});

const guardrails = (rows: unknown[], loading = false) =>
  renderToStaticMarkup(
    createElement(GuardrailsSection, { guardrails: rows as never, catalogModels: [], loading, currentActorId: "admin-1", showToast: () => undefined, onChanged: async () => undefined })
  );

describe("Sovereign admission rules", () => {
  it("shows the four OPA rules, each as a switch in its saved state", () => {
    const html = admission();
    for (const title of ["Tenant Isolation Rule Enforcement", "Workspace Entitlement Enforcement", "Data Domain Isolation Enforcement", "Role-Based Model Access Control"]) expect(html).toContain(title);
    expect(html.match(/type="checkbox"[^>]*checked/g)).toHaveLength(3);
  });

  it("names the region and clearance controls the way the tenant does", () => {
    expect(admission()).toContain("Default Operating Region");
    expect(admission("BankHQ")).toContain("Banking Data Residency &amp; Access Constraints");
    expect(getPolicyBoundaryProfile("FinanceMinistry").applyLabel).toBe("Apply Live Ministry Policy");
  });

  it("applies the settings with one submit button", () => {
    expect(admission()).toMatch(/<button[^>]*type="submit"[^>]*>Apply Live Policy Settings</);
  });
});

describe("Safety guardrails", () => {
  it("lists each filter with its stage, type and status, and the actions on it", () => {
    const html = guardrails([guardrail(), guardrail({ id: "gr-tox", name: "Toxicity Filter", stage: "POST", type: "toxicity_check", status: "DISABLED" })]);
    for (const text of ["PII Redaction", "PRE (Input)", "pii_masking", "POST (Output)", "Toxicity Filter", "Disable", "Enable", "Delete", "Add Safety Filter"]) expect(html).toContain(text);
  });

  it("says so when no filter is configured", () => {
    expect(guardrails([])).toContain("No guardrail filters currently configured.");
  });

  it("shows the guard model choice", () => {
    expect(guardrails([])).toContain("Guard Model");
  });
});

describe("Policies page", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("is its own page, routed from App, and no longer part of ConfigPages", () => {
    expect(read("../src/App.tsx")).toContain("<PoliciesPage");
    const configPages = read("../src/components/ConfigPages.tsx");
    expect(configPages).not.toContain("handleSavePolicies");
    expect(configPages).not.toContain("Sovereign Admission Policy Engine");
    expect(configPages).not.toContain("handleCreateGuardrail");
  });
});
