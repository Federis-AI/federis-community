# Federis: A Fail-Closed, Cryptographically Auditable Control Plane for Sovereign LLM Inference

**Authors:** AI Arsenal Private Limited (`https://federis.in`)  
**Artifact Repository:** `https://github.com/Federis-AI/federis-community` (Apache-2.0)

## Abstract

Enterprise and research deployments of Large Language Models (LLMs) face a structural tension: teams need drop-in OpenAI-compatible developer ergonomics, while regulated organizations and research labs require strict data sovereignty, fail-closed policy enforcement, pre-prompt PII protection, and tamper-evident auditability. We present **Federis**, an open-source, self-hosted AI control plane that interposes a deterministic nine-step governance pipeline between clients and heterogeneous inference runtimes (`vLLM`, `Triton`, `Ollama`, `Ray Serve`, `Bedrock`).

## 1. Problem Statement

Existing LLM proxies optimize for routing and cost tracking, but typically fail open on policy outages, log raw prompts in plain database tables, or lack tenant-isolated retrieval and reversible PII masking.

## 2. Nine-Step Governed Pipeline

Every `/v1/chat/completions` and `/v1/embeddings` request traverses:
1. **Identity & Tenant Isolation** (Keycloak OIDC / scoped API keys + PostgreSQL Row-Level Security).
2. **Model Admission & Routing** (approved-model catalog + circuit-breaker failover).
3. **Input Guardrails** (prompt-injection blocking + reversible PII token vault).
4. **Model Governance** (lifecycle & human-approval gates).
5. **Fail-Closed Policy** (built-in engine or Open Policy Agent).
6. **Data Sovereignty** (region/classification lanes & private-network validation).
7. **Budget & Scoped Retrieval** (per-department token quotas + clearance-scoped RAG).
8. **Inference Execution** (internal inference gateway with priority queueing).
9. **Output Verification & Cryptographic Audit** (hallucination scoring + append-only SHA-256/HMAC hash-chained ledger).

## 3. Reproducible Evaluation

All latency, throughput, and safety catch-rate benchmarks are included in [`benchmarks/`](../../benchmarks/README.md) (`latency-overhead.mjs`, `safety-eval.mjs`, `k6-load-test.js`) alongside the validation runner in `tools/validation-runner/`.
