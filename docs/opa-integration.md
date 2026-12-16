# OPA Integration

Federis AI now supports an Open Policy Agent-compatible policy runtime behind the existing policy-engine port. The local deterministic policy engine remains the default for demos and offline development. Production deployments can switch policy evaluation to OPA with environment configuration.

## Runtime Mode

```bash
FEDERIS_POLICY_ENGINE_MODE=opa
FEDERIS_OPA_URL=http://localhost:8181
FEDERIS_OPA_POLICY_PATH=/v1/data/federis/control_plane/decision
FEDERIS_OPA_TIMEOUT_MS=750
```

Default mode:

```bash
FEDERIS_POLICY_ENGINE_MODE=local
```

## OPA Request Contract

Federis AI sends the full `RequestContext` as OPA input:

```json
{
  "input": {
    "requestId": "req_example",
    "userId": "admin-fc28dc13",
    "question": "Summarize UPI fraud controls without exposing customer account numbers.",
    "targetRegion": "IN",
    "requestedClassification": "CONFIDENTIAL",
    "requestedModel": "federis-secure-mini",
    "user": {},
    "subject": {},
    "resource": {},
    "environment": {}
  }
}
```

The stable contract is defined in [packages/contracts/src/index.ts](../packages/contracts/src/index.ts).

## OPA Response Contract

OPA may return either:

```json
{
  "result": {
    "decisionId": "policy_req_example",
    "outcome": "ALLOW",
    "reasons": [
      "Request satisfied role-based and attribute-based control plane policies."
    ],
    "appliedPolicyIds": ["policy_india_only_access"],
    "constraints": {
      "allowedRegions": ["IN"],
      "maxClassification": "SECRET",
      "allowedModels": ["federis-secure-mini"],
      "effectiveRegion": "IN",
      "effectiveClassification": "SECRET",
      "requiredControls": ["full_policy_audit"],
      "governanceTags": ["opa"]
    },
    "evaluatedAt": "2026-04-23T00:00:00.000Z",
    "requestContext": {},
    "ruleResults": [
      {
        "policyId": "policy_india_only_access",
        "title": "Assigned region boundary",
        "category": "ABAC",
        "effect": "ALLOW",
        "status": "PASSED",
        "reason": "Requested region IN is within the subject's assigned sovereign boundary."
      }
    ]
  }
}
```

or the `PolicyDecision` object directly.

## Fail-Closed Behavior

When OPA mode is enabled, Federis AI denies by default if:

- OPA is unavailable
- OPA times out
- OPA returns a non-2xx response
- OPA returns a decision that fails the shared `PolicyDecision` schema

The fail-closed decision includes:

- `outcome: DENY`
- `policy_external_policy_runtime_required`
- `external_policy_runtime_unavailable`
- `fail_closed`

This keeps production policy behavior secure by default and prevents silent policy bypass.

## Migration Notes

1. Start by mirroring the rule-based policy behavior in Rego.
2. Run Federis AI with `FEDERIS_POLICY_ENGINE_MODE=opa` in a non-production environment.
3. Validate local and OPA outcomes against your policy test fixtures.
4. Move policy ownership and approvals into the OPA bundle once parity is verified.
5. Keep the Federis AI `PolicyDecision` output contract stable so the sovereignty, retrieval, audit, and UI layers do not need to know whether policy decisions came from local TypeScript or OPA.

## Bundled Policy Bundle

The repo includes a starter Rego bundle that mirrors the control-plane policies:

- [config/opa/policies/federis-control-plane.rego](../config/opa/policies/federis-control-plane.rego)
- [config/opa/policies/federis/rbi-compliance.rego](../config/opa/policies/federis/rbi-compliance.rego)

Run OPA as its own service with this directory loaded, for example:

```bash
docker run -d --name federis-opa -p 127.0.0.1:8181:8181 \
  -v "$PWD/config/opa/policies:/policies:ro" \
  openpolicyagent/opa:1.22.3 run --server --addr 0.0.0.0:8181 /policies
```

Then set `FEDERIS_POLICY_ENGINE_MODE=opa` and `FEDERIS_OPA_URL=http://localhost:8181`.

The bundled bundle covers:

- approved model registry checks
- role-based model gates
- cross-region deny logic
- governance override constraints
- clearance and model-classification ceilings

## Current Implementation Files

- [policy-engine.ts](../apps/api/src/infrastructure/policy-engine.ts)
- [platform.ts](../apps/api/src/infrastructure/platform.ts)
- [config.ts](../apps/api/src/infrastructure/config.ts)
- [policy-engine.test.ts](../apps/api/test/policy-engine.test.ts)
