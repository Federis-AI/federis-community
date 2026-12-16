import type { RequestContext } from "@federis/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  OpaPolicyEngine,
  RuleBasedPolicyEngine
} from "../src/infrastructure/policy-engine.js";

const engine = new RuleBasedPolicyEngine();

const buildContext = (overrides?: Partial<RequestContext>): RequestContext => ({
  requestId: "req_policy_test",
  userId: "analyst_l2_india",
  question: "Summarize drone activity in the western corridor.",
  targetRegion: "IN",
  requestedClassification: "SECRET",
  requestedModel: "federis-secure-mini",
  user: {
    id: "analyst_l2_india",
    displayName: "Anaya Sharma",
    role: "ANALYST_L2",
    tenantId: "tenant_federis_internal",
    workspaceIds: ["workspace_mission_ops"],
    allowedDataDomains: ["domain_air_surveillance"],
    region: "IN",
    assignedRegions: ["IN"],
    department: "Air Surveillance Directorate",
    clearance: "SECRET",
    allowedModels: ["federis-secure-mini"]
  },
  subject: {
    userId: "analyst_l2_india",
    role: "ANALYST_L2",
    primaryRegion: "IN",
    assignedRegions: ["IN"],
    department: "Air Surveillance Directorate",
    clearance: "SECRET",
    allowedModels: ["federis-secure-mini"]
  },
  resource: {
    question: "Summarize drone activity in the western corridor.",
    tenantId: "tenant_federis_internal",
    workspaceId: "workspace_mission_ops",
    dataDomainId: "domain_air_surveillance",
    targetRegion: "IN",
    requestedClassification: "SECRET",
    requestedModel: "federis-secure-mini"
  },
  environment: {
    stage: "STAGE_3",
    secureProcessing: true,
    requestOrigin: "operator-console",
    evaluatedAt: "2026-04-21T17:00:00.000Z"
  },
  ...overrides
});

describe("RuleBasedPolicyEngine", () => {
  it("admits active approved models from the governed model ledger", async () => {
    const governedEngine = new RuleBasedPolicyEngine({
      getOperations: vi.fn().mockResolvedValue(null),
      getModelCatalog: vi.fn().mockResolvedValue({
        catalogVersion: "test",
        updatedAt: "2026-07-30T00:00:00.000Z",
        models: [
          {
            id: "federis-catalog-only-test-model",
            displayName: "Azure AI Foundry Kimi",
            status: "APPROVED",
            runtimeTarget: "vllm",
            providerModelId: "kimi-k2-7-code",
            minClearance: "PUBLIC",
            approvedBy: "Model Risk Committee",
            approvedAt: "2026-07-29T00:00:00.000Z",
            notes: [],
            mrmf: {
              lifecycleState: "ACTIVE",
              productionSuspended: false
            }
          }
        ]
      })
    } as never);
    const decision = await governedEngine.evaluate(
      buildContext({
        requestedClassification: "PUBLIC",
        requestedModel: "federis-catalog-only-test-model",
        user: {
          ...buildContext().user,
          allowedModels: ["federis-catalog-only-test-model"]
        },
        subject: {
          ...buildContext().subject,
          allowedModels: ["federis-catalog-only-test-model"]
        },
        resource: {
          ...buildContext().resource,
          requestedClassification: "PUBLIC",
          requestedModel: "federis-catalog-only-test-model"
        }
      })
    );

    expect(decision.outcome).toBe("ALLOW");
    expect(
      decision.ruleResults.find((rule) => rule.policyId === "policy_governed_model_ledger")
        ?.status
    ).toBe("PASSED");
  });

  it("allows an analyst L2 request for India SECRET workflow", async () => {
    const decision = await engine.evaluate(buildContext());

    expect(decision.outcome).toBe("ALLOW");
    expect(decision.constraints.allowedRegions).toEqual(["IN"]);
    expect(decision.ruleResults.some((rule) => rule.status === "FAILED")).toBe(false);
  });

  it("denies analyst L2 access to TOP_SECRET material", async () => {
    const decision = await engine.evaluate(
      buildContext({
        requestedClassification: "TOP_SECRET",
        resource: {
          question: "Provide compartmented asset placement summary.",
          tenantId: "tenant_federis_internal",
          workspaceId: "workspace_mission_ops",
          dataDomainId: "domain_air_surveillance",
          targetRegion: "IN",
          requestedClassification: "TOP_SECRET",
          requestedModel: "federis-secure-mini"
        }
      })
    );

    expect(decision.outcome).toBe("DENY");
    expect(
      decision.ruleResults.find((rule) => rule.title === "Clearance ceiling")?.status
    ).toBe("FAILED");
  });

  it("denies cross-region retrieval for a restricted analyst", async () => {
    const decision = await engine.evaluate(
      buildContext({
        targetRegion: "US",
        resource: {
          question: "Show Pacific ISR posture.",
          tenantId: "tenant_federis_internal",
          workspaceId: "workspace_mission_ops",
          dataDomainId: "domain_air_surveillance",
          targetRegion: "US",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-mini"
        }
      })
    );

    expect(decision.outcome).toBe("DENY");
    expect(
      decision.ruleResults.find(
        (rule) => rule.policyId === "policy_cross_region_retrieval_blocked"
      )?.status
    ).toBe("FAILED");
  });

  it("denies requests that cross tenant boundaries", async () => {
    const decision = await engine.evaluate(
      buildContext({
        user: {
          id: "analyst_l2_india",
          displayName: "Anaya Sharma",
          role: "ANALYST_L2",
          tenantId: "tenant_federis_internal",
          workspaceIds: ["workspace_mission_ops"],
          allowedDataDomains: ["domain_air_surveillance"],
          region: "IN",
          assignedRegions: ["IN"],
          department: "Air Surveillance Directorate",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini"]
        },
        resource: {
          question: "Summarize drone activity in the western corridor.",
          tenantId: "tenant_coalition_demo",
          workspaceId: "workspace_mission_ops",
          dataDomainId: "domain_air_surveillance",
          targetRegion: "IN",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-mini"
        }
      })
    );

    expect(decision.outcome).toBe("DENY");
    expect(
      decision.ruleResults.find((rule) => rule.policyId === "policy_tenant_isolation")
        ?.status
    ).toBe("FAILED");
  });

  it("denies requests outside the subject data-domain entitlement when the subject has real (but different) domain access — a genuine boundary violation, not an unprovisioned account", async () => {
    const decision = await engine.evaluate(
      buildContext({
        user: {
          id: "analyst_l2_india",
          displayName: "Anaya Sharma",
          role: "ANALYST_L2",
          tenantId: "tenant_federis_internal",
          workspaceIds: ["workspace_mission_ops"],
          allowedDataDomains: ["domain_air_surveillance"],
          region: "IN",
          assignedRegions: ["IN"],
          department: "Air Surveillance Directorate",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini"]
        },
        resource: {
          question: "Summarize governance policy posture.",
          tenantId: "tenant_federis_internal",
          workspaceId: "workspace_mission_ops",
          dataDomainId: "domain_governance",
          targetRegion: "IN",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-mini"
        }
      })
    );

    expect(decision.outcome).toBe("DENY");
    expect(
      decision.ruleResults.find(
        (rule) => rule.policyId === "policy_data_domain_isolation"
      )?.status
    ).toBe("FAILED");
  });

  it("constrains (not denies) a request from a user with no data domain assigned yet — the default state for a freshly JIT-provisioned employee", async () => {
    const decision = await engine.evaluate(
      buildContext({
        user: {
          id: "new_employee_2",
          displayName: "New Employee",
          role: "ANALYST_L2",
          tenantId: "tenant_federis_internal",
          workspaceIds: ["workspace_mission_ops"],
          allowedDataDomains: undefined,
          region: "IN",
          assignedRegions: ["IN"],
          department: "Enterprise AI Users",
          clearance: "PUBLIC",
          allowedModels: ["federis-secure-mini"]
        },
        resource: {
          question: "What is Federis AI?",
          tenantId: "tenant_federis_internal",
          workspaceId: "workspace_mission_ops",
          dataDomainId: "domain_governance",
          targetRegion: "IN",
          requestedClassification: "PUBLIC",
          requestedModel: "federis-secure-mini"
        }
      })
    );

    // A missing data-domain grant must not block the request outright —
    // only retrieval. See policy-engine.ts's policy_data_domain_isolation
    // branch and constraints.retrievalAllowed.
    expect(decision.outcome).toBe("ALLOW_WITH_CONSTRAINTS");
    expect(
      decision.ruleResults.find(
        (rule) => rule.policyId === "policy_data_domain_isolation"
      )?.status
    ).toBe("CONSTRAINED");
    expect(decision.constraints.retrievalAllowed).toBe(false);
  });

  it("constrains (not denies) a request from a user with no workspace assigned yet — the default state for a freshly JIT-provisioned employee", async () => {
    const decision = await engine.evaluate(
      buildContext({
        user: {
          id: "new_employee",
          displayName: "New Employee",
          role: "ANALYST_L2",
          tenantId: "tenant_federis_internal",
          workspaceIds: undefined,
          allowedDataDomains: ["domain_governance"],
          region: "IN",
          assignedRegions: ["IN"],
          department: "Enterprise AI Users",
          clearance: "PUBLIC",
          allowedModels: ["federis-secure-mini"]
        },
        resource: {
          question: "What is Federis AI?",
          tenantId: "tenant_federis_internal",
          workspaceId: "workspace_mission_ops",
          dataDomainId: "domain_governance",
          targetRegion: "IN",
          requestedClassification: "PUBLIC",
          requestedModel: "federis-secure-mini"
        }
      })
    );

    expect(decision.outcome).toBe("ALLOW_WITH_CONSTRAINTS");
    expect(
      decision.ruleResults.find(
        (rule) => rule.policyId === "policy_workspace_entitlement"
      )?.status
    ).toBe("CONSTRAINED");
    expect(decision.constraints.retrievalAllowed).toBe(false);
  });

  it("denies restricted operational models for unapproved roles", async () => {
    const decision = await engine.evaluate(
      buildContext({
        userId: "intelligence_reviewer",
        requestedModel: "federis-secure-ops",
        user: {
          id: "intelligence_reviewer",
          displayName: "Dana Iyer",
          role: "INTELLIGENCE_REVIEWER",
          tenantId: "tenant_federis_internal",
          workspaceIds: ["workspace_mission_ops"],
          allowedDataDomains: ["domain_air_surveillance"],
          region: "US",
          assignedRegions: ["US"],
          department: "Coalition Intelligence Cell",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini"]
        },
        subject: {
          userId: "intelligence_reviewer",
          role: "INTELLIGENCE_REVIEWER",
          primaryRegion: "US",
          assignedRegions: ["US"],
          department: "Coalition Intelligence Cell",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini"]
        },
        resource: {
          question: "Provide Pacific theater operational summary.",
          tenantId: "tenant_federis_internal",
          workspaceId: "workspace_mission_ops",
          dataDomainId: "domain_air_surveillance",
          targetRegion: "US",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-ops"
        },
        targetRegion: "US"
      })
    );

    expect(decision.outcome).toBe("DENY");
    expect(
      decision.ruleResults.find((rule) => rule.title === "Role-based model access")
        ?.status
    ).toBe("FAILED");
  });

  it("denies junior analyst access to the high-risk AML agent", async () => {
    const decision = await engine.evaluate(
      buildContext({
        userId: "bank_junior_risk_analyst",
        requestedModel: "federis-aml-high-risk-agent",
        question: "Run a high-risk AML investigation workflow for this counterparty.",
        user: {
          id: "bank_junior_risk_analyst",
          displayName: "Junior Risk Analyst",
          role: "ANALYST_L2",
          tenantId: "tenant_bankhq",
          workspaceIds: ["workspace_retail_banking"],
          allowedDataDomains: ["domain_retail_lending"],
          region: "IN",
          assignedRegions: ["IN"],
          department: "Retail Risk",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini", "federis-fraud-risk"]
        },
        subject: {
          userId: "bank_junior_risk_analyst",
          role: "ANALYST_L2",
          primaryRegion: "IN",
          assignedRegions: ["IN"],
          department: "Retail Risk",
          clearance: "SECRET",
          allowedModels: ["federis-secure-mini", "federis-fraud-risk"]
        },
        resource: {
          question: "Run a high-risk AML investigation workflow for this counterparty.",
          tenantId: "tenant_bankhq",
          workspaceId: "workspace_retail_banking",
          dataDomainId: "domain_retail_lending",
          targetRegion: "IN",
          requestedClassification: "SECRET",
          requestedModel: "federis-aml-high-risk-agent"
        }
      })
    );

    expect(decision.outcome).toBe("DENY");
    expect(
      decision.ruleResults.find(
        (rule) => rule.policyId === "policy_high_risk_aml_agent_role_gate"
      )?.status
    ).toBe("FAILED");
  });

  it("denies ANALYST_L2 requests outside business hours when not in STAGE_3", async () => {
    const decision = await engine.evaluate(
      buildContext({
        environment: {
          stage: "STAGE_9",
          secureProcessing: true,
          requestOrigin: "operator-console",
          evaluatedAt: "2026-04-21T02:30:00.000Z",
          requestHourUTC: 2,
          requestDayOfWeek: 1
        }
      })
    );

    expect(decision.outcome).toBe("DENY");
    expect(
      decision.ruleResults.find(
        (rule) => rule.policyId === "policy_business_hours_enforcement"
      )?.status
    ).toBe("FAILED");
    expect(
      decision.reasons.some((r) => r.includes("business hours"))
    ).toBe(true);
  });

  it("allows policy admin cross-region access with explicit constraints", async () => {
    const decision = await engine.evaluate(
      buildContext({
        userId: "policy_admin",
        targetRegion: "US",
        requestedModel: "federis-strategic-review",
        user: {
          id: "policy_admin",
          displayName: "Meera Narayanan",
          role: "POLICY_ADMIN",
          tenantId: "tenant_federis_internal",
          workspaceIds: ["workspace_mission_ops"],
          allowedDataDomains: ["domain_air_surveillance"],
          region: "GLOBAL",
          assignedRegions: ["IN", "US", "EU"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: [
            "federis-secure-mini",
            "federis-secure-ops",
            "federis-strategic-review"
          ]
        },
        subject: {
          userId: "policy_admin",
          role: "POLICY_ADMIN",
          primaryRegion: "GLOBAL",
          assignedRegions: ["IN", "US", "EU"],
          department: "Platform Governance Office",
          clearance: "TOP_SECRET",
          allowedModels: [
            "federis-secure-mini",
            "federis-secure-ops",
            "federis-strategic-review"
          ]
        },
        resource: {
          question: "Provide Pacific ISR governance review.",
          tenantId: "tenant_federis_internal",
          workspaceId: "workspace_mission_ops",
          dataDomainId: "domain_air_surveillance",
          targetRegion: "US",
          requestedClassification: "SECRET",
          requestedModel: "federis-strategic-review"
        }
      })
    );

    expect(decision.outcome).toBe("ALLOW_WITH_CONSTRAINTS");
    expect(decision.constraints.requiredControls).toContain("governance_override");
    expect(
      decision.ruleResults.find(
        (rule) => rule.policyId === "policy_governance_override_audit"
      )?.status
    ).toBe("CONSTRAINED");
  });
});

describe("OpaPolicyEngine", () => {
  it("accepts an OPA decision when it matches the stable policy contract", async () => {
    const context = buildContext();
    const expectedDecision = await engine.evaluate(context);
    const fetcher = vi.fn(async () =>
      new Response(JSON.stringify({ result: expectedDecision }), {
        status: 200,
        headers: {
          "content-type": "application/json"
        }
      })
    );
    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher
    });

    const decision = await opaEngine.evaluate(context);

    expect(decision.outcome).toBe("ALLOW");
    // OpaPolicyEngine enriches the outgoing context with a resolved
    // verificationStatus (defaults to VERIFIED with no adminRegistry) before
    // sending it to OPA — see resolveVerificationStatus in policy-engine.ts.
    const enrichedContext = {
      ...context,
      user: { ...context.user, verificationStatus: "VERIFIED" }
    };
    expect(fetcher).toHaveBeenCalledWith(
      new URL(
        "/v1/data/federis/control_plane/decision",
        "http://opa.local:8181"
      ),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ input: enrichedContext })
      })
    );
  });

  it("falls back to built-in engine when OPA is unavailable", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("connection refused");
    });
    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 10,
      fetcher
    });

    const decision = await opaEngine.evaluate(buildContext());

    expect(decision.outcome).toBe("ALLOW");
  });

  it("falls back to built-in engine when OPA returns an invalid decision contract", async () => {
    const fetcher = vi.fn(async () =>
      new Response(JSON.stringify({ result: { outcome: "ALLOW" } }), {
        status: 200,
        headers: {
          "content-type": "application/json"
        }
      })
    );
    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher
    });

    const decision = await opaEngine.evaluate(buildContext());

    expect(decision.outcome).toBe("ALLOW");
  });
});

describe("RuleBasedPolicyEngine — RBI FREE-AI advisory overlay and verification status", () => {
  it("denies unverified users requesting more than the 2000 token limit", async () => {
    const adminRegistry = {
      getOperations: vi.fn().mockResolvedValue({
        policies: [],
        users: [{ id: "analyst_l2_india", status: "PENDING" }]
      })
    } as never;
    const unverifiedEngine = new RuleBasedPolicyEngine(adminRegistry);

    const decision = await unverifiedEngine.evaluate(
      buildContext({
        resource: { ...buildContext().resource, requestedTokens: 5000 }
      })
    );

    expect(decision.outcome).toBe("DENY");
    expect(
      decision.ruleResults.find((rule) => rule.policyId === "rbi_token_limit_unverified")
        ?.status
    ).toBe("FAILED");
  });

  it("allows unverified users within the 2000 token limit", async () => {
    const adminRegistry = {
      getOperations: vi.fn().mockResolvedValue({
        policies: [],
        users: [{ id: "analyst_l2_india", status: "PENDING" }]
      })
    } as never;
    const unverifiedEngine = new RuleBasedPolicyEngine(adminRegistry);

    const decision = await unverifiedEngine.evaluate(
      buildContext({
        resource: { ...buildContext().resource, requestedTokens: 1500 }
      })
    );

    expect(decision.outcome).toBe("ALLOW");
  });

  it("respects an explicit verificationStatus on the request without querying the admin registry", async () => {
    const getOperations = vi.fn().mockResolvedValue({ policies: [], users: [] });
    const adminRegistry = { getOperations } as never;
    const explicitEngine = new RuleBasedPolicyEngine(adminRegistry);

    const decision = await explicitEngine.evaluate(
      buildContext({
        user: { ...buildContext().user, verificationStatus: "UNVERIFIED" },
        resource: { ...buildContext().resource, requestedTokens: 5000 }
      })
    );

    expect(decision.outcome).toBe("DENY");
  });

  it("flags a non-IN target region as advisory (CONSTRAIN), not a hard DENY, for non-POLICY_ADMIN roles", async () => {
    // Regression guard: the platform has intentional multi-region allowances
    // (e.g. COMMANDER_OPS operating in an assigned non-IN region) that the
    // RBI residency overlay must not silently break. See policy-engine.ts.
    const decision = await engine.evaluate(
      buildContext({
        user: {
          ...buildContext().user,
          role: "COMMANDER_OPS",
          region: "US",
          assignedRegions: ["IN", "US"],
          allowedModels: ["federis-secure-mini"]
        },
        subject: {
          ...buildContext().subject,
          role: "COMMANDER_OPS",
          primaryRegion: "US",
          assignedRegions: ["IN", "US"],
          allowedModels: ["federis-secure-mini"]
        },
        resource: { ...buildContext().resource, targetRegion: "US" },
        environment: { ...buildContext().environment, requestOriginRegion: "US" }
      })
    );

    expect(decision.outcome).not.toBe("DENY");
    const rbiRule = decision.ruleResults.find((rule) => rule.policyId === "rbi_data_residency");
    expect(rbiRule?.effect).toBe("CONSTRAIN");
    expect(rbiRule?.status).toBe("CONSTRAINED");
  });

  it("does not flag POLICY_ADMIN targeting a non-IN region", async () => {
    const decision = await engine.evaluate(
      buildContext({
        user: { ...buildContext().user, role: "POLICY_ADMIN", region: "GLOBAL", assignedRegions: ["IN", "US"] },
        subject: { ...buildContext().subject, role: "POLICY_ADMIN", assignedRegions: ["IN", "US"] },
        resource: { ...buildContext().resource, targetRegion: "US" }
      })
    );

    expect(
      decision.ruleResults.find((rule) => rule.policyId === "rbi_data_residency")
    ).toBeUndefined();
  });
});

describe("RuleBasedPolicyEngine — published Data Sovereignty policy enforcement", () => {
  it("denies a target region outside a published Data Sovereignty policy's allow-list", async () => {
    const sovereigntyPolicyReader = {
      getPublishedAllowedRegions: vi.fn().mockResolvedValue(["IN"])
    };
    const guardedEngine = new RuleBasedPolicyEngine(undefined, { sovereigntyPolicyReader });

    const decision = await guardedEngine.evaluate(
      buildContext({
        user: { ...buildContext().user, assignedRegions: ["IN", "US"] },
        resource: { ...buildContext().resource, targetRegion: "US" }
      })
    );

    expect(decision.outcome).toBe("DENY");
    expect(
      decision.ruleResults.find((rule) => rule.policyId === "policy_published_data_sovereignty")
        ?.status
    ).toBe("FAILED");
  });

  it("allows requests when no Data Sovereignty policy is published", async () => {
    const sovereigntyPolicyReader = {
      getPublishedAllowedRegions: vi.fn().mockResolvedValue(null)
    };
    const guardedEngine = new RuleBasedPolicyEngine(undefined, { sovereigntyPolicyReader });

    const decision = await guardedEngine.evaluate(buildContext());

    expect(decision.outcome).toBe("ALLOW");
    expect(
      decision.ruleResults.find((rule) => rule.policyId === "policy_published_data_sovereignty")
    ).toBeUndefined();
  });
});

describe("RuleBasedPolicyEngine — DISABLED bypass is scoped to local-demo", () => {
  it("ignores a DISABLED policy config outside local-demo and continues enforcing", async () => {
    const adminRegistry = {
      getOperations: vi.fn().mockResolvedValue({
        policies: [
          {
            id: "pol-global",
            status: "DISABLED",
            defaultRegion: "IN",
            clearanceCeiling: "SECRET",
            tenantIsolation: true,
            workspaceEntitlement: true,
            dataDomainIsolation: true,
            roleBasedModelAccess: true
          }
        ]
      })
    } as never;
    const productionEngine = new RuleBasedPolicyEngine(adminRegistry, {
      deploymentProfile: "on-prem"
    });

    const decision = await productionEngine.evaluate(buildContext());

    expect(decision.appliedPolicyIds).not.toContain("policy_global_disabled");
    expect(decision.outcome).toBe("ALLOW");
  });

  it("honors a DISABLED policy config in local-demo", async () => {
    const adminRegistry = {
      getOperations: vi.fn().mockResolvedValue({
        policies: [
          {
            id: "pol-global",
            status: "DISABLED",
            defaultRegion: "IN",
            clearanceCeiling: "SECRET",
            tenantIsolation: true,
            workspaceEntitlement: true,
            dataDomainIsolation: true,
            roleBasedModelAccess: true
          }
        ]
      })
    } as never;
    const demoEngine = new RuleBasedPolicyEngine(adminRegistry, {
      deploymentProfile: "local-demo"
    });

    const decision = await demoEngine.evaluate(buildContext());

    expect(decision.appliedPolicyIds).toContain("policy_global_disabled");
  });
});

describe("OpaPolicyEngine — RBI compliance advisory merge", () => {
  it("merges an RBI compliance CONSTRAIN result into the primary ALLOW decision", async () => {
    const context = buildContext();
    const primaryDecision = await engine.evaluate(context);
    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("rbi_compliance")) {
        return new Response(
          JSON.stringify({
            result: {
              outcome: "ALLOW_WITH_CONSTRAINTS",
              ruleResults: [
                {
                  policyId: "rbi_location_boundary",
                  title: "RBI FREE-AI: Cross-region access constrained for audit",
                  category: "ABAC",
                  effect: "CONSTRAIN",
                  status: "CONSTRAINED",
                  reason: "Origin region differs from target region."
                }
              ]
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ result: primaryDecision }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher,
      rbiComplianceEnabled: true,
      rbiPolicyPath: "/v1/data/federis/rbi_compliance/decision"
    });

    const decision = await opaEngine.evaluate(context);

    expect(decision.outcome).toBe("ALLOW_WITH_CONSTRAINTS");
    expect(decision.appliedPolicyIds).toContain("rbi_location_boundary");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("never lets the RBI overlay override a primary DENY", async () => {
    const denyDecision = await engine.evaluate(
      buildContext({ resource: { ...buildContext().resource, requestedModel: "unregistered-model" } })
    );
    expect(denyDecision.outcome).toBe("DENY");

    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("rbi_compliance")) {
        return new Response(
          JSON.stringify({ result: { outcome: "ALLOW", ruleResults: [] } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ result: denyDecision }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher,
      rbiComplianceEnabled: true,
      rbiPolicyPath: "/v1/data/federis/rbi_compliance/decision"
    });

    const decision = await opaEngine.evaluate(
      buildContext({ resource: { ...buildContext().resource, requestedModel: "unregistered-model" } })
    );

    expect(decision.outcome).toBe("DENY");
  });

  it("ignores a failed RBI compliance query and keeps the primary decision", async () => {
    const context = buildContext();
    const primaryDecision = await engine.evaluate(context);
    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("rbi_compliance")) {
        throw new Error("RBI endpoint unreachable");
      }
      return new Response(JSON.stringify({ result: primaryDecision }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher,
      rbiComplianceEnabled: true,
      rbiPolicyPath: "/v1/data/federis/rbi_compliance/decision"
    });

    const decision = await opaEngine.evaluate(context);

    expect(decision.outcome).toBe("ALLOW");
  });
});

describe("OpaPolicyEngine — RBI compliance enforcement (FEDERIS_OPA_RBI_ENFORCEMENT=enforce)", () => {
  const rbiDeny = {
    outcome: "DENY",
    ruleResults: [
      {
        policyId: "rbi_approved_model_registry",
        title: "RBI FREE-AI: Model not in approved registry",
        category: "MODEL",
        effect: "DENY",
        status: "FAILED",
        reason: "RBI Clause 10.2: Model x is not in the RBI-approved model catalog."
      }
    ]
  };
  const build = async (rbi: unknown | "throw", enforcement: "advisory" | "enforce", failClosed = true) => {
    const context = buildContext();
    const primaryDecision = await engine.evaluate(context);
    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes("rbi_compliance")) {
        if (rbi === "throw") throw new Error("RBI endpoint unreachable");
        return new Response(JSON.stringify({ result: rbi }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ result: primaryDecision }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher,
      failClosed,
      rbiComplianceEnabled: true,
      rbiPolicyPath: "/v1/data/federis/rbi_compliance/decision",
      rbiEnforcement: enforcement
    });
    return opaEngine.evaluate(context);
  };

  it("denies when the RBI policy denies, carrying the failed RBI rule", async () => {
    const decision = await build(rbiDeny, "enforce");
    expect(decision.outcome).toBe("DENY");
    expect(decision.ruleResults.find((r) => r.policyId === "rbi_approved_model_registry")).toMatchObject({
      effect: "DENY",
      status: "FAILED"
    });
  });

  it("the same RBI DENY stays advisory in advisory mode", async () => {
    const decision = await build(rbiDeny, "advisory");
    expect(decision.outcome).toBe("ALLOW_WITH_CONSTRAINTS");
  });

  it("an RBI ALLOW does not change an allowed request", async () => {
    const decision = await build({ outcome: "ALLOW", ruleResults: [] }, "enforce");
    expect(decision.outcome).toBe("ALLOW");
  });

  it("fails closed when the enforced RBI policy can't be evaluated", async () => {
    const decision = await build("throw", "enforce");
    expect(decision.outcome).toBe("DENY");
  });

  it("without fail-closed, an unreachable enforced RBI policy keeps the primary decision", async () => {
    const decision = await build("throw", "enforce", false);
    expect(decision.outcome).toBe("ALLOW");
  });
});

describe("RuleBasedPolicyEngine — RBI residency under enforcement", () => {
  it("is a hard block when rbiEnforcement=enforce, advisory otherwise", async () => {
    const outside = buildContext({ resource: { ...buildContext().resource, targetRegion: "US" } });
    const enforced = new RuleBasedPolicyEngine(undefined, { rbiEnforcement: "enforce" });
    const rule = (await enforced.evaluate(outside)).ruleResults.find((r) => r.policyId === "rbi_data_residency");
    const advisory = (await engine.evaluate(outside)).ruleResults.find((r) => r.policyId === "rbi_data_residency");
    // ANALYST_L2 (not POLICY_ADMIN) targeting US: the residency rule applies.
    expect(rule).toMatchObject({ effect: "DENY", status: "FAILED" });
    expect(advisory).toMatchObject({ effect: "CONSTRAIN", status: "CONSTRAINED" });
  });
});

describe("OpaPolicyEngine — dynamic (admin-authored) policy fan-out and merge", () => {
  const buildFetcher = (
    primaryDecision: Awaited<ReturnType<RuleBasedPolicyEngine["evaluate"]>>,
    dynamicDocs: Record<string, unknown>
  ) =>
    vi.fn(async (url: RequestInfo | URL) => {
      const href = String(url);
      for (const [path, doc] of Object.entries(dynamicDocs)) {
        if (href.includes(path)) {
          return new Response(JSON.stringify({ result: doc }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
      }
      return new Response(JSON.stringify({ result: primaryDecision }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

  it("gives a dynamic policy's deny_rules real DENY authority, overriding a primary ALLOW", async () => {
    const context = buildContext();
    const primaryDecision = await engine.evaluate(context);
    expect(primaryDecision.outcome).toBe("ALLOW");

    const fetcher = buildFetcher(primaryDecision, {
      "federis/custom/retail_hours": {
        deny_rules: [
          {
            policyId: "custom_retail_hours",
            title: "Retail desk hours",
            category: "ABAC",
            reason: "Retail analysts may not query before 06:00 UTC."
          }
        ]
      }
    });

    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher,
      dynamicPoliciesEnabled: true,
      dynamicPolicyReader: {
        listActiveDynamicPolicyPaths: async () => ["federis/custom/retail_hours"]
      }
    });

    const decision = await opaEngine.evaluate(context);

    expect(decision.outcome).toBe("DENY");
    expect(decision.appliedPolicyIds).toContain("custom_retail_hours");
    expect(
      decision.ruleResults.find((rule) => rule.policyId === "custom_retail_hours")?.status
    ).toBe("FAILED");
  });

  it("upgrades ALLOW to ALLOW_WITH_CONSTRAINTS when a dynamic policy only has constrain_rules", async () => {
    const context = buildContext();
    const primaryDecision = await engine.evaluate(context);

    const fetcher = buildFetcher(primaryDecision, {
      "federis/custom/audit_flag": {
        constrain_rules: [
          { policyId: "custom_audit_flag", title: "Flag for audit", category: "ABAC", reason: "Flagged for manual review." }
        ]
      }
    });

    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher,
      dynamicPoliciesEnabled: true,
      dynamicPolicyReader: {
        listActiveDynamicPolicyPaths: async () => ["federis/custom/audit_flag"]
      }
    });

    const decision = await opaEngine.evaluate(context);

    expect(decision.outcome).toBe("ALLOW_WITH_CONSTRAINTS");
    expect(decision.appliedPolicyIds).toContain("custom_audit_flag");
  });

  it("merges multiple simultaneously-active dynamic policies without conflict", async () => {
    const context = buildContext();
    const primaryDecision = await engine.evaluate(context);

    const fetcher = buildFetcher(primaryDecision, {
      "federis/custom/policy_a": {
        constrain_rules: [{ policyId: "policy_a", title: "A", category: "ABAC", reason: "A flags this." }]
      },
      "federis/custom/policy_b": {
        deny_rules: [{ policyId: "policy_b", title: "B", category: "ABAC", reason: "B denies this." }]
      }
    });

    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher,
      dynamicPoliciesEnabled: true,
      dynamicPolicyReader: {
        listActiveDynamicPolicyPaths: async () => ["federis/custom/policy_a", "federis/custom/policy_b"]
      }
    });

    const decision = await opaEngine.evaluate(context);

    // Two independently authored policies never collide (each is queried as
    // its own document) — both contribute, and any deny wins.
    expect(decision.outcome).toBe("DENY");
    expect(decision.appliedPolicyIds).toEqual(expect.arrayContaining(["policy_a", "policy_b"]));
  });

  it("excludes a single failing dynamic policy without affecting the rest of the decision", async () => {
    const context = buildContext();
    const primaryDecision = await engine.evaluate(context);

    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      const href = String(url);
      if (href.includes("federis/custom/broken")) {
        throw new Error("this policy's query is unreachable");
      }
      return new Response(JSON.stringify({ result: primaryDecision }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher,
      dynamicPoliciesEnabled: true,
      dynamicPolicyReader: {
        listActiveDynamicPolicyPaths: async () => ["federis/custom/broken"]
      }
    });

    const decision = await opaEngine.evaluate(context);

    expect(decision.outcome).toBe("ALLOW");
  });

  it("does not query dynamic policies when disabled via config", async () => {
    const context = buildContext();
    const primaryDecision = await engine.evaluate(context);

    const listActiveDynamicPolicyPaths = vi.fn(async () => ["federis/custom/should_not_be_queried"]);
    const fetcher = vi.fn(async () =>
      new Response(JSON.stringify({ result: primaryDecision }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher,
      dynamicPoliciesEnabled: false,
      dynamicPolicyReader: { listActiveDynamicPolicyPaths }
    });

    await opaEngine.evaluate(context);

    expect(listActiveDynamicPolicyPaths).not.toHaveBeenCalled();
  });

  it("never lets a dynamic policy override an existing primary DENY into an ALLOW", async () => {
    const denyContext = buildContext({
      resource: { ...buildContext().resource, requestedModel: "unregistered-model" }
    });
    const denyDecision = await engine.evaluate(denyContext);
    expect(denyDecision.outcome).toBe("DENY");

    const fetcher = buildFetcher(denyDecision, {
      "federis/custom/harmless": { constrain_rules: [] }
    });

    const opaEngine = new OpaPolicyEngine({
      baseUrl: "http://opa.local:8181",
      policyPath: "/v1/data/federis/control_plane/decision",
      timeoutMs: 750,
      fetcher,
      dynamicPoliciesEnabled: true,
      dynamicPolicyReader: {
        listActiveDynamicPolicyPaths: async () => ["federis/custom/harmless"]
      }
    });

    const decision = await opaEngine.evaluate(denyContext);

    expect(decision.outcome).toBe("DENY");
  });
});
