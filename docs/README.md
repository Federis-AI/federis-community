# Federis AI Documentation

Read in this order if you are new.

## 1. Get it running

- [Installation and setup](installation-guide.md): Docker Compose, running from source, sovereign overlays, troubleshooting.

## 2. Use it

- [User guide](user-guide.md): the chat workspace and the admin console, and what each outcome means.
- [API reference](api-reference.md): control-plane routes and the OpenAI-compatible `/v1/*` API.
- [SDK examples](../examples/README.md): OpenAI Python, OpenAI TypeScript and LangChain against the governed API.

## 3. Understand it

- [Why Federis](why-federis.md): open, standards-based sovereign AI vs. proprietary AI appliances.
- [Architecture](architecture.md): request pipeline, boundaries, production reference stack.
- [Architecture diagrams](architecture-diagram.md): platform, request flow and deployment topology.
- [Security](security.md): threat model, controls, production hardening.
- [System paper](papers/federis-system-paper.md): formal architecture, threat model, and evaluation protocol.

## 4. Build on it

- [Developer guide](developer-guide.md): repository layout, where to change what, testing.
- [Writing an adapter](writing-an-adapter.md): add an inference, retrieval, guardrail or policy provider.
- [Contributing](../CONTRIBUTING.md): DCO and pull request checks.

## 5. Operate it

- [Operations guide](devops-guide.md): configuration, secrets, database and upgrades, monitoring, day-2 checks.
- [Kubernetes Helm chart](../deploy/helm/federis/README.md): production Helm chart with HPA, PDB, and NetworkPolicy.
- [Runbook](runbook.md): health checks, audit key rotation, corpus quality gate, incident response.
- [HPC & Slurm deployment](hpc-slurm-vllm.md): running Federis in front of Slurm-managed vLLM GPU nodes for research labs.

## 6. Integrations

- [Keycloak](keycloak-integration.md): sign-in and JWT verification.
- [OPA](opa-integration.md): the fail-closed policy adapter.
- [OTLP observability](otlp-observability.md): trace export.

## Reference data

- [`compliance/rbi-mrmf-requirement-matrix-2026-10-16.json`](compliance/rbi-mrmf-requirement-matrix-2026-10-16.json): requirement matrix used by the model risk management checks.
- [Regulatory compliance mapping](compliance-mapping.md): mapping to EU AI Act, NIST AI RMF 1.0, ISO/IEC 42001, and RBI MRMF.

Enterprise Edition modules (Agent Studio, AI Studio, Cloud Fabric, Triton serving and others) are not part of this repository; see [Enterprise Edition (not included)](../README.md#enterprise-edition-not-included).
