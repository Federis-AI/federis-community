import { describe, expect, it, vi } from "vitest";

import { ModelMrmfMetadataSchema } from "@federis/contracts";

import {
  calculateMrmfRiskTier,
  evaluateModelDeploymentEligibility,
  evaluateSegregationOfDuties,
  InferenceGatewayCatalogReloader,
  MlflowModelGovernanceProvider
} from "../src/infrastructure/model-governance.js";

describe("MLflow model governance adapter", () => {
  it("calculates RBI MRMF risk tier without dilution", () => {
    expect(
      calculateMrmfRiskTier({
        materiality: "HIGH",
        complexity: "LOW",
        autonomy: "LOW"
      })
    ).toBe("HIGH");
    expect(
      calculateMrmfRiskTier({
        materiality: "HIGH",
        complexity: "HIGH",
        autonomy: "LOW"
      })
    ).toBe("CRITICAL");
    expect(
      calculateMrmfRiskTier({
        materiality: "LOW",
        complexity: "CRITICAL",
        autonomy: "LOW"
      })
    ).toBe("CRITICAL");
  });

  it("blocks deployment when model ledger MRMF gates are incomplete", () => {
    const baseModel = {
      id: "external-foundation-model",
      displayName: "External Foundation Model",
      status: "APPROVED" as const,
      runtimeTarget: "external_openai" as const,
      providerModelId: "external/model",
      tensorParallelSize: 1,
      pipelineParallelSize: 1,
      minClearance: "PUBLIC" as const,
      approvedBy: "Model Risk Committee",
      approvedAt: "2026-07-13T00:00:00.000Z",
      accessScope: "RESTRICTED" as const,
      notes: [],
      mrmf: ModelMrmfMetadataSchema.parse({
        origin: "THIRD_PARTY",
        lifecycleState: "ACTIVE",
        riskTier: "LOW",
        materiality: "HIGH",
        complexity: "HIGH",
        autonomy: "LOW",
        tierRationale: "Incorrectly diluted external model risk.",
        businessOwner: "Digital Banking",
        modelDeveloper: "External vendor",
        independentValidator: "Model Risk",
        approver: "RMCB",
        oversightApprovalStatus: "PENDING",
        explainabilityScore: 0.25,
        autoUpdateGuardrailStatus: "FAIL",
        vendorDueDiligenceStatus: "WATCH",
        contractualAuditRights: false,
        exitStrategyDocumented: false
      })
    };

    const result = evaluateModelDeploymentEligibility(baseModel);

    expect(result.eligible).toBe(false);
    expect(result.reasons.join(" ")).toContain("anti-dilution");
    expect(result.reasons.join(" ")).toContain("vendor due diligence");
    expect(result.reasons.join(" ")).toContain("Automatic update guardrail");
  });

  it("allows deployment for active approved model with complete MRMF controls", () => {
    const result = evaluateModelDeploymentEligibility({
      id: "federis-secure-mini",
      displayName: "Federis Secure Mini",
      status: "APPROVED",
      runtimeTarget: "vllm",
      providerModelId: "federis/secure-mini",
      tensorParallelSize: 1,
      pipelineParallelSize: 1,
      minClearance: "SECRET",
      approvedBy: "Model Risk Committee",
      approvedAt: "2026-07-13T00:00:00.000Z",
      accessScope: "RESTRICTED" as const,
      notes: [],
      mrmf: ModelMrmfMetadataSchema.parse({
        origin: "INTERNAL",
        lifecycleState: "ACTIVE",
        riskTier: "MEDIUM",
        materiality: "MEDIUM",
        complexity: "MEDIUM",
        autonomy: "LOW",
        tierRationale: "Bank employee assistant with governed RAG and human accountability.",
        businessOwner: "Digital Banking",
        modelDeveloper: "Federis Model Engineering",
        independentValidator: "Model Risk Validation",
        approver: "Model Risk Committee",
        upstreamDependencies: ["model-ledger"],
        downstreamConsumers: ["ai-assistant"],
        annualReviewDueAt: "2027-07-13T00:00:00.000Z",
        validationReportFinalizedAt: "2026-07-13T00:00:00.000Z",
        explainabilityScore: 0.72,
        xaiMethods: ["grounded evidence scoring"],
        driftStatus: "PASS",
        redTeamStatus: "PASS",
        autoUpdateGuardrailStatus: "PASS",
        killSwitchEnabled: true,
        humanOverrideRatePercent: 2,
        vendorDueDiligenceStatus: "PASS",
        contractualAuditRights: true,
        exitStrategyDocumented: true
      })
    });

    expect(result).toMatchObject({ eligible: true, reasons: [] });
  });

  it("maps MLflow model versions into the Federis AI approved model catalog", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            model_versions: [
              {
                name: "federis-frontier-review",
                version: "7",
                current_stage: "Production",
                source: "models:/federis-frontier-review/7",
                last_updated_timestamp: 1_777_777_777_000,
                tags: [
                  {
                    key: "federis.display_name",
                    value: "Federis Frontier Review"
                  },
                  { key: "federis.runtime_target", value: "vllm" },
                  {
                    key: "federis.provider_model_id",
                    value: "mistralai/Mistral-7B-Instruct-v0.3"
                  },
                  { key: "federis.tensor_parallel_size", value: "2" },
                  { key: "federis.min_clearance", value: "SECRET" },
                  { key: "federis.approved_by", value: "Model Risk Committee" }
                ]
              }
            ]
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json"
            }
          }
        )
    );
    const provider = new MlflowModelGovernanceProvider({
      baseUrl: "http://mlflow.model-governance.svc.cluster.local:5000",
      timeoutMs: 1_000,
      fetcher
    });

    const catalog = await provider.getModelCatalog();

    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0]).toMatchObject({
      id: "federis-frontier-review",
      displayName: "Federis Frontier Review",
      status: "APPROVED",
      runtimeTarget: "vllm",
      providerModelId: "mistralai/Mistral-7B-Instruct-v0.3",
      tensorParallelSize: 2,
      minClearance: "SECRET",
      approvedBy: "Model Risk Committee"
    });
    expect(fetcher).toHaveBeenCalledWith(
      "http://mlflow.model-governance.svc.cluster.local:5000/api/2.0/mlflow/model-versions/search",
      expect.objectContaining({
        method: "POST"
      })
    );
  });

  it("falls back to the MLflow GET search API when POST search is not supported", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error_code: "ENDPOINT_NOT_FOUND" }), {
          status: 404,
          headers: {
            "content-type": "application/json"
          }
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model_versions: [
              {
                name: "federis-fraud-risk",
                version: "1",
                current_stage: "Production",
                source: "models:/federis-fraud-risk/1",
                tags: [
                  {
                    key: "federis.display_name",
                    value: "BankHQ Fraud Risk Analyst"
                  },
                  { key: "federis.runtime_target", value: "vllm" },
                  {
                    key: "federis.provider_model_id",
                    value: "qwen2.5-0.5b-instruct"
                  },
                  { key: "federis.min_clearance", value: "SECRET" },
                  {
                    key: "federis.approved_by",
                    value: "BankHQ Model Risk Committee"
                  }
                ]
              }
            ]
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json"
            }
          }
        )
      );
    const provider = new MlflowModelGovernanceProvider({
      baseUrl: "http://mlflow.model-governance.svc.cluster.local:5000",
      timeoutMs: 1_000,
      fetcher
    });

    const catalog = await provider.getModelCatalog();

    expect(catalog.models[0]).toMatchObject({
      id: "federis-fraud-risk",
      displayName: "BankHQ Fraud Risk Analyst",
      runtimeTarget: "vllm",
      providerModelId: "qwen2.5-0.5b-instruct"
    });
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "http://mlflow.model-governance.svc.cluster.local:5000/api/2.0/mlflow/model-versions/search?max_results=1000",
      expect.objectContaining({
        method: "GET"
      })
    );
  });

  it("returns only the latest version of each governed model", async () => {
    const fetcher = vi.fn(async () =>
      new Response(
        JSON.stringify({
          model_versions: [
            {
              name: "federis-secure-mini",
              version: "1",
              source: "file:///mlflow/old",
              tags: [{ key: "federis.provider_model_id", value: "obsolete-model" }]
            },
            {
              name: "federis-secure-mini",
              version: "2",
              source: "file:///mlflow/current",
              tags: [
                { key: "federis.runtime_target", value: "vllm" },
                { key: "federis.provider_model_id", value: "qwen2.5-0.5b-instruct" }
              ]
            }
          ]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    const provider = new MlflowModelGovernanceProvider({
      baseUrl: "http://mlflow.model-governance.svc.cluster.local:5000",
      timeoutMs: 1_000,
      fetcher
    });

    const catalog = await provider.getModelCatalog();

    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0]).toMatchObject({
      id: "federis-secure-mini",
      runtimeTarget: "vllm",
      providerModelId: "qwen2.5-0.5b-instruct"
    });
  });

  it("publishes catalog reloads to the inference gateway with bearer auth", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: "reloaded" }), {
          status: 200,
          headers: {
            "content-type": "application/json"
          }
        })
    );
    const reloader = new InferenceGatewayCatalogReloader({
      reloadUrl:
        "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/catalog/reload",
      timeoutMs: 1_000,
      fetcher,
      authToken: "gateway-token"
    });

    await reloader.reload({
      catalogVersion: "mlflow-test",
      updatedAt: "2026-05-10T00:00:00.000Z",
      models: [
        {
          id: "federis-frontier-review",
          displayName: "Federis Frontier Review",
          status: "APPROVED",
          runtimeTarget: "mock",
          providerModelId: "federis-frontier-review",
          tensorParallelSize: 1,
          pipelineParallelSize: 1,
          minClearance: "SECRET",
          approvedBy: "Model Risk Committee",
          approvedAt: "2026-05-10T00:00:00.000Z",
          accessScope: "RESTRICTED",
          notes: [],
          mrmf: ModelMrmfMetadataSchema.parse({})
        }
      ]
    });

    expect(fetcher).toHaveBeenCalledWith(
      "http://federis-inference-gateway.inference-services.svc.cluster.local:8081/v1/catalog/reload",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer gateway-token"
        })
      })
    );
  });

  it("enforces segregation of duties (developer != validator != approver)", () => {
    const mrmfConflict = ModelMrmfMetadataSchema.parse({
      riskTier: "HIGH",
      modelDeveloper: "alice@bank.com",
      independentValidator: "alice@bank.com",
      approver: "rmcb@bank.com"
    });
    const result = evaluateSegregationOfDuties(mrmfConflict);
    expect(result.valid).toBe(false);
    expect(result.conflicts[0]).toContain("developer (alice@bank.com) cannot be the independent validator");

    const mrmfValid = ModelMrmfMetadataSchema.parse({
      riskTier: "HIGH",
      modelDeveloper: "alice@bank.com",
      independentValidator: "bob@bank.com",
      approver: "rmcb@bank.com"
    });
    const validResult = evaluateSegregationOfDuties(mrmfValid);
    expect(validResult.valid).toBe(true);
    expect(validResult.conflicts).toHaveLength(0);
  });

  it("flags an RMCB admin who both submitted the fairness/hallucination evidence and signed oversight approval on the same model", () => {
    const selfValidatedFairness = ModelMrmfMetadataSchema.parse({
      riskTier: "HIGH",
      oversightApprovedBy: "rmcb-admin-1@bank.com",
      fairnessEvaluatedBy: "rmcb-admin-1@bank.com"
    });
    const fairnessResult = evaluateSegregationOfDuties(selfValidatedFairness);
    expect(fairnessResult.valid).toBe(false);
    expect(fairnessResult.conflicts[0]).toContain("cannot be the same person who submitted the fairness evaluation");

    const selfValidatedHallucination = ModelMrmfMetadataSchema.parse({
      riskTier: "HIGH",
      oversightApprovedBy: "rmcb-admin-1@bank.com",
      hallucinationEvaluatedBy: "rmcb-admin-1@bank.com"
    });
    const hallucinationResult = evaluateSegregationOfDuties(selfValidatedHallucination);
    expect(hallucinationResult.valid).toBe(false);
    expect(hallucinationResult.conflicts[0]).toContain("cannot be the same person who submitted the hallucination benchmark");

    const distinctActors = ModelMrmfMetadataSchema.parse({
      riskTier: "HIGH",
      oversightApprovedBy: "rmcb-admin-1@bank.com",
      fairnessEvaluatedBy: "validator@bank.com",
      hallucinationEvaluatedBy: "validator@bank.com"
    });
    expect(evaluateSegregationOfDuties(distinctActors).valid).toBe(true);
  });
});
