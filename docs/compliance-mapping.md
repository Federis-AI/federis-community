# Regulatory & Standards Compliance Mapping

This document maps **Federis AI** control-plane capabilities to major global AI governance frameworks and standards.

| Framework / Standard | Requirement Area | Federis Control & Implementation | Reference |
| --- | --- | --- | --- |
| **EU AI Act** | Art. 12 Record-keeping & Logging | Append-only SHA-256 / HMAC hash-chained audit ledger with signed anchors and inference receipts | [Architecture](architecture.md) |
| **EU AI Act** | Art. 14 Human Oversight | Model approval gates, human-in-the-loop review, and exception approvals in Admin Console | [User Guide](user-guide.md) |
| **EU AI Act** | Art. 15 Accuracy, Robustness & Cybersecurity | Prompt-injection guardrails, claim-level hallucination scoring, fail-closed OPA policy | [OPA Integration](opa-integration.md) |
| **NIST AI RMF 1.0** | GOVERN / MAP / MEASURE / MANAGE | Approved-model catalog, risk tiering, policy simulator, and OTLP/Prometheus telemetry | [OTLP Observability](otlp-observability.md) |
| **ISO/IEC 42001** | AI Management System (AIMS) Controls | Tenant isolation (Postgres RLS), RBAC/ABAC via Keycloak OIDC, data sovereignty lanes | [Security](security.md) |
| **RBI MRMF** | Model Risk Management Framework | Machine-readable requirement matrix, model lifecycle gates, and signed evidence packs | [`rbi-mrmf-requirement-matrix`](compliance/rbi-mrmf-requirement-matrix-2026-10-16.json) |
