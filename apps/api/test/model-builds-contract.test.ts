import { describe, expect, it } from "vitest";

import {
  BusinessMetadataSchema,
  ModelBuildRequestSchema,
  validateOperationSpecificFields
} from "../src/routes/model-builds.js";

describe("model factory request contract", () => {
  const businessMetadata = {
    businessUnit: "Retail Banking — Customer Support",
    modelOwnerLead: "Priya Sharma (Risk Analyst)",
    operationalIntendedUse: "Customer support query triage and banking advisory chat assistant.",
    targetCustomerImpact: "DIRECT_ADVISORY" as const,
    financialMaterialityLevel: "MEDIUM" as const,
    autonomyLevel: "MEDIUM" as const,
    alternativesConsidered: "Keep the existing FAQ search.",
    costBenefit: "Saves first-line time for one GPU node.",
    fairnessEthicsAssessment: "Answers do not depend on customer demographics."
  };

  const baseRequest = {
    operationType: "DOWNLOAD" as const,
    sourceModelId: "org/open-model",
    targetModelId: "bank-assistant",
    requestedVersion: "1.0.0",
    licenseId: "Apache-2.0",
    businessMetadata,
    config: {}
  };

  describe("BusinessMetadataSchema (RBI MRMF 2026 §19/§26 1st-line intake fields)", () => {
    it("accepts a fully populated business-metadata record", () => {
      expect(BusinessMetadataSchema.safeParse(businessMetadata).success).toBe(true);
    });

    it("requires the alternatives, cost-benefit and fairness assessment of the §26 business case", () => {
      for (const field of ["alternativesConsidered", "costBenefit", "fairnessEthicsAssessment"] as const) {
        expect(BusinessMetadataSchema.safeParse({ ...businessMetadata, [field]: "   " }).success).toBe(false);
        const rest = Object.fromEntries(Object.entries(businessMetadata).filter(([key]) => key !== field));
        expect(BusinessMetadataSchema.safeParse(rest).success).toBe(false);
      }
    });

    it("rejects a request with no businessMetadata at all", () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- destructured only to exclude it from withoutMetadata
      const { businessMetadata: _omit, ...withoutMetadata } = baseRequest;
      expect(ModelBuildRequestSchema.safeParse(withoutMetadata).success).toBe(false);
    });

    it("rejects blank required fields (businessUnit, modelOwnerLead, operationalIntendedUse)", () => {
      expect(BusinessMetadataSchema.safeParse({ ...businessMetadata, businessUnit: "" }).success).toBe(false);
      expect(BusinessMetadataSchema.safeParse({ ...businessMetadata, modelOwnerLead: "  " }).success).toBe(false);
      expect(BusinessMetadataSchema.safeParse({ ...businessMetadata, operationalIntendedUse: "" }).success).toBe(false);
    });

    it("rejects an unrecognized targetCustomerImpact value", () => {
      expect(
        BusinessMetadataSchema.safeParse({ ...businessMetadata, targetCustomerImpact: "SOMETHING_ELSE" }).success
      ).toBe(false);
    });

    it("accepts a request whose businessMetadata is nested correctly", () => {
      expect(ModelBuildRequestSchema.safeParse(baseRequest).success).toBe(true);
    });
  });

  it("requires a declared open-weight license and a constrained model id", () => {
    expect(ModelBuildRequestSchema.safeParse({ ...baseRequest, licenseId: undefined }).success).toBe(false);
    expect(ModelBuildRequestSchema.safeParse({ ...baseRequest, sourceModelId: "https://untrusted.example/model" }).success).toBe(false);
    expect(ModelBuildRequestSchema.safeParse({ ...baseRequest, sourceModelId: "meta/llama 3" }).success).toBe(false);
  });

  it("accepts three-part semantic versions used by model publishers", () => {
    expect(ModelBuildRequestSchema.safeParse({ ...baseRequest, requestedVersion: "3.1.0" }).success).toBe(true);
    expect(ModelBuildRequestSchema.safeParse({ ...baseRequest, requestedVersion: "3.1" }).success).toBe(false);
  });

  it("requires the data and method controls for fine-tuning", () => {
    const parsed = ModelBuildRequestSchema.parse({ ...baseRequest, operationType: "FINE_TUNE" });
    expect(validateOperationSpecificFields(parsed)).toContain("datasetRef");
    expect(validateOperationSpecificFields({ ...parsed, datasetRef: "s3://private-bucket/train.jsonl" })).toContain("fineTuneMethod");
  });

  it("requires the training data statement for fine-tuning, with nothing assumed (§28)", () => {
    const trainingData = {
      datasetName: "Retail FAQ v2",
      source: "Exported from the bank's own FAQ system",
      legalBasis: "Legitimate interest; no customer personal data",
      licence: "Proprietary, internal use",
      qualityChecks: ["Duplicates removed", "Reviewed by two analysts"],
      representativenessNotes: "Covers all retail products; no corporate banking questions."
    };
    const base = { ...baseRequest, operationType: "FINE_TUNE", datasetRef: "dataset://retail-faq-v2", fineTuneMethod: "LORA" };
    const without = ModelBuildRequestSchema.parse(base);
    expect(validateOperationSpecificFields(without)).toContain("trainingData");
    const withData = ModelBuildRequestSchema.parse({ ...base, trainingData });
    expect(validateOperationSpecificFields(withData)).toBeUndefined();
    // A statement with no quality check, or a blank part, is not a statement.
    expect(ModelBuildRequestSchema.safeParse({ ...base, trainingData: { ...trainingData, qualityChecks: [] } }).success).toBe(false);
    expect(ModelBuildRequestSchema.safeParse({ ...base, trainingData: { ...trainingData, legalBasis: "  " } }).success).toBe(false);
    // Other operations may state it, but are not required to.
    expect(validateOperationSpecificFields(ModelBuildRequestSchema.parse({ ...baseRequest, operationType: "DOWNLOAD" }))).toBeUndefined();
  });

  it("requires a quantization method for quantized variants", () => {
    const parsed = ModelBuildRequestSchema.parse({ ...baseRequest, operationType: "QUANTIZE" });
    expect(validateOperationSpecificFields(parsed)).toContain("quantization");
    expect(validateOperationSpecificFields({ ...parsed, quantization: "AWQ" })).toBeUndefined();
  });
});
