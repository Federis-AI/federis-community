import { describe, expect, it } from "vitest";

import { ModelMrmfMetadataSchema, type ApprovedModelRecord, type ModelLifecycleStageEvidence } from "@federis/contracts";

import { buildRegulatoryCoverage, type GovernanceArtifactEvidence } from "../src/routes/admin.js";

// Step 7 (approval record issuance): buildRegulatoryCoverage's MRMF-13
// control surfaces the independently-signed governance-artifact record
// (governance-artifacts.ts) — not just a status string, an actual
// signature/signer/digest — and MRMF-05/MRMF-08 now include the RMCB
// signer identity and hallucination-benchmark status respectively. These
// are unit tests of the pure aggregation logic, independent of the
// Postgres-backed lookup that feeds it in the real endpoint handler.

const baseMrmf = (overrides: Record<string, unknown> = {}) =>
  ModelMrmfMetadataSchema.parse({
    lifecycleState: "ACTIVE",
    riskTier: "HIGH",
    materiality: "HIGH",
    complexity: "MEDIUM",
    autonomy: "LOW",
    businessOwner: "Retail Banking Risk Office",
    modelDeveloper: "Model Dev Team",
    independentValidator: "Independent Validation",
    approver: "Platform Admin",
    explainabilityScore: 0.8,
    xaiMethods: ["SHAP"],
    oosEvaluationStatus: "PASS",
    fairnessEvaluationStatus: "PASS",
    hallucinationEvaluationStatus: "PASS",
    redTeamStatus: "PASS",
    ...overrides
  });

const baseModel = (mrmfOverrides: Record<string, unknown> = {}): ApprovedModelRecord => ({
  id: "test-model",
  displayName: "Test Model",
  status: "APPROVED",
  runtimeTarget: "vllm",
  providerModelId: "test/model-v1",
  tensorParallelSize: 1,
  pipelineParallelSize: 1,
  minClearance: "SECRET",
  approvedBy: "admin",
  approvedAt: new Date().toISOString(),
  accessScope: "RESTRICTED",
  notes: [],
  mrmf: baseMrmf(mrmfOverrides)
});

const emptyStages: ModelLifecycleStageEvidence[] = [];

const baseInput = (extra: {
  governanceArtifact?: GovernanceArtifactEvidence | null;
  governanceArtifactLookupAvailable?: boolean;
  mrmfOverrides?: Record<string, unknown>;
} = {}) => ({
  model: baseModel(extra.mrmfOverrides ?? {}),
  lifecycleStages: emptyStages,
  releaseCount: 0,
  approvalCount: 0,
  auditEventCount: 0,
  governanceArtifact: extra.governanceArtifact ?? null,
  governanceArtifactLookupAvailable: extra.governanceArtifactLookupAvailable ?? false
});

describe("buildRegulatoryCoverage — MRMF-13 (independently signed artifact record)", () => {
  it("reports WATCH with an explicit 'unavailable in this deployment mode' reason when the lookup could not be performed at all", () => {
    const coverage = buildRegulatoryCoverage(baseInput({ governanceArtifactLookupAvailable: false }));
    const control = coverage.find((c) => c.controlId === "MRMF-13");
    expect(control?.evidenceStatus).toBe("WATCH");
    expect(control?.evidence).toContain("governance_artifact_lookup_unavailable_in_this_deployment_mode");
  });

  it("reports WATCH with a distinct 'not found' reason when the lookup ran but found no approved artifact", () => {
    const coverage = buildRegulatoryCoverage(baseInput({ governanceArtifactLookupAvailable: true, governanceArtifact: null }));
    const control = coverage.find((c) => c.controlId === "MRMF-13");
    expect(control?.evidenceStatus).toBe("WATCH");
    expect(control?.evidence).toContain("no_approved_governance_artifact_found_for_this_model");
  });

  it("reports PASS with the full signature evidence when an approved governance artifact is found", () => {
    const artifact: GovernanceArtifactEvidence = {
      artifactId: "11111111-1111-1111-1111-111111111111",
      digest: "sha256:" + "a".repeat(64),
      signatureAlgorithm: "HMAC-SHA256",
      signerKeyId: "federis-artifact-admission-key",
      approvedBy: "model-validator-1",
      approvedAt: "2026-08-01T00:00:00.000Z"
    };
    const coverage = buildRegulatoryCoverage(baseInput({ governanceArtifactLookupAvailable: true, governanceArtifact: artifact }));
    const control = coverage.find((c) => c.controlId === "MRMF-13");
    expect(control?.evidenceStatus).toBe("PASS");
    expect(control?.evidence).toEqual(
      expect.arrayContaining([
        `artifact_id=${artifact.artifactId}`,
        `digest=${artifact.digest}`,
        `signature_algorithm=${artifact.signatureAlgorithm}`,
        `signer_key_id=${artifact.signerKeyId}`,
        `signed_approved_by=${artifact.approvedBy}`,
        `signed_approved_at=${artifact.approvedAt}`
      ])
    );
  });
});

describe("buildRegulatoryCoverage — MRMF-05 RMCB signer identity", () => {
  it("includes oversight_approved_by/at fields even when unset", () => {
    const coverage = buildRegulatoryCoverage(baseInput());
    const control = coverage.find((c) => c.controlId === "MRMF-05");
    expect(control?.evidence.some((e) => e.startsWith("oversight_approved_by=not_set"))).toBe(true);
    expect(control?.evidence.some((e) => e.startsWith("oversight_approved_at=not_set"))).toBe(true);
  });

  it("surfaces the real RMCB signer once recorded", () => {
    const coverage = buildRegulatoryCoverage(
      baseInput({
        mrmfOverrides: {
          oversightApprovalStatus: "APPROVED",
          oversightApprovedBy: "rmcb-admin-7",
          oversightApprovedAt: "2026-08-05T00:00:00.000Z"
        }
      })
    );
    const control = coverage.find((c) => c.controlId === "MRMF-05");
    expect(control?.evidence).toContain("oversight_approved_by=rmcb-admin-7");
    expect(control?.evidence).toContain("oversight_approved_at=2026-08-05T00:00:00.000Z");
  });
});

describe("buildRegulatoryCoverage — MRMF-08 hallucination status wiring", () => {
  it("PASSes trustworthiness when hallucination status is PASS alongside the other trust controls", () => {
    const coverage = buildRegulatoryCoverage(baseInput({ mrmfOverrides: { hallucinationEvaluationStatus: "PASS" } }));
    const control = coverage.find((c) => c.controlId === "MRMF-08");
    expect(control?.evidenceStatus).toBe("PASS");
    expect(control?.evidence).toContain("hallucination_status=PASS");
  });

  it("drops trustworthiness to WATCH — not a silent PASS — when hallucination status is FAIL", () => {
    const coverage = buildRegulatoryCoverage(baseInput({ mrmfOverrides: { hallucinationEvaluationStatus: "FAIL" } }));
    const control = coverage.find((c) => c.controlId === "MRMF-08");
    expect(control?.evidenceStatus).toBe("WATCH");
  });

  it("drops trustworthiness to WATCH when hallucination status has never been assessed", () => {
    const coverage = buildRegulatoryCoverage(baseInput({ mrmfOverrides: { hallucinationEvaluationStatus: "NOT_ASSESSED" } }));
    const control = coverage.find((c) => c.controlId === "MRMF-08");
    expect(control?.evidenceStatus).toBe("WATCH");
  });
});
