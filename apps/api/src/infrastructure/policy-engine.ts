import {
  compareClassification,
  PolicyDecisionSchema,
  type Classification,
  type PolicyDecision,
  type PolicyOutcome,
  type PolicyRuleResult,
  type RequestContext,
  type Role
} from "@federis/contracts";

import type { PolicyEngine } from "../domain/ports.js";
import { defaultTenantId, DEFAULT_WORKSPACE_ID } from "../domain/defaults.js";
import type { ApiConfig } from "./config.js";
import type { AdminRegistry } from "./admin-registry.js";
import type { SovereigntyPolicyReader } from "./sovereignty-policy-reader.js";
import type { DynamicPolicyReader } from "./dynamic-policy-reader.js";

type ModelPolicy = {
  id: string;
  approvedRoles: Role[];
  maxClassification: Classification;
  /**
   * Optional list of region codes where this model may be used.
   * When absent, the model is available in all regions.
   * Region codes are compared case-insensitively (e.g. "IN", "US", "EU").
   */
  allowedRegions?: string[];
};

const modelPolicies: Record<string, ModelPolicy> = {
  "federis-secure-mini": {
    id: "policy_approved_models_by_clearance",
    approvedRoles: [
      "ANALYST_L2",
      "COMMANDER_OPS",
      "POLICY_ADMIN",
      "AUDIT_OFFICER",
      "INTELLIGENCE_REVIEWER"
    ],
    maxClassification: "SECRET"
  },
  "federis-secure-ops": {
    id: "policy_secure_ops_role_gate",
    approvedRoles: ["COMMANDER_OPS", "POLICY_ADMIN"],
    maxClassification: "TOP_SECRET"
  },
  "federis-strategic-review": {
    id: "policy_secure_ops_role_gate",
    approvedRoles: ["POLICY_ADMIN"],
    maxClassification: "TOP_SECRET",
    // Restricted to approved sovereign geographies only.
    allowedRegions: ["IN", "US", "EU"]
  },
  "federis-fraud-risk": {
    id: "policy_approved_models_by_clearance",
    approvedRoles: ["ANALYST_L2", "COMMANDER_OPS", "POLICY_ADMIN"],
    maxClassification: "SECRET"
  },
  "federis-aml-high-risk-agent": {
    id: "policy_high_risk_aml_agent_role_gate",
    approvedRoles: ["POLICY_ADMIN", "AUDIT_OFFICER"],
    maxClassification: "SECRET",
    allowedRegions: ["IN"]
  },
  "llama-3.2-1b-instruct": {
    id: "policy_approved_models_by_clearance",
    approvedRoles: [
      "ANALYST_L2",
      "COMMANDER_OPS",
      "POLICY_ADMIN",
      "AUDIT_OFFICER",
      "INTELLIGENCE_REVIEWER"
    ],
    maxClassification: "SECRET"
  },
  "federis-azure-foundry-kimi": {
    id: "policy_approved_models_by_clearance",
    approvedRoles: [
      "ANALYST_L2",
      "COMMANDER_OPS",
      "POLICY_ADMIN",
      "AUDIT_OFFICER",
      "INTELLIGENCE_REVIEWER"
    ],
    maxClassification: "SECRET"
  },
  "kimi-k2-7-code": {
    id: "policy_approved_models_by_clearance",
    approvedRoles: [
      "ANALYST_L2",
      "COMMANDER_OPS",
      "POLICY_ADMIN",
      "AUDIT_OFFICER",
      "INTELLIGENCE_REVIEWER"
    ],
    maxClassification: "SECRET"
  },
  "codestral-2501": {
    id: "policy_approved_models_by_clearance",
    approvedRoles: [
      "ANALYST_L2",
      "COMMANDER_OPS",
      "POLICY_ADMIN",
      "AUDIT_OFFICER",
      "INTELLIGENCE_REVIEWER"
    ],
    maxClassification: "SECRET"
  },
  "federis-azure-gpt4o-india": {
    id: "policy_approved_models_by_clearance",
    approvedRoles: [
      "ANALYST_L2",
      "COMMANDER_OPS",
      "POLICY_ADMIN",
      "AUDIT_OFFICER",
      "INTELLIGENCE_REVIEWER"
    ],
    maxClassification: "SECRET"
  },
  "federis-azure-gpt4o-mini-india": {
    id: "policy_approved_models_by_clearance",
    approvedRoles: [
      "ANALYST_L2",
      "COMMANDER_OPS",
      "POLICY_ADMIN",
      "AUDIT_OFFICER",
      "INTELLIGENCE_REVIEWER"
    ],
    maxClassification: "SECRET"
  }
};

const ALL_PLATFORM_ROLES: Role[] = [
  "ANALYST_L2",
  "COMMANDER_OPS",
  "POLICY_ADMIN",
  "AUDIT_OFFICER",
  "INTELLIGENCE_REVIEWER"
];

const catalogModelPolicy = async (
  adminRegistry: AdminRegistry | undefined,
  modelId: string
): Promise<ModelPolicy | undefined> => {
  if (!adminRegistry) return undefined;
  const catalog = await adminRegistry.getModelCatalog();
  const model = catalog.models.find((entry) => entry.id === modelId);
  if (
    !model ||
    model.status !== "APPROVED" ||
    model.mrmf?.lifecycleState === "DECOMMISSIONED" ||
    model.mrmf?.lifecycleState === "INACTIVE" ||
    model.mrmf?.productionSuspended
  ) {
    return undefined;
  }
  return {
    id: "policy_governed_model_ledger",
    approvedRoles: ALL_PLATFORM_ROLES,
    maxClassification: "TOP_SECRET"
  };
};

const makeRule = (
  rule: Omit<PolicyRuleResult, "status"> & { status: PolicyRuleResult["status"] }
): PolicyRuleResult => rule;

const DEFAULT_DATA_DOMAIN_ID = "domain_fraud_risk";

export type RuleBasedPolicyEngineExtras = {
  sovereigntyPolicyReader?: SovereigntyPolicyReader;
  /** See FEDERIS_OPA_RBI_ENFORCEMENT (config.ts). */
  rbiEnforcement?: "advisory" | "enforce";
  /**
   * The running deployment profile. Used exclusively to gate the
   * administrative "policy engine disabled" bypass below to local-demo —
   * see the comment on that branch for why this exists.
   */
  deploymentProfile?: string;
};

/**
 * Resolves a request principal's identity-verification state from the
 * platform's operational user directory. PENDING accounts (provisioned but
 * not yet fully verified) are treated as UNVERIFIED; everything else
 * (including accounts we have no record of, e.g. service/API-key principals)
 * defaults to VERIFIED so pre-existing principals are not newly restricted.
 * SUSPENDED accounts never reach the policy engine — they are rejected at
 * the authentication layer before a request context is built.
 */
const resolveVerificationStatus = async (
  adminRegistry: AdminRegistry | undefined,
  userId: string
): Promise<"VERIFIED" | "UNVERIFIED"> => {
  if (!adminRegistry) return "VERIFIED";
  const operations = await adminRegistry.getOperations();
  const account = operations?.users?.find((candidate) => candidate.id === userId);
  return account?.status === "PENDING" ? "UNVERIFIED" : "VERIFIED";
};

export class RuleBasedPolicyEngine implements PolicyEngine {
  constructor(
    private readonly adminRegistry?: AdminRegistry,
    private readonly extras?: RuleBasedPolicyEngineExtras
  ) {}

  async evaluate(requestContext: RequestContext): Promise<PolicyDecision> {
    const { user, resource, environment } = requestContext;
    const verificationStatus =
      user.verificationStatus ??
      (await resolveVerificationStatus(this.adminRegistry, user.id));
    const ruleResults: PolicyRuleResult[] = [];
    const reasons: string[] = [];
    const requiredControls = ["full_policy_audit"];
    const governanceTags = ["stage-2-control-plane"];

    const requestedModelPolicy =
      modelPolicies[resource.requestedModel] ??
      (await catalogModelPolicy(this.adminRegistry, resource.requestedModel));
    const tenantId = resource.tenantId ?? defaultTenantId();
    const subjectTenantId = user.tenantId ?? defaultTenantId();
    const workspaceId = resource.workspaceId ?? DEFAULT_WORKSPACE_ID;
    const subjectWorkspaceIds = user.workspaceIds ?? [];
    const dataDomainId = resource.dataDomainId ?? DEFAULT_DATA_DOMAIN_ID;
    const subjectDataDomains = user.allowedDataDomains ?? [];
    // The data domain's own classification ceiling — created via
    // POST /api/admin/data-domains, capped independently of the
    // requester's own clearance and of the selected model's ceiling below.
    // Without this, a domain marked TOP_SECRET and one marked PUBLIC were
    // enforced identically; only membership (subjectDataDomains) mattered.
    const requestedDataDomain =
      this.adminRegistry && typeof this.adminRegistry.getDataDomains === "function"
        ? (await this.adminRegistry.getDataDomains(tenantId)).find(
            (domain) => domain.domainId === dataDomainId
          )
        : undefined;

    if (!resource.tenantId && !user.tenantId) {
      ruleResults.push(makeRule({
        policyId: "policy_tenant_context_required",
        title: "Tenant context verification",
        category: "ABAC",
        effect: "DENY",
        status: "FAILED",
        reason: "Request missing tenant context — cannot verify tenant isolation boundary"
      }));
      return {
        decisionId: `policy_deny_no_tenant_${requestContext.requestId}`,
        outcome: "DENY",
        reasons: ["No tenant context provided on request or user principal"],
        appliedPolicyIds: ["policy_tenant_context_required"],
        constraints: {
          allowedRegions: [],
          maxClassification: user.clearance ?? "PUBLIC",
          allowedModels: [],
          effectiveRegion: resource.targetRegion,
          effectiveClassification: resource.requestedClassification,
          requiredControls,
          governanceTags,
          retrievalAllowed: false
        },
        evaluatedAt: environment.evaluatedAt,
        requestContext,
        ruleResults
      };
    }

    const operations = this.adminRegistry ? await this.adminRegistry.getOperations() : null;
    const policyConfig = operations?.policies?.[0] ?? {
      id: "pol-global",
      status: "ENABLED" as const,
      defaultRegion: "IN" as const,
      clearanceCeiling: "SECRET" as const,
      tenantIsolation: true,
      workspaceEntitlement: true,
      dataDomainIsolation: true,
      roleBasedModelAccess: true
    };

    if (policyConfig.status === "DISABLED" && this.extras?.deploymentProfile !== "local-demo") {
      // A DISABLED policy config reached us outside local-demo. This should be
      // unreachable via the exposed admin API today (SovereignPolicyMutationSchema
      // has no `status` field), but we do not trust that alone: fail safe by
      // continuing enforcement as if ENABLED rather than honoring the bypass.
      console.error(
        "[POLICY] Sovereign policy status is DISABLED outside local-demo — ignoring and enforcing as ENABLED."
      );
    } else if (policyConfig.status === "DISABLED") {
      // Policy engine disabled by an administrator. This is an extremely elevated
      // operation — it bypasses all role, region, clearance, and model-access
      // controls for every user. Only permitted in local-demo deployment profile
      // (enforced above by requiring extras.deploymentProfile === "local-demo").
      return {
        decisionId: `policy_${requestContext.requestId}`,
        outcome: "ALLOW",
        reasons: [
          "WARN: Global sovereign policy controls are DISABLED by administration. All enforcement bypassed.",
          "This state must only exist in local-demo environments."
        ],
        appliedPolicyIds: ["policy_global_disabled"],
        constraints: {
          allowedRegions: [...user.assignedRegions],
          maxClassification: user.clearance,
          allowedModels: [...user.allowedModels],
          effectiveRegion: resource.targetRegion,
          effectiveClassification: resource.requestedClassification,
          requiredControls: ["policy_disabled_override"],
          governanceTags: ["policy-disabled", "AUDIT-REQUIRED"],
          retrievalAllowed: true
        },
        evaluatedAt: environment.evaluatedAt,
        requestContext,
        ruleResults: [
          {
            policyId: "policy_global_disabled",
            title: "Global sovereign policy controls disabled",
            category: "SOVEREIGNTY",
            effect: "ALLOW",
            status: "PASSED",
            reason: "All validation constraints are bypassed — policy engine administratively disabled."
          }
        ]
      };
    }

    if (policyConfig.tenantIsolation) {
      if (subjectTenantId !== tenantId) {
        ruleResults.push(
          makeRule({
            policyId: "policy_tenant_isolation",
            title: "Tenant isolation boundary",
            category: "ABAC",
            effect: "DENY",
            status: "FAILED",
            reason: `User ${user.id} belongs to tenant ${subjectTenantId} and cannot access tenant ${tenantId}.`
          })
        );
      } else {
        ruleResults.push(
          makeRule({
            policyId: "policy_tenant_isolation",
            title: "Tenant isolation boundary",
            category: "ABAC",
            effect: "ALLOW",
            status: "PASSED",
            reason: `Request tenant ${tenantId} matches the subject tenant boundary.`
          })
        );
      }
    } else {
      ruleResults.push(
        makeRule({
          policyId: "policy_tenant_isolation",
          title: "Tenant isolation boundary",
          category: "ABAC",
          effect: "ALLOW",
          status: "PASSED",
          reason: "Tenant isolation verification is bypassed by admin policy configuration."
        })
      );
    }

    if (policyConfig.workspaceEntitlement) {
      if (!subjectWorkspaceIds.includes(workspaceId)) {
        // Two genuinely different situations share this branch:
        //  - zero workspaces assigned at all — the default starting state
        //    for every freshly JIT-provisioned employee (see employee-
        //    directory.ts) before an admin grants one. This must not block
        //    chat entirely, only retrieval — CONSTRAIN, not DENY.
        //    query-service.ts reads constraints.retrievalAllowed and
        //    skips retrieval, answering from general knowledge instead.
        //  - the subject HAS a real workspace assignment but is reaching
        //    into a DIFFERENT one they were never granted (e.g. a retail
        //    loan officer querying the Wealth Management workspace) — a
        //    genuine cross-boundary access attempt, not an unprovisioned
        //    account. That stays a hard DENY exactly as before.
        const hasNoWorkspaceAtAll = subjectWorkspaceIds.length === 0;
        ruleResults.push(
          makeRule({
            policyId: "policy_workspace_entitlement",
            title: "Workspace entitlement",
            category: "ABAC",
            effect: hasNoWorkspaceAtAll ? "CONSTRAIN" : "DENY",
            status: hasNoWorkspaceAtAll ? "CONSTRAINED" : "FAILED",
            reason: hasNoWorkspaceAtAll
              ? `User ${user.id} has no workspace assignment yet — retrieval is disabled, general-knowledge answers only.`
              : `User ${user.id} is not entitled to workspace ${workspaceId}.`
          })
        );
      } else {
        ruleResults.push(
          makeRule({
            policyId: "policy_workspace_entitlement",
            title: "Workspace entitlement",
            category: "ABAC",
            effect: "ALLOW",
            status: "PASSED",
            reason: `Workspace ${workspaceId} is in the subject entitlement set.`
          })
        );
      }
    } else {
      ruleResults.push(
        makeRule({
          policyId: "policy_workspace_entitlement",
          title: "Workspace entitlement",
          category: "ABAC",
          effect: "ALLOW",
          status: "PASSED",
          reason: "Workspace entitlement verification is bypassed by admin policy configuration."
        })
      );
    }

    if (policyConfig.dataDomainIsolation) {
      if (!subjectDataDomains.includes(dataDomainId)) {
        // Same zero-vs-some-but-different-boundary distinction as
        // workspace entitlement above: no data-domain assignment at all
        // (unprovisioned) is CONSTRAIN — chat still works, retrieval
        // doesn't. Reaching into a specific domain the subject has real
        // (but different) entitlements for is a genuine boundary
        // violation and stays a hard DENY.
        const hasNoDataDomainAtAll = subjectDataDomains.length === 0;
        ruleResults.push(
          makeRule({
            policyId: "policy_data_domain_isolation",
            title: "Data-domain isolation boundary",
            category: "ABAC",
            effect: hasNoDataDomainAtAll ? "CONSTRAIN" : "DENY",
            status: hasNoDataDomainAtAll ? "CONSTRAINED" : "FAILED",
            reason: hasNoDataDomainAtAll
              ? `User ${user.id} has no data-domain assignment yet — retrieval is disabled, general-knowledge answers only.`
              : `User ${user.id} is not entitled to data domain ${dataDomainId}.`
          })
        );
      } else {
        ruleResults.push(
          makeRule({
            policyId: "policy_data_domain_isolation",
            title: "Data-domain isolation boundary",
            category: "ABAC",
            effect: "ALLOW",
            status: "PASSED",
            reason: `Data domain ${dataDomainId} is allowed for the subject.`
          })
        );
      }
    } else {
      ruleResults.push(
        makeRule({
          policyId: "policy_data_domain_isolation",
          title: "Data-domain isolation boundary",
          category: "ABAC",
          effect: "ALLOW",
          status: "PASSED",
          reason: "Data domain isolation verification is bypassed by admin policy configuration."
        })
      );
    }

    if (policyConfig.roleBasedModelAccess) {
      if (!requestedModelPolicy) {
        ruleResults.push(
          makeRule({
            policyId: "policy_approved_models_by_clearance",
            title: "Approved model registry gate",
            category: "MODEL",
            effect: "DENY",
            status: "FAILED",
            reason: `Model ${resource.requestedModel} is not registered in the approved control plane catalog.`
          })
        );
      } else if (!requestedModelPolicy.approvedRoles.includes(user.role)) {
        ruleResults.push(
          makeRule({
            policyId: requestedModelPolicy.id,
            title: "Role-based model access",
            category: "RBAC",
            effect: "DENY",
            status: "FAILED",
            reason: `Role ${user.role} is not approved to use model ${resource.requestedModel}.`
          })
        );
      } else if (!user.allowedModels.includes(resource.requestedModel)) {
        ruleResults.push(
          makeRule({
            policyId: "policy_approved_models_by_clearance",
            title: "Subject model allow-list",
            category: "ABAC",
            effect: "DENY",
            status: "FAILED",
            reason: `User ${user.id} is not allow-listed for model ${resource.requestedModel}.`
          })
        );
      } else {
        ruleResults.push(
          makeRule({
            policyId: requestedModelPolicy.id,
            title: "Role-based model access",
            category: "RBAC",
            effect: "ALLOW",
            status: "PASSED",
            reason: `Role ${user.role} is approved for model ${resource.requestedModel}.`
          })
        );
      }
    } else {
      ruleResults.push(
        makeRule({
          policyId: "policy_approved_models_by_clearance",
          title: "Role-based model access gate",
          category: "RBAC",
          effect: "ALLOW",
          status: "PASSED",
          reason: "Role-based model access verification is bypassed by admin policy configuration."
        })
      );
    }

    // Geographic model restriction (story 032): if the model defines an
    // allowedRegions list AND a targetRegion is present on the request,
    // deny access when the target region is not in that list.
    if (
      requestedModelPolicy?.allowedRegions &&
      requestedModelPolicy.allowedRegions.length > 0 &&
      resource.targetRegion
    ) {
      const normalizedAllowed = requestedModelPolicy.allowedRegions.map((r) =>
        r.toUpperCase()
      );
      const normalizedTarget = resource.targetRegion.toUpperCase();

      if (!normalizedAllowed.includes(normalizedTarget)) {
        ruleResults.push(
          makeRule({
            policyId: "policy_geographic_model_restriction",
            title: "Geographic model restriction",
            category: "SOVEREIGNTY",
            effect: "DENY",
            status: "FAILED",
            reason: `Model not available in requested geographic region. Model ${resource.requestedModel} is restricted to regions: ${normalizedAllowed.join(", ")}; requested region: ${normalizedTarget}.`
          })
        );
      } else {
        ruleResults.push(
          makeRule({
            policyId: "policy_geographic_model_restriction",
            title: "Geographic model restriction",
            category: "SOVEREIGNTY",
            effect: "ALLOW",
            status: "PASSED",
            reason: `Model ${resource.requestedModel} is available in region ${normalizedTarget}.`
          })
        );
      }
    }

    if (!user.assignedRegions.includes(resource.targetRegion)) {
      ruleResults.push(
        makeRule({
          policyId: "policy_cross_region_retrieval_blocked",
          title: "Cross-region retrieval boundary",
          category: "SOVEREIGNTY",
          effect: "DENY",
          status: "FAILED",
          reason: `User ${user.id} is restricted to assigned regions ${user.assignedRegions.join(", ")}.`
        })
      );
    } else {
      ruleResults.push(
        makeRule({
          policyId: "policy_india_only_access",
          title: "Assigned region boundary",
          category: "ABAC",
          effect: "ALLOW",
          status: "PASSED",
          reason: `Requested region ${resource.targetRegion} is within the subject's assigned sovereign boundary.`
        })
      );
    }

    if (
      user.role === "POLICY_ADMIN" &&
      user.region === "GLOBAL" &&
      resource.targetRegion !== "IN"
    ) {
      requiredControls.push("governance_override", "enhanced_audit_review");
      governanceTags.push("cross-region-governance");
      ruleResults.push(
        makeRule({
          policyId: "policy_governance_override_audit",
          title: "Governance override for cross-region access",
          category: "SOVEREIGNTY",
          effect: "CONSTRAIN",
          status: "CONSTRAINED",
          reason: `Governance override permits ${resource.targetRegion} access with constrained routing and enhanced audit controls.`
        })
      );
    }

    if (compareClassification(resource.requestedClassification, user.clearance) > 0) {
      ruleResults.push(
        makeRule({
          policyId: "policy_no_top_secret_for_analyst_l2",
          title: "Clearance ceiling",
          category: "CLASSIFICATION",
          effect: "DENY",
          status: "FAILED",
          reason: `Requested classification ${resource.requestedClassification} exceeds user clearance ${user.clearance}.`
        })
      );
    } else if (
      compareClassification(resource.requestedClassification, policyConfig.clearanceCeiling) > 0
    ) {
      ruleResults.push(
        makeRule({
          policyId: "policy_global_clearance_ceiling",
          title: "Global clearance ceiling enforcement",
          category: "CLASSIFICATION",
          effect: "DENY",
          status: "FAILED",
          reason: `Requested classification ${resource.requestedClassification} exceeds global policy clearance ceiling limit of ${policyConfig.clearanceCeiling}.`
        })
      );
    } else if (
      requestedModelPolicy &&
      compareClassification(
        resource.requestedClassification,
        requestedModelPolicy.maxClassification
      ) > 0
    ) {
      ruleResults.push(
        makeRule({
          policyId: "policy_approved_models_by_clearance",
          title: "Model classification ceiling",
          category: "MODEL",
          effect: "DENY",
          status: "FAILED",
          reason: `Model ${resource.requestedModel} is capped at classification ${requestedModelPolicy.maxClassification}.`
        })
      );
    } else if (
      requestedDataDomain &&
      compareClassification(
        resource.requestedClassification,
        requestedDataDomain.classification
      ) > 0
    ) {
      ruleResults.push(
        makeRule({
          policyId: "policy_data_domain_isolation",
          title: "Data-domain classification ceiling",
          category: "CLASSIFICATION",
          effect: "DENY",
          status: "FAILED",
          reason: `Data domain ${dataDomainId} is capped at classification ${requestedDataDomain.classification}.`
        })
      );
    } else {
      ruleResults.push(
        makeRule({
          policyId: "policy_no_top_secret_for_analyst_l2",
          title: "Clearance ceiling check",
          category: "CLASSIFICATION",
          effect: "ALLOW",
          status: "PASSED",
          reason: `Requested classification ${resource.requestedClassification} is within clearance boundaries.`
        })
      );
    }

    if (user.role === "ANALYST_L2" && resource.requestedClassification === "SECRET") {
      ruleResults.push(
        makeRule({
          policyId: "policy_india_only_access",
          title: "Analyst operational lane",
          category: "RBAC",
          effect: "ALLOW",
          status: "PASSED",
          reason: "Analyst L2 is approved for India SECRET workflow requests."
        })
      );
    }

    // Business hours enforcement
    const businessHoursRoles: typeof user.role[] = ["ANALYST_L2", "INTELLIGENCE_REVIEWER"];
    if (
      businessHoursRoles.includes(user.role) &&
      environment.stage !== "STAGE_3"
    ) {
      const hourUTC =
        environment.requestHourUTC ??
        new Date(environment.evaluatedAt).getUTCHours();
      const inBusinessHours = hourUTC >= 6 && hourUTC < 20;
      if (!inBusinessHours) {
        ruleResults.push(
          makeRule({
            policyId: "policy_business_hours_enforcement",
            title: "Business hours enforcement",
            category: "ABAC",
            effect: "DENY",
            status: "FAILED",
            reason: "Access restricted to business hours (06:00-20:00 UTC) for this role"
          })
        );
      } else {
        ruleResults.push(
          makeRule({
            policyId: "policy_business_hours_enforcement",
            title: "Business hours enforcement",
            category: "ABAC",
            effect: "ALLOW",
            status: "PASSED",
            reason: `Request at UTC hour ${hourUTC} is within business hours window for role ${user.role}.`
          })
        );
      }
    }

    // Location boundary check
    const requestOriginRegion = environment.requestOriginRegion ?? user.region;
    if (
      requestOriginRegion &&
      resource.targetRegion &&
      requestOriginRegion !== resource.targetRegion &&
      requestOriginRegion !== "GLOBAL" &&
      user.role !== "POLICY_ADMIN"
    ) {
      ruleResults.push(
        makeRule({
          policyId: "policy_location_boundary",
          title: "Location boundary",
          category: "ABAC",
          effect: "CONSTRAIN",
          status: "CONSTRAINED",
          reason: `Request origin region ${requestOriginRegion} does not match target resource region ${resource.targetRegion}; access constrained for audit.`
        })
      );
    }

    // Published Data Sovereignty policy region boundary (Policy Lifecycle →
    // federis_policies, type=DATA_SOVEREIGNTY, status=PUBLISHED). Approved,
    // human-published governance records are enforced for real: if any
    // published policy declares an explicit `content.regions` allow-list,
    // requests targeting a region outside that union are denied.
    const publishedAllowedRegions =
      await this.extras?.sovereigntyPolicyReader?.getPublishedAllowedRegions();
    if (publishedAllowedRegions && !publishedAllowedRegions.includes(resource.targetRegion)) {
      ruleResults.push(
        makeRule({
          policyId: "policy_published_data_sovereignty",
          title: "Published data sovereignty region boundary",
          category: "SOVEREIGNTY",
          effect: "DENY",
          status: "FAILED",
          reason: `Region ${resource.targetRegion} is not permitted by the published Data Sovereignty policy (allowed: ${publishedAllowedRegions.join(", ")}).`
        })
      );
    }

    // RBI FREE-AI advisory overlay (mirrors ops/opa/policies/federis/rbi-compliance.rego).
    // Surfaced as CONSTRAIN evidence rather than DENY: the platform already has
    // intentional, model- and role-specific multi-region allowances (e.g. the
    // federis-strategic-review model's explicit IN/US/EU allow-list) that this
    // overlay must not silently override. It becomes a hard block only once a
    // real per-tenant "this is an RBI-regulated workload" signal exists to scope it.
    // With FEDERIS_OPA_RBI_ENFORCEMENT=enforce (an RBI-regulated
    // deployment) it is a hard block, same as the OPA path.
    if (resource.targetRegion !== "IN" && user.role !== "POLICY_ADMIN") {
      const enforce = this.extras?.rbiEnforcement === "enforce";
      ruleResults.push(
        makeRule({
          policyId: "rbi_data_residency",
          title: enforce ? "RBI FREE-AI: India data residency" : "RBI FREE-AI: India data residency (advisory)",
          category: "SOVEREIGNTY",
          effect: enforce ? "DENY" : "CONSTRAIN",
          status: enforce ? "FAILED" : "CONSTRAINED",
          reason: enforce
            ? `RBI Clause 8.3: target region ${resource.targetRegion} is outside the India data-residency boundary.`
            : `RBI Clause 8.3: target region ${resource.targetRegion} is outside the RBI-preferred IN boundary; flagged for compliance review.`
        })
      );
    }

    // RBI FREE-AI Clause 6.3: unverified users are capped at 2000 tokens per
    // request until identity verification completes. This is a genuine new
    // hard block — it only affects PENDING (unverified) accounts and does not
    // interact with any existing region/role/model allowance.
    if (verificationStatus === "UNVERIFIED" && (resource.requestedTokens ?? 0) > 2000) {
      ruleResults.push(
        makeRule({
          policyId: "rbi_token_limit_unverified",
          title: "RBI FREE-AI: Token limit for unverified users",
          category: "ABAC",
          effect: "DENY",
          status: "FAILED",
          reason: `RBI Clause 6.3: unverified user requested ${resource.requestedTokens} tokens; the limit is 2000 tokens until identity verification is complete.`
        })
      );
    }

    const failedRules = ruleResults.filter((rule) => rule.status === "FAILED");
    const constrainedRules = ruleResults.filter(
      (rule) => rule.status === "CONSTRAINED"
    );

    if (failedRules.length > 0) {
      reasons.push(...failedRules.map((rule) => rule.reason));
    } else if (constrainedRules.length > 0) {
      reasons.push(...constrainedRules.map((rule) => rule.reason));
    } else {
      reasons.push(
        "Request satisfied role-based and attribute-based control plane policies."
      );
    }

    const outcome: PolicyOutcome =
      failedRules.length > 0
        ? "DENY"
        : constrainedRules.length > 0
          ? "ALLOW_WITH_CONSTRAINTS"
          : "ALLOW";

    return {
      decisionId: `policy_${requestContext.requestId}`,
      outcome,
      reasons,
      appliedPolicyIds: ruleResults.map((rule) => rule.policyId),
      constraints: {
        allowedRegions:
          user.role === "POLICY_ADMIN" && constrainedRules.length > 0
            ? [resource.targetRegion]
            : [...user.assignedRegions],
        maxClassification: user.clearance,
        allowedModels: [...user.allowedModels],
        effectiveRegion: resource.targetRegion,
        effectiveClassification:
          compareClassification(resource.requestedClassification, user.clearance) > 0
            ? user.clearance
            : resource.requestedClassification,
        requiredControls,
        governanceTags,
        // Independent of `outcome` (which is ALLOW_WITH_CONSTRAINTS here,
        // not DENY) — computed directly from the same two checks above
        // rather than parsed back out of ruleResults/reasons strings.
        retrievalAllowed:
          (!policyConfig.workspaceEntitlement || subjectWorkspaceIds.includes(workspaceId)) &&
          (!policyConfig.dataDomainIsolation || subjectDataDomains.includes(dataDomainId))
      },
      evaluatedAt: environment.evaluatedAt,
      requestContext,
      ruleResults
    };
  }
}

const buildFailClosedDecision = (
  requestContext: RequestContext,
  branch: string
): PolicyDecision => ({
  decisionId: `opa_fail_closed_${requestContext.requestId}`,
  outcome: "DENY",
  reasons: ["OPA policy engine is unreachable. Request denied by fail-closed policy."],
  appliedPolicyIds: ["opa_fail_closed"],
  constraints: {
    allowedRegions: [],
    maxClassification: requestContext.user.clearance,
    allowedModels: [],
    effectiveRegion: requestContext.resource.targetRegion,
    effectiveClassification: requestContext.resource.requestedClassification,
    requiredControls: ["opa_fail_closed"],
    governanceTags: ["opa-fail-closed"],
    retrievalAllowed: false
  },
  evaluatedAt: new Date().toISOString(),
  requestContext,
  ruleResults: [
    {
      policyId: "opa_fail_closed",
      title: "OPA fail-closed enforcement",
      category: "SOVEREIGNTY",
      effect: "DENY",
      status: "FAILED",
      reason: `OPA policy engine is unreachable (${branch}). Request denied by fail-closed policy.`
    }
  ]
});

type OpaPolicyEngineOptions = {
  baseUrl: string;
  policyPath: string;
  timeoutMs: number;
  fetcher?: typeof fetch;
  failClosed?: boolean;
  rbiComplianceEnabled?: boolean;
  rbiPolicyPath?: string;
  rbiEnforcement?: "advisory" | "enforce";
  dynamicPoliciesEnabled?: boolean;
};

type RbiComplianceDecision = {
  outcome: "ALLOW" | "ALLOW_WITH_CONSTRAINTS" | "DENY";
  ruleResults: Array<{
    policyId: string;
    title: string;
    category: string;
    effect: string;
    status: string;
    reason: string;
  }>;
};

const isRbiComplianceDecision = (value: unknown): value is RbiComplianceDecision =>
  typeof value === "object" &&
  value !== null &&
  "outcome" in value &&
  Array.isArray((value as { ruleResults?: unknown }).ruleResults);

const KNOWN_RULE_CATEGORIES = new Set([
  "RBAC",
  "ABAC",
  "SOVEREIGNTY",
  "CLASSIFICATION",
  "MODEL"
]);

/**
 * RBI enforcement (FEDERIS_OPA_RBI_ENFORCEMENT=enforce): an RBI DENY denies
 * the request, carrying the RBI rules that failed. Anything short of a DENY
 * — and every advisory deployment — goes through mergeRbiAdvisory below.
 */
const mergeRbiEnforced = (
  primary: PolicyDecision,
  rbi: RbiComplianceDecision
): PolicyDecision => {
  if (primary.outcome === "DENY" || rbi.outcome !== "DENY") {
    return mergeRbiAdvisory(primary, rbi);
  }
  const failedRules: PolicyRuleResult[] = rbi.ruleResults
    .filter((rule) => rule.effect === "DENY")
    .map((rule) => ({
      policyId: rule.policyId,
      title: rule.title,
      category: (KNOWN_RULE_CATEGORIES.has(rule.category) ? rule.category : "SOVEREIGNTY") as PolicyRuleResult["category"],
      effect: "DENY",
      status: "FAILED",
      reason: rule.reason
    }));
  return {
    ...primary,
    outcome: "DENY",
    reasons: [...primary.reasons, ...failedRules.map((rule) => rule.reason)],
    appliedPolicyIds: [...primary.appliedPolicyIds, ...failedRules.map((rule) => rule.policyId)],
    ruleResults: [...primary.ruleResults, ...failedRules]
  };
};

/**
 * Folds the RBI FREE-AI compliance overlay (ops/opa/policies/federis/rbi-
 * compliance.rego) into the primary control-plane decision as advisory
 * evidence only. A primary DENY is never overridden, and the overlay can at
 * most upgrade ALLOW -> ALLOW_WITH_CONSTRAINTS — it never manufactures a new
 * DENY on its own. This mirrors RuleBasedPolicyEngine's treatment of the same
 * rules: the platform has intentional multi-region role/model allowances
 * (e.g. federis-strategic-review's explicit IN/US/EU allow-list) that this
 * overlay must not silently break until a real per-tenant "this is an
 * RBI-regulated workload" signal exists to scope a hard block correctly.
 */
const mergeRbiAdvisory = (
  primary: PolicyDecision,
  rbi: RbiComplianceDecision | null
): PolicyDecision => {
  if (!rbi || rbi.ruleResults.length === 0 || primary.outcome === "DENY") {
    return primary;
  }

  const advisoryRuleResults: PolicyRuleResult[] = rbi.ruleResults.map((rule) => ({
    policyId: rule.policyId,
    title: `${rule.title} (advisory)`,
    category: (KNOWN_RULE_CATEGORIES.has(rule.category)
      ? rule.category
      : "SOVEREIGNTY") as PolicyRuleResult["category"],
    effect: "CONSTRAIN",
    status: "CONSTRAINED",
    reason: rule.reason
  }));

  return {
    ...primary,
    outcome: "ALLOW_WITH_CONSTRAINTS",
    reasons: [...primary.reasons, ...advisoryRuleResults.map((rule) => rule.reason)],
    appliedPolicyIds: [
      ...primary.appliedPolicyIds,
      ...advisoryRuleResults.map((rule) => rule.policyId)
    ],
    ruleResults: [...primary.ruleResults, ...advisoryRuleResults],
    constraints: {
      ...primary.constraints,
      requiredControls: [
        ...new Set([...primary.constraints.requiredControls, "rbi_free_ai_advisory_review"])
      ],
      governanceTags: [
        ...new Set([...primary.constraints.governanceTags, "rbi-free-ai-advisory"])
      ]
    }
  };
};

// ============================================================================
// Dynamic (admin-authored) policies
//
// Each dynamic policy is its own independent Rego module — package
// `federis.custom.<slug>` — deployed through the OPA Bundle Sync UI. Unlike
// custom modules under any other package (which deploy but are never
// queried, see isEnforcedPolicy in opa-bundle-sync.ts), every ACTIVE dynamic
// policy is queried as its own OPA data document, in parallel with the
// primary control-plane decision, and given REAL deny authority — the same
// as the hardcoded rules. This is what makes policy creation genuinely
// self-service: activating a policy takes effect on the next request
// (bounded by PostgresDynamicPolicyReader's cache TTL), with no code change,
// no redeploy, no developer in the loop.
//
// Composing this way — as independent documents merged by fixed TypeScript
// logic — is what avoids Rego's eval_conflict_error: two independently
// authored policies can never collide over the same rule name, because they
// are never the same rule. See dynamic-policy-reader.ts for discovery.
// ============================================================================

type SimplePolicyRule = {
  policyId?: string;
  title?: string;
  category?: string;
  reason?: string;
};

type SimplePolicyDocument = {
  deny_rules?: SimplePolicyRule[];
  constrain_rules?: SimplePolicyRule[];
};

const isSimplePolicyDocument = (value: unknown): value is SimplePolicyDocument => {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { deny_rules?: unknown; constrain_rules?: unknown };
  const isRuleArray = (v: unknown) => v === undefined || Array.isArray(v);
  return isRuleArray(candidate.deny_rules) && isRuleArray(candidate.constrain_rules);
};

const toDynamicRuleResult = (
  rule: SimplePolicyRule,
  effect: "DENY" | "CONSTRAIN"
): PolicyRuleResult => ({
  policyId: rule.policyId ?? "dynamic_policy_rule",
  title: rule.title ?? "Dynamic policy rule",
  category: (rule.category && KNOWN_RULE_CATEGORIES.has(rule.category)
    ? rule.category
    : "ABAC") as PolicyRuleResult["category"],
  effect,
  status: effect === "DENY" ? "FAILED" : "CONSTRAINED",
  reason: rule.reason ?? "Denied by a dynamically enforced policy."
});

/**
 * Folds admin-authored dynamic policy results into the primary decision
 * with REAL authority: any dynamic deny_rule flips the outcome to DENY
 * regardless of what the primary control-plane decision said (a dynamic
 * policy can only add restriction, never remove one the primary decision
 * already applied). This is intentionally different from mergeRbiAdvisory,
 * which can never itself produce a DENY — dynamic policies are first-class,
 * reviewed-and-activated-by-an-admin rules, not a blanket compliance overlay
 * with known false-positive risk against existing allowances.
 */
const mergeDynamicPolicies = (
  primary: PolicyDecision,
  denyRules: PolicyRuleResult[],
  constrainRules: PolicyRuleResult[]
): PolicyDecision => {
  if (denyRules.length === 0 && constrainRules.length === 0) {
    return primary;
  }

  const newRuleResults = [...denyRules, ...constrainRules];
  const outcome: PolicyOutcome =
    denyRules.length > 0 || primary.outcome === "DENY"
      ? "DENY"
      : constrainRules.length > 0 || primary.outcome === "ALLOW_WITH_CONSTRAINTS"
        ? "ALLOW_WITH_CONSTRAINTS"
        : "ALLOW";

  return {
    ...primary,
    outcome,
    reasons: [...primary.reasons, ...newRuleResults.map((rule) => rule.reason)],
    appliedPolicyIds: [...primary.appliedPolicyIds, ...newRuleResults.map((rule) => rule.policyId)],
    ruleResults: [...primary.ruleResults, ...newRuleResults],
    constraints: {
      ...primary.constraints,
      requiredControls: [
        ...new Set([...primary.constraints.requiredControls, "dynamic_policy_review"])
      ],
      governanceTags: [...new Set([...primary.constraints.governanceTags, "dynamic-policy"])]
    }
  };
};

export class OpaPolicyEngine implements PolicyEngine {
  private readonly fetcher: typeof fetch;
  private readonly fallback: RuleBasedPolicyEngine;
  private readonly adminRegistry: AdminRegistry | undefined;

  constructor(
    private readonly options: OpaPolicyEngineOptions & {
      adminRegistry?: AdminRegistry;
      extras?: RuleBasedPolicyEngineExtras;
      dynamicPolicyReader?: DynamicPolicyReader;
    }
  ) {
    this.fetcher = options.fetcher ?? fetch;
    this.adminRegistry = options.adminRegistry;
    this.fallback = new RuleBasedPolicyEngine(options.adminRegistry, options.extras);
  }

  /**
   * Queries every ACTIVE admin-authored dynamic policy (package
   * federis.custom.*) as its own independent OPA data document, in
   * parallel. A single policy's rego bug or network failure only excludes
   * that one policy from this decision — it can never block or crash the
   * whole evaluation. Never throws.
   */
  private async queryDynamicPolicies(
    requestContext: RequestContext
  ): Promise<{ denyRules: PolicyRuleResult[]; constrainRules: PolicyRuleResult[] }> {
    const empty = { denyRules: [], constrainRules: [] };
    if (this.options.dynamicPoliciesEnabled === false || !this.options.dynamicPolicyReader) {
      return empty;
    }

    let paths: string[];
    try {
      paths = await this.options.dynamicPolicyReader.listActiveDynamicPolicyPaths();
    } catch (error) {
      console.warn("[POLICY] Could not list active dynamic policies", error);
      return empty;
    }
    if (paths.length === 0) return empty;

    const documents = await Promise.all(
      paths.map(async (path) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
        try {
          const url = new URL(`/v1/data/${path}`, this.options.baseUrl);
          const response = await this.fetcher(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ input: requestContext }),
            signal: controller.signal
          });
          if (!response.ok) return null;
          const payload = (await response.json()) as unknown;
          const doc =
            typeof payload === "object" && payload !== null && "result" in payload
              ? (payload as { result: unknown }).result
              : payload;
          return isSimplePolicyDocument(doc) ? doc : null;
        } catch (error) {
          console.warn(
            `[POLICY] Dynamic policy query failed for ${path}, excluding it from this decision`,
            error
          );
          return null;
        } finally {
          clearTimeout(timeout);
        }
      })
    );

    const denyRules: PolicyRuleResult[] = [];
    const constrainRules: PolicyRuleResult[] = [];
    for (const doc of documents) {
      if (!doc) continue;
      for (const rule of doc.deny_rules ?? []) denyRules.push(toDynamicRuleResult(rule, "DENY"));
      for (const rule of doc.constrain_rules ?? []) {
        constrainRules.push(toDynamicRuleResult(rule, "CONSTRAIN"));
      }
    }
    return { denyRules, constrainRules };
  }

  /** Fires the advisory RBI compliance query; never throws, never blocks the primary decision. */
  private async queryRbiCompliance(
    requestContext: RequestContext
  ): Promise<RbiComplianceDecision | null> {
    if (!this.options.rbiComplianceEnabled || !this.options.rbiPolicyPath) return null;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    try {
      const url = new URL(this.options.rbiPolicyPath, this.options.baseUrl);
      const response = await this.fetcher(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: requestContext }),
        signal: controller.signal
      });
      if (!response.ok) return null;
      const payload = (await response.json()) as unknown;
      const result =
        typeof payload === "object" && payload !== null && "result" in payload
          ? (payload as { result: unknown }).result
          : payload;
      return isRbiComplianceDecision(result) ? result : null;
    } catch {
      // Advisory only — a failed/unreachable RBI query must never affect the
      // primary (fail-closed) enforcement decision.
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  async evaluate(requestContext: RequestContext): Promise<PolicyDecision> {
    const enrichedContext: RequestContext = requestContext.user.verificationStatus
      ? requestContext
      : {
          ...requestContext,
          user: {
            ...requestContext.user,
            verificationStatus: await resolveVerificationStatus(
              this.adminRegistry,
              requestContext.user.id
            )
          }
        };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    const url = new URL(this.options.policyPath, this.options.baseUrl);

    try {
      const [response, rbiDecision, dynamicPolicies] = await Promise.all([
        this.fetcher(url, {
          method: "POST",
          headers: {
            "content-type": "application/json"
          },
          body: JSON.stringify({ input: enrichedContext }),
          signal: controller.signal
        }),
        this.queryRbiCompliance(enrichedContext),
        this.queryDynamicPolicies(enrichedContext)
      ]);

      if (!response.ok) {
        console.warn(`[POLICY] OPA returned HTTP ${response.status}, falling back to built-in engine`);
        if (this.options.failClosed) {
          console.error("[POLICY] OPA unavailable and fail-closed mode is active — denying request.");
          return buildFailClosedDecision(enrichedContext, "OPA returned HTTP error");
        }
        return this.fallback.evaluate(enrichedContext);
      }

      const payload = (await response.json()) as unknown;
      const parsed = PolicyDecisionSchema.safeParse(
        typeof payload === "object" &&
          payload !== null &&
          "result" in payload
          ? payload.result
          : payload
      );

      if (!parsed.success) {
        console.warn("[POLICY] OPA returned invalid decision contract, falling back to built-in engine");
        if (this.options.failClosed) {
          console.error("[POLICY] OPA unavailable and fail-closed mode is active — denying request.");
          return buildFailClosedDecision(enrichedContext, "invalid contract");
        }
        return this.fallback.evaluate(enrichedContext);
      }

      const withDynamicPolicies = mergeDynamicPolicies(
        parsed.data,
        dynamicPolicies.denyRules,
        dynamicPolicies.constrainRules
      );
      if (this.options.rbiEnforcement === "enforce" && this.options.rbiComplianceEnabled && this.options.rbiPolicyPath) {
        if (!rbiDecision) {
          // Enforced RBI policy that didn't answer: fail closed like the
          // primary decision would.
          if (this.options.failClosed) {
            console.error("[POLICY] RBI compliance policy unavailable in enforce mode — denying request.");
            return buildFailClosedDecision(enrichedContext, "RBI compliance policy unavailable");
          }
          return withDynamicPolicies;
        }
        return mergeRbiEnforced(withDynamicPolicies, rbiDecision);
      }
      return mergeRbiAdvisory(withDynamicPolicies, rbiDecision);
    } catch (error) {
      const detail =
        error instanceof Error && error.name === "AbortError"
          ? `timed out after ${this.options.timeoutMs}ms`
          : "unavailable";
      console.warn(`[POLICY] OPA ${detail}, falling back to built-in engine`);
      if (this.options.failClosed) {
        console.error("[POLICY] OPA unavailable and fail-closed mode is active — denying request.");
        return buildFailClosedDecision(enrichedContext, "network error");
      }
      return this.fallback.evaluate(enrichedContext);
    } finally {
      clearTimeout(timeout);
    }
  }
}

export const buildPolicyEngine = (config: Pick<
  ApiConfig,
  | "FEDERIS_POLICY_ENGINE_MODE"
  | "FEDERIS_OPA_URL"
  | "FEDERIS_OPA_POLICY_PATH"
  | "FEDERIS_OPA_TIMEOUT_MS"
  | "FEDERIS_OPA_FAIL_CLOSED"
  | "FEDERIS_OPA_RBI_COMPLIANCE_ENABLED"
  | "FEDERIS_OPA_RBI_POLICY_PATH"
  | "FEDERIS_OPA_RBI_ENFORCEMENT"
  | "FEDERIS_OPA_DYNAMIC_POLICIES_ENABLED"
  | "FEDERIS_DEPLOYMENT_PROFILE"
>, overrides?: {
  fetcher?: typeof fetch;
  adminRegistry?: AdminRegistry;
  sovereigntyPolicyReader?: SovereigntyPolicyReader;
  dynamicPolicyReader?: DynamicPolicyReader;
}): PolicyEngine => {
  const extras: RuleBasedPolicyEngineExtras = {
    ...(overrides?.sovereigntyPolicyReader
      ? { sovereigntyPolicyReader: overrides.sovereigntyPolicyReader }
      : {}),
    deploymentProfile: config.FEDERIS_DEPLOYMENT_PROFILE,
    rbiEnforcement: config.FEDERIS_OPA_RBI_ENFORCEMENT
  };

  return config.FEDERIS_POLICY_ENGINE_MODE === "opa"
    ? new OpaPolicyEngine({
        baseUrl: config.FEDERIS_OPA_URL,
        policyPath: config.FEDERIS_OPA_POLICY_PATH,
        timeoutMs: config.FEDERIS_OPA_TIMEOUT_MS,
        failClosed: config.FEDERIS_OPA_FAIL_CLOSED,
        rbiComplianceEnabled: config.FEDERIS_OPA_RBI_COMPLIANCE_ENABLED,
        rbiPolicyPath: config.FEDERIS_OPA_RBI_POLICY_PATH,
        rbiEnforcement: config.FEDERIS_OPA_RBI_ENFORCEMENT,
        dynamicPoliciesEnabled: config.FEDERIS_OPA_DYNAMIC_POLICIES_ENABLED,
        ...(overrides?.fetcher ? { fetcher: overrides.fetcher } : {}),
        adminRegistry: overrides?.adminRegistry,
        extras,
        dynamicPolicyReader: overrides?.dynamicPolicyReader
      })
    : new RuleBasedPolicyEngine(overrides?.adminRegistry, extras);
};
