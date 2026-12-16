import type {
  PolicyDecision,
  QueryRequest,
  SovereigntyDecision,
  User
} from "@federis/contracts";

import type { SovereigntyEngine } from "../domain/ports.js";

const allRegions: SovereigntyDecision["blockedRegions"] = ["IN", "US", "EU", "GLOBAL"];

export class RoutedSovereigntyEngine implements SovereigntyEngine {
  decide(input: {
    user: User;
    request: QueryRequest;
    policyDecision: PolicyDecision;
  }): SovereigntyDecision {
    const { user, request, policyDecision } = input;
    const baseRegion =
      user.region === "GLOBAL"
        ? policyDecision.constraints.effectiveRegion
        : user.region;

    if (policyDecision.outcome === "DENY") {
      return {
        decisionId: `sovereignty_${policyDecision.decisionId}`,
        outcome: "DENY",
        lane: "DENIED",
        route: "none",
        enforcedRegion: baseRegion,
        allowedRegions: [],
        blockedRegions: [...allRegions],
        blockedSourceTypes: ["PARTNER_FEED"],
        appliedRuleIds: ["sovereignty_precheck_denied"],
        reasons: ["Sovereignty evaluation skipped because policy denied the request."],
        trace: [
          `Policy denied the request before sovereignty routing could allocate a secure lane.`,
          `All sovereign data zones remain blocked for request ${policyDecision.requestContext.requestId}.`
        ]
      };
    }

    const routeClassification =
      policyDecision.constraints.effectiveClassification.toLowerCase();
    const blockedRegions = allRegions.filter(
      (region) => region !== policyDecision.constraints.effectiveRegion
    );
    const blockedSourceTypes: SovereigntyDecision["blockedSourceTypes"] = [
      "PARTNER_FEED"
    ];

    if (policyDecision.outcome === "ALLOW_WITH_CONSTRAINTS") {
      return {
        decisionId: `sovereignty_${policyDecision.decisionId}`,
        outcome: "ALLOW",
        lane: "SOVEREIGN_CONSTRAINED",
        route: `lane://${request.targetRegion.toLowerCase()}/governed-${routeClassification}`,
        enforcedRegion: policyDecision.constraints.effectiveRegion,
        allowedRegions: [policyDecision.constraints.effectiveRegion],
        blockedRegions,
        blockedSourceTypes,
        appliedRuleIds: [
          "sovereignty_governed_lane",
          "policy_block_partner_feeds"
        ],
        reasons: [
          `Request is routed through a governed ${request.targetRegion} sovereignty lane with constrained controls.`,
          `External and partner feeds remain blocked inside the governed lane.`
        ],
        trace: [
          `Allowed zone: ${policyDecision.constraints.effectiveRegion}.`,
          `Blocked zones: ${blockedRegions.join(", ")}.`,
          `Blocked source pools: ${blockedSourceTypes.join(", ")}.`,
          `Required controls: ${policyDecision.constraints.requiredControls.join(", ")}.`
        ]
      };
    }

    if (!policyDecision.constraints.allowedRegions.includes(request.targetRegion)) {
      return {
        decisionId: `sovereignty_${policyDecision.decisionId}`,
        outcome: "DENY",
        lane: "DENIED",
        route: "none",
        enforcedRegion: baseRegion,
        allowedRegions: [],
        blockedRegions: [...allRegions],
        blockedSourceTypes,
        appliedRuleIds: ["sovereignty_boundary_block"],
        reasons: [
          `Requested region ${request.targetRegion} is outside the approved sovereignty boundary.`
        ],
        trace: [
          `Denied because ${request.targetRegion} is not part of the allowed sovereign zones: ${policyDecision.constraints.allowedRegions.join(", ")}.`
        ]
      };
    }

    return {
      decisionId: `sovereignty_${policyDecision.decisionId}`,
      outcome: "ALLOW",
      lane: "SOVEREIGN_LOCAL",
      route: `lane://${request.targetRegion.toLowerCase()}/secure-${routeClassification}`,
      enforcedRegion: request.targetRegion,
      allowedRegions: [request.targetRegion],
      blockedRegions,
      blockedSourceTypes,
      appliedRuleIds: [
        "sovereignty_local_lane",
        "policy_block_partner_feeds"
      ],
      reasons: [
        `Request is confined to the approved ${request.targetRegion} sovereignty boundary.`,
        `External partner feeds are excluded from secure sovereign retrieval.`
      ],
      trace: [
        `Allowed zone: ${request.targetRegion}.`,
        `Blocked zones: ${blockedRegions.join(", ")}.`,
        `Blocked source pools: ${blockedSourceTypes.join(", ")}.`
      ]
    };
  }
}
