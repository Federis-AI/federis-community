# Regulatory & Standards Compliance Mapping

This document provides an auditor-ready mapping between **Federis AI** control-plane mechanisms, configuration/API surfaces, and verifiable evidence artifacts across four major AI governance frameworks.

---

## 1. EU AI Act

| Article | Requirement | Federis Mechanism | Configuration / Route | Verifiable Evidence |
| --- | --- | --- | --- | --- |
| **Art. 12** | Record-keeping & automatic event logging | Append-only SHA-256 / HMAC hash-chained audit ledger | `FEDERIS_AUDIT_VAULT_MODE`, `GET /api/audit` | `verification.verified: true`, `chainHeadHash`, signed inference receipts |
| **Art. 14** | Human oversight & approval gates | Model approval lifecycle, exception approvals, human handoff | Admin Console → Models / Exceptions | Signed lifecycle-proof PDF & approval audit events |
| **Art. 15** | Accuracy, robustness & cybersecurity | Pre-prompt PII masking, prompt-injection blocking, fail-closed OPA | `FEDERIS_OPA_URL`, [OPA Integration](opa-integration.md) | Policy evaluation decisions & guardrail block records |

## 2. NIST AI RMF 1.0

| Function | Subcategory | Federis Mechanism | Configuration / Route | Verifiable Evidence |
| --- | --- | --- | --- | --- |
| **GOVERN** | Policies, accountability & roles | Keycloak OIDC RBAC/ABAC, scoped developer API keys | `FEDERIS_AUTH_MODE=keycloak`, [Keycloak Guide](keycloak-integration.md) | JWT claims, API key entitlement records |
| **MAP** | Context & risk tiering | Approved-model catalog, data sovereignty & region lanes | Admin Console → Sovereignty / Catalog | Model catalog revision history & lane rules |
| **MEASURE** | Metrics & trustworthiness | Claim-level hallucination scoring, OTLP traces, Prometheus | `GET /metrics`, [OTLP Observability](otlp-observability.md) | Redacted OTLP spans & Prometheus time series |
| **MANAGE** | Risk response & budgets | Token budgets, rate limiting, circuit-breaker failover | `FEDERIS_RATE_LIMIT_MAX`, Inference Gateway | Rate-limit/budget enforcement audit events |

## 3. ISO/IEC 42001 (AI Management System)

| Control Area | Federis Mechanism | Configuration / Route | Verifiable Evidence |
| --- | --- | --- | --- |
| **Tenant & Data Isolation** | PostgreSQL Row-Level Security (`app.current_tenant_id`) | `withTenantTransaction` | RLS policy definitions in `apps/api/migrations/` |
| **Supply Chain & Provenance** | Cosign-signed container digests, SBOMs, OpenSSF Scorecard | `.github/workflows/release.yml`, `scorecard.yml` | Signed GHCR attestations & SARIF results |
| **Incident & Anomaly Response** | Fail-closed error boundary (`FEDERIS-5000`), incident tracking | [Runbook](runbook.md), [Security](security.md) | Incident records & audit vault entries |

## 4. RBI MRMF (Model Risk Management Framework)

| Requirement | Federis Mechanism | Configuration / Route | Verifiable Evidence |
| --- | --- | --- | --- |
| **Model Inventory & Tiering** | Machine-readable MRMF requirement matrix & model registry | [`rbi-mrmf-requirement-matrix`](compliance/rbi-mrmf-requirement-matrix-2026-10-16.json) | Model tiering & validation reports |
| **Independent Validation & Drift** | Validation runner & periodic review reminders | `tools/validation-runner/` | Signed lifecycle-proof PDF & evidence packs |
