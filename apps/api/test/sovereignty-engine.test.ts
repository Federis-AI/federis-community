import { describe, expect, it } from "vitest";

import { RoutedSovereigntyEngine } from "../src/infrastructure/sovereignty-engine.js";

const engine = new RoutedSovereigntyEngine();

describe("RoutedSovereigntyEngine", () => {
  it("allocates a local sovereign lane for an approved India request", () => {
    const decision = engine.decide({
      user: {
        id: "analyst_l2_india",
        displayName: "Anaya Sharma",
        role: "ANALYST_L2",
        region: "IN",
        assignedRegions: ["IN"],
        department: "Air Surveillance Directorate",
        clearance: "SECRET",
        allowedModels: ["federis-secure-mini"]
      },
      request: {
        userId: "analyst_l2_india",
        question: "Summarize drone activity in the western corridor.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      },
      policyDecision: {
        decisionId: "policy_req_in",
        outcome: "ALLOW",
        reasons: ["Approved"],
        appliedPolicyIds: ["policy_india_only_access"],
        constraints: {
          allowedRegions: ["IN"],
          maxClassification: "SECRET",
          allowedModels: ["federis-secure-mini"],
          effectiveRegion: "IN",
          effectiveClassification: "SECRET",
          requiredControls: ["full_policy_audit"],
          governanceTags: ["stage-2-control-plane"]
        },
        evaluatedAt: "2026-04-22T03:00:00.000Z",
        requestContext: {
          requestId: "req_in",
          userId: "analyst_l2_india",
          question: "Summarize drone activity in the western corridor.",
          targetRegion: "IN",
          requestedClassification: "SECRET",
          requestedModel: "federis-secure-mini",
          user: {
            id: "analyst_l2_india",
            displayName: "Anaya Sharma",
            role: "ANALYST_L2",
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
            targetRegion: "IN",
            requestedClassification: "SECRET",
            requestedModel: "federis-secure-mini"
          },
          environment: {
            stage: "STAGE_3",
            secureProcessing: true,
            requestOrigin: "operator-console",
            evaluatedAt: "2026-04-22T03:00:00.000Z"
          }
        },
        ruleResults: [
          {
            policyId: "policy_india_only_access",
            title: "Assigned region boundary",
            category: "ABAC",
            effect: "ALLOW",
            status: "PASSED",
            reason: "IN is an approved assigned region."
          }
        ]
      }
    });

    expect(decision.outcome).toBe("ALLOW");
    expect(decision.lane).toBe("SOVEREIGN_LOCAL");
    expect(decision.allowedRegions).toEqual(["IN"]);
    expect(decision.blockedRegions).toContain("US");
    expect(decision.blockedSourceTypes).toContain("PARTNER_FEED");
  });

  it("allocates a governed constrained lane for policy-admin review", () => {
    const decision = engine.decide({
      user: {
        id: "policy_admin",
        displayName: "Meera Narayanan",
        role: "POLICY_ADMIN",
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
      request: {
        userId: "policy_admin",
        question: "Provide Pacific ISR governance review.",
        targetRegion: "US",
        requestedClassification: "SECRET",
        requestedModel: "federis-strategic-review"
      },
      policyDecision: {
        decisionId: "policy_req_us",
        outcome: "ALLOW_WITH_CONSTRAINTS",
        reasons: ["Governance override approved."],
        appliedPolicyIds: ["policy_governance_override_audit"],
        constraints: {
          allowedRegions: ["US"],
          maxClassification: "TOP_SECRET",
          allowedModels: [
            "federis-secure-mini",
            "federis-secure-ops",
            "federis-strategic-review"
          ],
          effectiveRegion: "US",
          effectiveClassification: "SECRET",
          requiredControls: ["full_policy_audit", "governance_override"],
          governanceTags: ["cross-region-governance"]
        },
        evaluatedAt: "2026-04-22T03:05:00.000Z",
        requestContext: {
          requestId: "req_us",
          userId: "policy_admin",
          question: "Provide Pacific ISR governance review.",
          targetRegion: "US",
          requestedClassification: "SECRET",
          requestedModel: "federis-strategic-review",
          user: {
            id: "policy_admin",
            displayName: "Meera Narayanan",
            role: "POLICY_ADMIN",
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
            targetRegion: "US",
            requestedClassification: "SECRET",
            requestedModel: "federis-strategic-review"
          },
          environment: {
            stage: "STAGE_3",
            secureProcessing: true,
            requestOrigin: "operator-console",
            evaluatedAt: "2026-04-22T03:05:00.000Z"
          }
        },
        ruleResults: [
          {
            policyId: "policy_governance_override_audit",
            title: "Governance override for cross-region access",
            category: "SOVEREIGNTY",
            effect: "CONSTRAIN",
            status: "CONSTRAINED",
            reason: "US governance review is approved with enhanced controls."
          }
        ]
      }
    });

    expect(decision.outcome).toBe("ALLOW");
    expect(decision.lane).toBe("SOVEREIGN_CONSTRAINED");
    expect(decision.allowedRegions).toEqual(["US"]);
    expect(decision.route).toContain("governed-secret");
    expect(decision.trace.some((line) => line.includes("Blocked source pools"))).toBe(
      true
    );
  });
});
