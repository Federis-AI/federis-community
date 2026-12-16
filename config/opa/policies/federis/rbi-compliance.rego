# Federis AI — RBI FREE-AI compliance rules
# Story 065: Real Rego policy rules for RBI compliance enforcement
#
# This policy evaluates a RequestContext (user, resource, environment)
# against RBI FREE-AI governance requirements and returns a PolicyDecision.
#
# Reference: RBI FREE-AI Master Directions, Clause 4 (Governance),
# Clause 6 (Risk Management), Clause 8 (Audit and Records),
# Clause 10 (Vendor and Outsourcing Controls).

package federis.rbi_compliance

import rego.v1

# ─── ALLOW / DENY decision ────────────────────────────────────────────────────

default allow := false

allow if {
    count(deny_rules) == 0
    count(constrain_rules) == 0
}

# ─── Deny rules ───────────────────────────────────────────────────────────────

deny_rules contains rule if {
    # RBI FREE-AI Clause 4.1: Regulated entities must operate under an
    # approved AI governance framework. Requests without a verified
    # approval status must be denied.
    not input.user.role in {"POLICY_ADMIN", "AUDIT_OFFICER"}
    not input.resource.tenantId
    rule := {
        "policyId": "rbi_governance_tenant_required",
        "title": "RBI FREE-AI: Tenant governance context required",
        "category": "ABAC",
        "effect": "DENY",
        "status": "FAILED",
        "reason": "RBI Clause 4.1: Request lacks tenant governance context — deny per free-AI mandate.",
        "suggestedAction": "Attach a valid tenantId to the request principal or resource context."
    }
}

deny_rules contains rule if {
    # RBI FREE-AI Clause 6.2: AI risk classification must not exceed
    # the regulated entity's approved risk tier.
    input.resource.requestedClassification == "TOP_SECRET"
    not input.user.clearance in {"TOP_SECRET"}
    rule := {
        "policyId": "rbi_clearance_ceiling",
        "title": "RBI FREE-AI: Clearance ceiling for regulated workloads",
        "category": "CLASSIFICATION",
        "effect": "DENY",
        "status": "FAILED",
        "reason": sprintf(
            "RBI Clause 6.2: User clearance %v is insufficient for classification TOP_SECRET.",
            [input.user.clearance]
        ),
        "suggestedAction": "Request downgrade of classification to SECRET or below, or elevate user clearance via approved process."
    }
}

deny_rules contains rule if {
    # RBI FREE-AI Clause 8.3: Audit events must be routed only within
    # approved sovereign data boundaries (India region only for RBI).
    input.resource.targetRegion != "IN"
    not input.user.role in {"POLICY_ADMIN"}
    rule := {
        "policyId": "rbi_data_residency",
        "title": "RBI FREE-AI: India data residency enforcement",
        "category": "SOVEREIGNTY",
        "effect": "DENY",
        "status": "FAILED",
        "reason": sprintf(
            "RBI Clause 8.3: Data residency violation — target region %v is outside the RBI-approved IN boundary.",
            [input.resource.targetRegion]
        ),
        "suggestedAction": "Change targetRegion to IN. Cross-border requests require POLICY_ADMIN override with enhanced audit evidence."
    }
}

deny_rules contains rule if {
    # RBI FREE-AI Clause 10.2: Vendor and outsourcing controls require
    # that all AI model usage is approved and catalogued. Unknown models
    # must be denied.
    not input.resource.requestedModel in rbi_approved_models
    rule := {
        "policyId": "rbi_approved_model_registry",
        "title": "RBI FREE-AI: Approved model registry gate",
        "category": "MODEL",
        "effect": "DENY",
        "status": "FAILED",
        "reason": sprintf(
            "RBI Clause 10.2: Model %v is not in the RBI-approved model catalog.",
            [input.resource.requestedModel]
        ),
        "suggestedAction": "Register the model in the Federis AI catalog with an RBI-approved governance record before use."
    }
}

deny_rules contains rule if {
    # Story 072: Token limit for unverified users
    input.user.verificationStatus == "UNVERIFIED"
    object.get(input.resource, "requestedTokens", 0) > 2000
    rule := {
        "policyId": "rbi_token_limit_unverified",
        "title": "RBI FREE-AI: Token limit for unverified users",
        "category": "ABAC",
        "effect": "DENY",
        "status": "FAILED",
        "reason": sprintf(
            "RBI Clause 6.3: Unverified user requested %v tokens; limit is 2000 tokens until identity verification is complete.",
            [object.get(input.resource, "requestedTokens", 0)]
        ),
        "suggestedAction": "Complete identity verification to increase token limits, or reduce the requested token count to 2000 or fewer."
    }
}

# ─── Constrain rules ──────────────────────────────────────────────────────────

constrain_rules contains rule if {
    # Location boundary cross-check: constrain (not deny) for audit.
    object.get(input.environment, "requestOriginRegion", "") != input.resource.targetRegion
    object.get(input.environment, "requestOriginRegion", "") != ""
    object.get(input.environment, "requestOriginRegion", "") != "GLOBAL"
    not input.user.role in {"POLICY_ADMIN"}
    rule := {
        "policyId": "rbi_location_boundary",
        "title": "RBI FREE-AI: Cross-region access constrained for audit",
        "category": "ABAC",
        "effect": "CONSTRAIN",
        "status": "CONSTRAINED",
        "reason": sprintf(
            "RBI Clause 8.4: Origin region %v does not match target region %v — constrained with enhanced audit.",
            [input.environment.requestOriginRegion, input.resource.targetRegion]
        ),
        "suggestedAction": "Ensure origin and target regions match, or confirm cross-region approval is on file."
    }
}

# ─── Approved model registry ──────────────────────────────────────────────────

rbi_approved_models := {
    "federis-secure-mini",
    "federis-secure-ops",
    "federis-strategic-review",
    "federis-fraud-risk",
    "federis-civic-response",
    "llama-3.2-1b-instruct"
}

# ─── Decision output ──────────────────────────────────────────────────────────

outcome := "DENY" if count(deny_rules) > 0
outcome := "ALLOW_WITH_CONSTRAINTS" if {
    count(deny_rules) == 0
    count(constrain_rules) > 0
}
outcome := "ALLOW" if {
    count(deny_rules) == 0
    count(constrain_rules) == 0
}

decision := {
    "outcome": outcome,
    "denyRuleCount": count(deny_rules),
    "constrainRuleCount": count(constrain_rules),
    "ruleResults": array.concat(
        [rule | some rule in deny_rules],
        [rule | some rule in constrain_rules]
    )
}
