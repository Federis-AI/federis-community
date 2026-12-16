package federis.control_plane

import rego.v1

classification_rank := {
  "PUBLIC": 0,
  "CONFIDENTIAL": 1,
  "SECRET": 2,
  "TOP_SECRET": 3
}

model_policies := {
  "federis-secure-mini": {
    "policy_id": "policy_approved_models_by_clearance",
    "approved_roles": [
      "ANALYST_L2",
      "COMMANDER_OPS",
      "POLICY_ADMIN",
      "AUDIT_OFFICER",
      "INTELLIGENCE_REVIEWER"
    ],
    "max_classification": "SECRET"
  },
  "federis-secure-ops": {
    "policy_id": "policy_secure_ops_role_gate",
    "approved_roles": [
      "COMMANDER_OPS",
      "POLICY_ADMIN"
    ],
    "max_classification": "TOP_SECRET"
  },
  "federis-strategic-review": {
    "policy_id": "policy_secure_ops_role_gate",
    "approved_roles": [
      "POLICY_ADMIN"
    ],
    "max_classification": "TOP_SECRET"
  },
  "federis-aml-high-risk-agent": {
    "policy_id": "policy_high_risk_aml_agent_role_gate",
    "approved_roles": [
      "POLICY_ADMIN",
      "AUDIT_OFFICER"
    ],
    "max_classification": "SECRET"
  }
}

requested_model_policy := model_policies[input.resource.requestedModel]

classification_at_most(candidate, ceiling) if {
  classification_rank[candidate] <= classification_rank[ceiling]
}

governance_override if {
  input.user.role == "POLICY_ADMIN"
  input.user.region == "GLOBAL"
  input.resource.targetRegion != "IN"
}

region_allowed if {
  input.resource.targetRegion in input.user.assignedRegions
}

region_or_override if { region_allowed }
region_or_override if { governance_override }

model_registered if {
  requested_model_policy
}

model_role_allowed if {
  model_registered
  input.user.role in requested_model_policy.approved_roles
}

model_allow_listed if {
  input.resource.requestedModel in input.user.allowedModels
}

workspace_allowed if {
  input.resource.workspaceId in input.user.workspaceIds
}

data_domain_allowed if {
  input.resource.dataDomainId in input.user.allowedDataDomains
}

business_hours_applicable if {
  input.user.role in {"ANALYST_L2", "INTELLIGENCE_REVIEWER"}
  input.environment.stage != "STAGE_3"
}

request_hour_utc := object.get(input.environment, "requestHourUTC", 12)

business_hours_allowed if {
  not business_hours_applicable
}

business_hours_allowed if {
  business_hours_applicable
  request_hour_utc >= 6
  request_hour_utc < 20
}

clearance_allowed if {
  classification_at_most(input.resource.requestedClassification, input.user.clearance)
}

model_classification_allowed if {
  model_registered
  classification_at_most(
    input.resource.requestedClassification,
    requested_model_policy.max_classification
  )
}

decision := deny_model_unregistered if {
  not model_registered
}

decision := deny_workspace_entitlement if {
  model_registered
  not workspace_allowed
}

decision := deny_data_domain_isolation if {
  model_registered
  workspace_allowed
  not data_domain_allowed
}

decision := deny_model_role if {
  model_registered
  workspace_allowed
  data_domain_allowed
  not model_role_allowed
}

decision := deny_model_allowlist if {
  model_registered
  workspace_allowed
  data_domain_allowed
  model_role_allowed
  not model_allow_listed
}

decision := deny_region_boundary if {
  model_registered
  workspace_allowed
  data_domain_allowed
  model_role_allowed
  model_allow_listed
  not region_allowed
  not governance_override
}

decision := deny_clearance if {
  model_registered
  workspace_allowed
  data_domain_allowed
  model_role_allowed
  model_allow_listed
  region_or_override
  not clearance_allowed
}

decision := deny_model_classification if {
  model_registered
  workspace_allowed
  data_domain_allowed
  model_role_allowed
  model_allow_listed
  region_or_override
  clearance_allowed
  not model_classification_allowed
}

decision := deny_business_hours if {
  model_registered
  workspace_allowed
  data_domain_allowed
  model_role_allowed
  model_allow_listed
  region_or_override
  clearance_allowed
  model_classification_allowed
  not business_hours_allowed
}

decision := constrained_allow if {
  model_registered
  workspace_allowed
  data_domain_allowed
  model_role_allowed
  model_allow_listed
  governance_override
  clearance_allowed
  model_classification_allowed
  business_hours_allowed
}

decision := standard_allow

standard_allow := {
  "decisionId": sprintf("policy_%s", [input.requestId]),
  "outcome": "ALLOW",
  "reasons": [
    "Request satisfied role-based and attribute-based control plane policies."
  ],
  "appliedPolicyIds": [
    requested_model_policy.policy_id,
    "policy_india_only_access",
    "policy_no_top_secret_for_analyst_l2"
  ],
  "constraints": {
    "allowedRegions": input.user.assignedRegions,
    "maxClassification": input.user.clearance,
    "allowedModels": input.user.allowedModels,
    "effectiveRegion": input.resource.targetRegion,
    "effectiveClassification": input.resource.requestedClassification,
    "requiredControls": [
      "full_policy_audit"
    ],
    "governanceTags": [
      "opa",
      "rego-bundle"
    ]
  },
  "evaluatedAt": input.environment.evaluatedAt,
  "requestContext": input,
  "ruleResults": [
    {
      "policyId": requested_model_policy.policy_id,
      "title": "Role-based model access",
      "category": "RBAC",
      "effect": "ALLOW",
      "status": "PASSED",
      "reason": sprintf(
        "Role %s is approved for model %s.",
        [
          input.user.role,
          input.resource.requestedModel
        ]
      )
    }
  ]
} if {
  model_registered
  workspace_allowed
  data_domain_allowed
  model_role_allowed
  model_allow_listed
  region_allowed
  clearance_allowed
  model_classification_allowed
  business_hours_allowed
  not governance_override
}

constrained_allow := {
  "decisionId": sprintf("policy_%s", [input.requestId]),
  "outcome": "ALLOW_WITH_CONSTRAINTS",
  "reasons": [
    sprintf(
      "Governance override permits %s access with constrained routing and enhanced audit controls.",
      [input.resource.targetRegion]
    )
  ],
  "appliedPolicyIds": [
    requested_model_policy.policy_id,
    "policy_governance_override_audit"
  ],
  "constraints": {
    "allowedRegions": [
      input.resource.targetRegion
    ],
    "maxClassification": input.user.clearance,
    "allowedModels": input.user.allowedModels,
    "effectiveRegion": input.resource.targetRegion,
    "effectiveClassification": input.resource.requestedClassification,
    "requiredControls": [
      "full_policy_audit",
      "governance_override",
      "enhanced_audit_review"
    ],
    "governanceTags": [
      "opa",
      "rego-bundle",
      "cross-region-governance"
    ]
  },
  "evaluatedAt": input.environment.evaluatedAt,
  "requestContext": input,
  "ruleResults": [
    {
      "policyId": "policy_governance_override_audit",
      "title": "Governance override for cross-region access",
      "category": "SOVEREIGNTY",
      "effect": "CONSTRAIN",
      "status": "CONSTRAINED",
      "reason": sprintf(
        "Governance override permits %s access with constrained routing and enhanced audit controls.",
        [input.resource.targetRegion]
      )
    }
  ]
}

deny_model_unregistered := deny_decision(
  sprintf(
    "Model %s is not registered in the approved control plane catalog.",
    [input.resource.requestedModel]
  ),
  "policy_approved_models_by_clearance",
  "Approved model registry gate",
  "MODEL"
)

deny_model_role := deny_decision(
  sprintf(
    "Role %s is not approved to use model %s.",
    [
      input.user.role,
      input.resource.requestedModel
    ]
  ),
  requested_model_policy.policy_id,
  "Role-based model access",
  "RBAC"
)

deny_workspace_entitlement := deny_decision(
  sprintf(
    "User %s is not entitled to workspace %s.",
    [
      input.user.id,
      input.resource.workspaceId
    ]
  ),
  "policy_workspace_entitlement",
  "Workspace entitlement",
  "ABAC"
)

deny_data_domain_isolation := deny_decision(
  sprintf(
    "User %s is not entitled to data domain %s.",
    [
      input.user.id,
      input.resource.dataDomainId
    ]
  ),
  "policy_data_domain_isolation",
  "Data-domain isolation boundary",
  "ABAC"
)

deny_model_allowlist := deny_decision(
  sprintf(
    "User %s is not allow-listed for model %s.",
    [
      input.user.id,
      input.resource.requestedModel
    ]
  ),
  "policy_approved_models_by_clearance",
  "Subject model allow-list",
  "ABAC"
)

deny_business_hours := deny_decision(
  "Access restricted to business hours (06:00-20:00 UTC) for this role",
  "policy_business_hours_enforcement",
  "Business hours enforcement",
  "ABAC"
)

deny_region_boundary := deny_decision(
  sprintf(
    "User %s is restricted to assigned regions %s.",
    [
      input.user.id,
      concat(", ", input.user.assignedRegions)
    ]
  ),
  "policy_cross_region_retrieval_blocked",
  "Cross-region retrieval boundary",
  "SOVEREIGNTY"
)

deny_clearance := deny_decision(
  sprintf(
    "Requested classification %s exceeds user clearance %s.",
    [
      input.resource.requestedClassification,
      input.user.clearance
    ]
  ),
  "policy_no_top_secret_for_analyst_l2",
  "Clearance ceiling",
  "CLASSIFICATION"
)

deny_model_classification := deny_decision(
  sprintf(
    "Model %s is capped at classification %s.",
    [
      input.resource.requestedModel,
      requested_model_policy.max_classification
    ]
  ),
  "policy_approved_models_by_clearance",
  "Model classification ceiling",
  "MODEL"
)

deny_decision(reason, policy_id, title, category) := {
  "decisionId": sprintf("policy_%s", [input.requestId]),
  "outcome": "DENY",
  "reasons": [
    reason
  ],
  "appliedPolicyIds": [
    policy_id
  ],
  "constraints": {
    "allowedRegions": [],
    "maxClassification": input.user.clearance,
    "allowedModels": input.user.allowedModels,
    "effectiveRegion": input.resource.targetRegion,
    "effectiveClassification": input.user.clearance,
    "requiredControls": [
      "full_policy_audit"
    ],
    "governanceTags": [
      "opa",
      "rego-bundle"
    ]
  },
  "evaluatedAt": input.environment.evaluatedAt,
  "requestContext": input,
  "ruleResults": [
    {
      "policyId": policy_id,
      "title": title,
      "category": category,
      "effect": "DENY",
      "status": "FAILED",
      "reason": reason
    }
  ]
}
