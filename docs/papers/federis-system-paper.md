# Federis: A Fail-Closed, Cryptographically Auditable Control Plane for Sovereign LLM Inference

**Authors:** AI Arsenal Private Limited (`https://federis.in`)  
**Artifact Repository:** `https://github.com/Federis-AI/federis-community` (Apache-2.0)  
**LaTeX Source:** [`federis-system-paper.tex`](federis-system-paper.tex)

## Abstract

Enterprise and research deployments of Large Language Models (LLMs) face a structural tension: teams need drop-in OpenAI-compatible developer ergonomics, while regulated organizations and research labs require strict data sovereignty, fail-closed policy enforcement, pre-prompt PII protection, and tamper-evident auditability. We present **Federis**, an open-source, self-hosted AI control plane that interposes a deterministic nine-step governance pipeline between clients and heterogeneous inference runtimes (`vLLM`, `Triton`, `Ollama`, `Ray Serve`, `Bedrock`).

## 1. Threat Model

Federis is designed to defend against six primary threat classes in regulated and multi-tenant environments:
1. **Cross-Tenant Data Leakage (IDOR / Pool Contamination):** Mitigated via PostgreSQL Row-Level Security (`app.current_tenant_id`) inside transaction-scoped `withTenantTransaction` blocks and connection destruction on open-transaction release.
2. **Fail-Open Policy Bypass:** Mitigated via fail-closed Open Policy Agent (OPA) evaluation—any unreachable policy engine or evaluation error denies the request.
3. **PII & Secret Exfiltration to Upstream Models:** Mitigated via pre-prompt PII detection and reversible token masking before inference, plus output secret scanning.
4. **Prompt Injection & Jailbreaks:** Mitigated via configurable input guardrail scoring (`BLOCK_THRESHOLD`) and pluggable Python/FastAPI detectors.
5. **Audit Log Tampering / Repudiation:** Mitigated via an append-only SHA-256 / HMAC hash-chained audit ledger with signed anchors and inference receipts.
6. **Unauthorized Egress / SSRF:** Mitigated via private-network endpoint validation, region/classification sovereignty lanes, and zero external telemetry.

## 2. Nine-Step Governed Pipeline

Every `/v1/chat/completions` and `/v1/embeddings` request traverses:
1. **Identity & Tenant Isolation** (Keycloak OIDC / scoped API keys + PostgreSQL RLS).
2. **Model Admission & Routing** (approved-model catalog + circuit-breaker failover).
3. **Input Guardrails** (prompt-injection blocking + reversible PII token vault).
4. **Model Governance** (lifecycle & human-approval gates).
5. **Fail-Closed Policy** (built-in engine or Open Policy Agent).
6. **Data Sovereignty** (region/classification lanes & private-network validation).
7. **Budget & Scoped Retrieval** (per-department token quotas + clearance-scoped RAG).
8. **Inference Execution** (internal inference gateway with priority queueing).
9. **Output Verification & Cryptographic Audit** (hallucination scoring + append-only ledger).

## 3. Cryptographic Audit Ledger Specification

Each audit event $E_i$ is chained to its predecessor $H_{i-1}$:

$$H_i = \text{SHA256}(H_{i-1} \parallel \text{canonical}(E_i))$$

Periodic signed anchors ($A_k = \text{HMAC}_{K_{\text{audit}}}(H_k)$) allow independent offline verification via [`scripts/demo/verify-audit-chain.mjs`](../../scripts/demo/verify-audit-chain.mjs) without trusting mutable application logs.

## 4. Reproducible Evaluation Protocol

All latency, throughput, and safety catch-rate benchmarks are included in [`benchmarks/`](../../benchmarks/README.md) (`run-all.mjs`, `latency-overhead.mjs`, `safety-eval.mjs`, `k6-load-test.js`) alongside the validation runner in `tools/validation-runner/` and [`datasets/banking-validation/`](../../datasets/banking-validation/).

## 5. Related Work

Unlike routing-only LLM proxies (LiteLLM, Portkey) or UI-centric app builders (Open WebUI, Dify), Federis enforces fail-closed OPA policy, reversible PII masking, and cryptographic audit chaining as mandatory pipeline stages. Unlike proprietary "Sovereign AI OS" appliances, Federis is 100% Apache-2.0 open source, auditable, and drop-in compatible with the OpenAI `/v1/*` API.
