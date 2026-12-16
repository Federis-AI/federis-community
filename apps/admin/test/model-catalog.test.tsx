import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { coverageTone, lifecycleTone, readModel, scopeHelp, scopeLabel, statusTone } from "../src/lib/model-catalog.js";

// Model Catalog: whether a model can serve, how its checks read, and that the page keeps every part.

const mrmf = (over: Record<string, unknown> = {}) => ({ origin: "IN_HOUSE", lifecycleState: "ACTIVE", productionSuspended: false, ...over }) as never;
const model = (over: Record<string, unknown> = {}) => ({ status: "APPROVED", task: "chat", mrmf: mrmf(), ...over }) as never;

describe("Whether a model can serve", () => {
  it("is eligible when approved and active, not suspended", () => {
    expect(readModel(model()).notEligible).toBe(false);
  });

  it("is not eligible when it is not approved, not active, suspended, or has no MRMF record", () => {
    expect(readModel(model({ status: "CANDIDATE" })).notEligible).toBe(true);
    expect(readModel(model({ mrmf: mrmf({ lifecycleState: "VALIDATION_PENDING" }) })).notEligible).toBe(true);
    expect(readModel(model({ mrmf: mrmf({ productionSuspended: true }) })).notEligible).toBe(true);
    expect(readModel(model({ mrmf: undefined })).notEligible).toBe(true);
  });
});

describe("Fairness and hallucination", () => {
  it("shows a score with its verdict, a bare verdict, or that it is running, and nothing when not assessed", () => {
    expect(readModel(model({ mrmf: mrmf({ fairnessScore: 1, fairnessEvaluationStatus: "PASS", hallucinationAccuracy: 0.58, hallucinationEvaluationStatus: "FAIL" }) }))).toMatchObject({ fairness: "Fairness 1.00/1 (PASS)", hallucination: "Hallucination 0.58/1 (FAIL)" });
    expect(readModel(model({ mrmf: mrmf({ fairnessScore: null, fairnessEvaluationStatus: "FAIL" }) })).fairness).toBe("Fairness FAIL");
    expect(readModel(model({ mrmf: mrmf({ fairnessEvaluationStatus: "NOT_ASSESSED" }) })).fairness).toBeNull();
    const running = readModel(model({ mrmf: mrmf({ fairnessAssessmentInProgress: true, hallucinationAssessmentInProgress: true }) }));
    expect(running).toMatchObject({ fairness: "Fairness ASSESSING", hallucination: "Hallucination ASSESSING", assessing: "fairness + hallucination" });
    expect(readModel(model({ mrmf: mrmf({ hallucinationAssessmentInProgress: true }) })).assessing).toBe("hallucination");
  });

  it("never shows them for an embedding model", () => {
    const embed = readModel(model({ task: "embed", mrmf: mrmf({ fairnessScore: 1, fairnessEvaluationStatus: "PASS" }) }));
    expect(embed.fairness).toBeNull();
    expect(embed.hallucination).toBeNull();
  });
});

describe("Reading a row", () => {
  it("words the access scope as independent of the clearance", () => {
    expect(scopeLabel("PUBLIC")).toBe("Auto-granted");
    expect(scopeLabel("RESTRICTED")).toBe("Restricted");
    expect(scopeHelp("PUBLIC", "SECRET")).toContain("still need SECRET clearance");
    expect(scopeHelp("RESTRICTED", "SECRET")).toContain("Model Role Assignment");
  });

  it("tones statuses and coverage", () => {
    expect(statusTone("APPROVED")).toBe("success");
    expect(statusTone("CANDIDATE")).toBe("warning");
    expect(lifecycleTone("ACTIVE")).toBe("success");
    expect(coverageTone("PASS")).toBe("success");
    expect(coverageTone("BLOCKED")).toBe("danger");
    expect(coverageTone("PARTIAL")).toBe("warning");
  });
});

describe("Model Catalog page", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("reads the catalog a page at a time, with filters, and holds no stand-in data", () => {
    const section = read("../src/components/model-catalog/ClearanceMatrix.tsx");
    expect(section).toContain("fetchModelCatalogPage");
    expect(section).toContain("useRealtime");
    expect(section).not.toMatch(/isLiveMode|mock/);
  });

  it("keeps every part of the old matrix", () => {
    const matrix = read("../src/components/model-catalog/ClearanceMatrix.tsx");
    for (const part of ["Display name", "Runtime", "Min clearance", "Access scope", "Status", "MRMF", "NOT ELIGIBLE", "EVIDENCE MISSING", "Assessing", "Governance", "No governed models"]) expect(matrix.toLowerCase()).toContain(part.toLowerCase());
    const record = read("../src/components/model-catalog/GovernanceRecordModal.tsx");
    for (const part of ["Requested by", "Approved by", "Deployed by", "Live endpoint", "Risk tier", "Business owner", "Independent validator", "Deployment gate", "RBI / MRMF"]) expect(record).toContain(part);
  });

  it("shows the model inventory cards first, with the Community lifecycle actions", () => {
    const page = read("../src/pages/ModelCatalogPage.tsx");
    expect(page).toContain('useState<Tab>("inventory")');
    expect(page).toContain("<ModelLedgerPanel />");
    const panel = read("../src/components/ModelLedgerPanel.tsx");
    for (const part of ["Suspend", "Reactivate", "Kill switch", "Suspended / kill switch", "Proof", "Export Signed PDF", "Request decommissioning", "Decommissioning awaiting approval", "Purge Model", "Export Ledger", "Governance Actions", "Enterprise Edition", "Annual review", "RMCB SLA", "Validator", "Materiality"]) expect(panel).toContain(part);
    // Each action shows only when the API lists its route for the signed-in person.
    for (const route of ["PATCH\", \"/api/admin/models/:modelId/suspension", "POST\", \"/api/admin/models/:modelId/decommission", "DELETE\", \"/api/admin/models/:modelId"]) expect(panel).toContain(route);
  });

  it("calls no Enterprise route from the inventory", () => {
    const panel = read("../src/components/ModelLedgerPanel.tsx");
    const forms = read("../src/components/ModelGovernanceForms.tsx");
    for (const source of [panel, forms]) {
      expect(source).not.toMatch(/\/api\/v2\/mrmf|\/governance\/|approveModelCandidate|fetchGovernanceThresholds|fetchModelEvidence|setModelLegalHold/);
    }
    expect(read("../src/lib/capabilities.tsx")).toContain("/api/admin/capabilities");
    expect(forms).toContain('scope="model-requests"');
  });

  it("keeps the DevOps deployment tab beside the matrix", () => {
    const page = read("../src/pages/ModelCatalogPage.tsx");
    expect(page).toContain("DevOps deployment and model pull");
    expect(page).toContain('view="model-deploy"');
  });
});
