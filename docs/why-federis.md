# Why Open, Standards-Based Sovereign AI Beats Proprietary AI Appliances

Regulated enterprises, ministries, and research institutes face a clear architectural choice when deploying sovereign AI: adopt a **closed-source "AI OS" appliance** or deploy an **open, standards-based control plane** like **Federis AI** (`Apache-2.0`).

---

## 1. Verifiable vs. Claimed Sovereignty
- **Inspectable security:** Every line of Federis's PostgreSQL Row-Level Security (`app.current_tenant_id`), fail-closed OPA policy integration, reversible PII token vault, and SHA-256/HMAC hash-chained audit ledger is public under Apache-2.0.
- **Supply-chain transparency:** Multi-arch GHCR images are built with SBOMs, SLSA provenance, Cosign signatures, Trivy, Gitleaks, and OpenSSF Scorecard.
- **Zero telemetry:** Runs 100% air-gapped on-premise, in private clouds, or on university Slurm clusters with no phone-home calls.

## 2. Zero-Rewrite Developer Ergonomics
- Federis exposes a native **OpenAI-compatible `/v1/*` ingress** (`/v1/models`, `/v1/chat/completions`, `/v1/embeddings`).
- Existing Python, TypeScript, LangChain, LangGraph, Vercel AI SDK, LlamaIndex, CrewAI, MCP, and IDE coding-assistant (Cursor, Continue.dev, Cline, Claude Code) workflows work with a single `base_url` change.

## 3. Control-Plane Latency Economics
- LLM inference typically takes **300 ms – 5,000+ ms** (TTFT + generation).
- Federis's Fastify control plane adds only single-digit milliseconds of overhead for auth, guardrails, policy, and audit—verify it yourself on your own hardware using [`benchmarks/run-all.mjs`](../benchmarks/run-all.mjs) and [`benchmarks/k6-load-test.js`](../benchmarks/k6-load-test.js).

## 4. Multi-Site, Air-Gapped & HPC Readiness
- Deploy via **Docker Compose** (with 1-command Ollama or vLLM overlays), **Kubernetes Helm** (HPA, PDB, NetworkPolicy, pre-install migration hook), **Terraform/OpenTofu** (EKS, GKE, AKS), or **Slurm + Apptainer** ([`docs/hpc-slurm-vllm.md`](hpc-slurm-vllm.md)).

## 5. Extensibility Without Vendor Lock-In
- Swap inference runtimes (`vLLM`, `Triton`, `Ollama`, `Ray Serve`, `Bedrock`), vector stores (`OpenSearch`, `Qdrant`, `Milvus`, `Solr`), identity providers (`Keycloak OIDC`), and custom Python guardrail models ([`examples/python-guardrail-adapter/`](../examples/python-guardrail-adapter/README.md)) without touching proprietary binaries.
