import { describe, expect, it } from "vitest";

import {
  attestationDeployRefusal,
  businessCaseApprovalRefusal,
  businessCaseFromRequest,
  datasetLineageFromRequest,
  ledgerOriginOf,
  missingAttestations,
  originOfRequest,
  rollbackPlanFor,
  vendorDeveloperOf
} from "../src/domain/mrmf/model-factory.js";

// Model Factory as the one path into the inventory (RBI MRMF §§21, 26, 36).
// BDD: bdd-specs/mrmf/lifecycle-workflows.feature, admission.feature,
// third-party.feature (fix wave 2026-10-21).

const facts = {
  businessUnit: "Retail Banking",
  operationalIntendedUse: "Answer customer product questions",
  targetCustomerImpact: "DIRECT_ADVISORY" as const,
  financialMaterialityLevel: "MEDIUM",
  autonomyLevel: "LOW",
  alternativesConsidered: "Keep the FAQ search; hire two more agents.",
  costBenefit: "Saves 30% of first-line contact time at the GPU cost of one node.",
  fairnessEthicsAssessment: "Answers do not depend on customer demographics; reviewed by Compliance."
};

describe("the business case a Model Factory request states (§26)", () => {
  it("takes every part from the request, nothing filled in", () => {
    expect(businessCaseFromRequest(facts)).toEqual({
      rationale: "Requested by Retail Banking for: Answer customer product questions",
      objectives: "Answer customer product questions",
      scope: "Business unit: Retail Banking. Customer impact: direct, advisory. Financial materiality: MEDIUM. Autonomy: LOW.",
      alternativesConsidered: facts.alternativesConsidered,
      costBenefit: facts.costBenefit,
      fairnessEthicsAssessment: facts.fairnessEthicsAssessment
    });
  });

  it("is none when the request has no alternatives, cost-benefit or fairness text", () => {
    expect(businessCaseFromRequest({ ...facts, alternativesConsidered: "  " })).toBeNull();
    expect(businessCaseFromRequest({ ...facts, costBenefit: undefined })).toBeNull();
    expect(businessCaseFromRequest({ ...facts, fairnessEthicsAssessment: "" })).toBeNull();
  });

  it("lets approval through only once the RMCB admin approved it, saying why otherwise", () => {
    expect(businessCaseApprovalRefusal("m-1", ["REJECTED", "APPROVED"])).toBeUndefined();
    expect(businessCaseApprovalRefusal("m-1", ["PROPOSED"])).toMatch(/awaiting the RMCB admin's decision/u);
    expect(businessCaseApprovalRefusal("m-1", ["REJECTED"])).toMatch(/rejected the business case/u);
    expect(businessCaseApprovalRefusal("m-1", [])).toMatch(/has no business case/u);
  });
});

describe("the attestations a deploy needs", () => {
  const now = new Date("2026-10-21T00:00:00Z");
  const required = ["OWNER_ACCOUNTABILITY", "DATA_GOVERNANCE"] as const;

  it("counts only current, valid attestations", () => {
    expect(
      missingAttestations(required, [
        { attestationType: "OWNER_ACCOUNTABILITY", status: "VALID", validFrom: new Date("2026-01-01"), validUntil: null },
        { attestationType: "DATA_GOVERNANCE", status: "VALID", validFrom: new Date("2025-01-01"), validUntil: new Date("2026-01-01") }
      ], now)
    ).toEqual(["DATA_GOVERNANCE"]);
    expect(
      missingAttestations(required, [{ attestationType: "OWNER_ACCOUNTABILITY", status: "REVOKED", validFrom: new Date("2026-01-01") }], now)
    ).toEqual([...required]);
  });

  it("refuses with the missing types named, and not at all when none is missing", () => {
    expect(attestationDeployRefusal("m-1", "HIGH", ["DATA_GOVERNANCE"])).toMatch(/requires the passport attestation DATA_GOVERNANCE/u);
    expect(attestationDeployRefusal("m-1", "HIGH", [])).toBeUndefined();
  });
});

describe("origin and developer from the request's source", () => {
  it("is THIRD_PARTY for a model downloaded or quantized from its publisher, HYBRID for a fine-tune of it", () => {
    expect(originOfRequest({ operationType: "DOWNLOAD" })).toBe("THIRD_PARTY");
    expect(originOfRequest({ operationType: "QUANTIZE" })).toBe("THIRD_PARTY");
    expect(originOfRequest({ operationType: "FINE_TUNE" })).toBe("HYBRID");
  });

  it("names the publisher as the developer of record", () => {
    expect(vendorDeveloperOf("meta-llama/Llama-3.1-8B-Instruct")).toBe("vendor:meta-llama");
    expect(vendorDeveloperOf("hf.co/google/gemma-2-2b")).toBe("vendor:google");
    expect(vendorDeveloperOf("llama3")).toBeUndefined();
  });

  it("files a third-party model as VENDOR or OPEN_SOURCE in the inventory, never INTERNAL", () => {
    expect(ledgerOriginOf({ runtimeTarget: "vllm", license: "apache-2.0", mrmf: { origin: "THIRD_PARTY" } })).toBe("OPEN_SOURCE");
    expect(ledgerOriginOf({ runtimeTarget: "external_openai", license: "apache-2.0", mrmf: { origin: "THIRD_PARTY" } })).toBe("VENDOR");
    expect(ledgerOriginOf({ runtimeTarget: "vllm", license: "llama3.1", mrmf: { origin: "THIRD_PARTY" } })).toBe("VENDOR");
    expect(ledgerOriginOf({ mrmf: { origin: "HYBRID" } })).toBe("HYBRID");
  });
});

describe("the rollback plan of a release (§36)", () => {
  it("names the previous version, and is none for a first release", () => {
    expect(rollbackPlanFor(null)).toBeNull();
    expect(rollbackPlanFor("v-1")).toMatchObject({ rollbackToVersionId: "v-1", triggers: [] });
  });
});

describe("the dataset lineage a Model Factory request states (§28)", () => {
  const statement = {
    datasetName: " Retail FAQ v2 ",
    source: "Exported from the bank's FAQ system",
    legalBasis: "Legitimate interest",
    licence: "Proprietary",
    qualityChecks: ["Duplicates removed", " Reviewed by two analysts "],
    representativenessNotes: "All retail products"
  };

  it("takes every part from the statement, each quality check as its own recorded check", () => {
    expect(datasetLineageFromRequest(statement)).toEqual({
      datasetName: "Retail FAQ v2",
      source: statement.source,
      legalBasis: statement.legalBasis,
      licence: statement.licence,
      qualityChecks: [{ description: "Duplicates removed" }, { description: "Reviewed by two analysts" }],
      representativenessNotes: statement.representativenessNotes
    });
  });

  it("is nothing when a part is missing or blank", () => {
    expect(datasetLineageFromRequest(undefined)).toBeNull();
    expect(datasetLineageFromRequest({ ...statement, licence: "  " })).toBeNull();
    expect(datasetLineageFromRequest({ ...statement, qualityChecks: ["  "] })).toBeNull();
  });
});
