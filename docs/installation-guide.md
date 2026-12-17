# Installation and Setup

This is the one setup guide for Federis AI. The README quick start, the developer guide and the runbook link here.

It covers:

1. [Requirements](#1-requirements)
2. [Run with Docker Compose](#2-run-with-docker-compose) (fastest)
3. [Run from source](#3-run-from-source) (for development)
4. [Sign-in, policy and deployment profiles](#4-sign-in-policy-and-deployment-profiles)
5. [Local models](#5-local-models)
6. [Verify the installation](#6-verify-the-installation)
7. [Troubleshooting](#7-troubleshooting)
8. [Stop and clean up](#8-stop-and-clean-up)

This repository is the Apache-2.0 Community Edition, and it runs on one machine. Kubernetes manifests, air-gap installers and cloud deployers belong to the commercially licensed Enterprise Edition and are not included; see [Enterprise Edition (not included)](../README.md#enterprise-edition-not-included).

> [!WARNING]
> The default `local-demo` profile has authentication disabled and the API listens on `0.0.0.0`. Use it only on a trusted machine.

## 1. Requirements

| | Minimum |
|---|---|
| OS | macOS 13+, Ubuntu 22.04+, or another recent Unix-like system |
| Memory and disk | 8 GB RAM, 15 GB free disk |
| Docker | Docker Engine 24+ with Compose v2 |
| Node.js | 22, or 24 and later (only to run from source) |
| pnpm | 10.13.1 (only to run from source) |

Install pnpm through Corepack:

```bash
corepack enable
corepack prepare pnpm@10.13.1 --activate
```

## 2. Run with Docker Compose

```bash
git clone https://github.com/Federis-AI/federis-community.git
cd federis-community
docker compose up --build
```

To skip the local build and use the published Community images:

```bash
docker compose -f docker-compose.yml -f docker-compose.ghcr.yml up
```

The stack runs in the `local-demo` profile, with PostgreSQL and the `banking` demo dataset. A one-shot `migrate` service applies the migrations before the API starts.

| Service | Address |
|---|---|
| Admin console | <http://localhost:5174> |
| Chat workspace | <http://localhost:5175> |
| API | <http://localhost:4000> |

Send a first governed request:

```bash
curl -i http://localhost:4000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "federis-secure-mini",
    "user": "admin-fc28dc13",
    "messages": [
      { "role": "user", "content": "Summarize UPI fraud controls without exposing customer account numbers." }
    ]
  }'
```

The answer is grounded in the demo documents. The `x-federis-request-id` and `x-federis-trace-id` headers identify the request in the audit ledger. List its events as the same demo user:

```bash
curl -H "x-federis-user-id: admin-fc28dc13" \
  "http://localhost:4000/api/audit?requestId=<x-federis-request-id>"
```

## 3. Run from source

```bash
git clone https://github.com/Federis-AI/federis-community.git
cd federis-community
pnpm install
cp .env.example .env
```

`.env.example` selects the `local-demo` profile and stores control-plane state in PostgreSQL at `localhost:5432`. Start a local PostgreSQL that matches it, or point `FEDERIS_POSTGRES_URL` at your own:

```bash
docker run -d --name federis-postgres -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=federis -e POSTGRES_PASSWORD=federis -e POSTGRES_DB=federis \
  postgres:16-alpine
```

Create the schema, then run the API and both consoles:

```bash
pnpm db:migrate
pnpm dev
```

`pnpm db:migrate` is needed before the first start, because the API reads some tables while it registers its routes. It records each migration in `federis_schema_migrations`, the same ledger the API and the Compose `migrate` service use, so running it again applies only new migrations and never resets data. If `FEDERIS_POSTGRES_ADMIN_URL` is set it migrates with that credential.

| Service | Address |
|---|---|
| Admin console | <http://localhost:5174> |
| Chat workspace | <http://localhost:5175> |
| API | <http://localhost:4000> |

Run one part on its own with `pnpm dev:api`, `pnpm dev:admin`, `pnpm dev:chat`, `pnpm dev:gateway` or `pnpm dev:multimodal`.

Before opening a pull request, run the quality gate:

```bash
pnpm check            # lint, typecheck, tests, build
pnpm license:check    # no GPL, LGPL, AGPL or SSPL production dependency
```

## 4. Sign-in, policy and deployment profiles

The quick start has sign-in disabled. To require it, run your own Keycloak and OPA (each is a separate service) and set, in `.env`:

| Setting | Value |
|---|---|
| `FEDERIS_AUTH_MODE` | `keycloak`, with the issuer and JWKS settings from `.env.example` ([Keycloak guide](keycloak-integration.md)) |
| `FEDERIS_POLICY_ENGINE_MODE` | `opa`, with `FEDERIS_OPA_URL` ([OPA guide](opa-integration.md)) |
| `FEDERIS_DEPLOYMENT_PROFILE` | one of the profiles below |

| Profile | Auth | Policy engine | Audit vault | Outbound telemetry |
|---|---|---|---|---|
| `local-demo` | Disabled | Local rules | Memory | Disabled |
| `on-prem` | Keycloak JWT or API key | OPA, fail closed | Filesystem, signed and mirrored | Disabled |
| `private-cloud` | Keycloak JWT or API key | OPA, fail closed | Filesystem with Vault or HSM signing | Private OTLP collector |
| `air-gapped` | Keycloak JWT or API key | OPA, fail closed | Filesystem with Vault or HSM signing | Refused at startup |

The `on-prem`, `private-cloud` and `air-gapped` profiles check their requirements at startup (sign-in, a fail-closed policy engine, a signed audit vault, workload identity) and refuse to start when one is missing. The startup error names it.

## 5. Local models

The demo answers with a built-in model. To serve a real one on this machine with vLLM (Docker with an NVIDIA GPU, or vLLM-Metal on Apple Silicon):

```bash
VLLM_MODELS=Qwen/Qwen2.5-0.5B-Instruct pnpm vllm:install   # installs vLLM and downloads the model
VLLM_MODEL=Qwen/Qwen2.5-0.5B-Instruct pnpm vllm:run        # serves http://localhost:8000/v1
pnpm vllm:stop
```

Register `http://localhost:8000/v1` as a vLLM engine in the Admin Console. Ollama and any other OpenAI-compatible endpoint can be registered the same way.

## 6. Verify the installation

```bash
curl -sS http://localhost:4000/health/live
curl -sS http://localhost:4000/health/ready
curl -sS http://localhost:4000/api/control-center
```

A healthy install has:

- no startup validation errors in the API log;
- `/health/ready` returning `200`;
- `/api/control-center` reporting the profile you chose; in `local-demo` that is `integrations.authMode` `disabled`, `integrations.policyEngineMode` `local` and `auditVault.mode` `memory`;
- both consoles loading.

## 7. Troubleshooting

**A port is already in use** (`EADDRINUSE`, or Vite cannot bind). Find the process with `lsof -i :4000` (or `:5174`, `:5175`, `:5432`) and stop it, or stop the old Compose project.

**`pnpm` not found.** Run the two Corepack commands in [section 1](#1-requirements).

**Containers fail to start.** Read `docker compose ps` and `docker compose logs`, and free ports `4000`, `5174` and `5175`.

**`pnpm dev` cannot reach the database.** Check that PostgreSQL listens on `localhost:5432` with the credentials in `FEDERIS_POSTGRES_URL`.

**The API stops at startup with `relation "…" does not exist`.** The schema is missing: run `pnpm db:migrate`, then start the API again.

**Keycloak sign-in fails.** Check that Keycloak is running and that the API can reach its JWKS URL.

**A sovereign profile refuses to start.** The startup error names the cause. Common ones: a missing workload identity document, audit signing key, Vault token file or mTLS bundle, or a public endpoint where a private one is required.

## 8. Stop and clean up

```bash
docker compose down        # add -v to delete the volumes as well
docker rm -f federis-postgres   # the source-run database, if you started it
```

Next: the [user guide](user-guide.md), the [architecture overview](architecture.md) and the [API reference](api-reference.md).
