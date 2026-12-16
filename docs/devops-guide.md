# Federis AI Operations Guide

How to run and look after a self-hosted Federis AI Community Edition: configuration, secrets, the database, upgrades, monitoring and day-2 checks.

This repository runs on one machine, with Docker Compose or from source; see the [installation guide](installation-guide.md). Kubernetes manifests, air-gap installers, GPU sites and cloud deployers belong to the commercially licensed Enterprise Edition and are not included ([Enterprise Edition (not included)](../README.md#enterprise-edition-not-included)).

## 1. Configuration

All settings are environment variables, documented in [`.env.example`](../.env.example). Treat your `.env` as controlled input: keep it out of version control and change it deliberately.

| Choice | Setting |
|---|---|
| Deployment profile | `FEDERIS_DEPLOYMENT_PROFILE`: `local-demo`, `on-prem`, `private-cloud` or `air-gapped` |
| Sign-in | `FEDERIS_AUTH_MODE`: `disabled` or `keycloak` ([Keycloak guide](keycloak-integration.md)) |
| Policy engine | `FEDERIS_POLICY_ENGINE_MODE`: `local` or `opa` ([OPA guide](opa-integration.md)) |
| Audit vault | `FEDERIS_AUDIT_VAULT_MODE`: `memory` or `filesystem` (sovereign profiles require `filesystem`) |
| Traces | `FEDERIS_LLM_OBSERVABILITY_MODE` ([OTLP guide](otlp-observability.md)); `air-gapped` requires `disabled` |

The `on-prem`, `private-cloud` and `air-gapped` profiles validate their requirements at startup and refuse to start when one is missing. The error names the missing piece.

The Keycloak realm and the OPA policies the integrations expect are in [`config/keycloak/`](../config/keycloak) and [`config/opa/policies/`](../config/opa/policies).

## 2. Secrets

`FEDERIS_SECRET_PROVIDER_MODE` selects how secrets reach the API:

- `direct`: values come from environment variables. Fine for local use.
- `mounted`: values are read from files (for example a Docker secret or a mounted volume), so they never appear in the process environment.

Secrets to manage:

- the audit signing key (sovereign profiles);
- the mTLS bundle, when outbound mTLS is on;
- Keycloak client settings, when sign-in is on;
- provider API keys, and an optional Hugging Face token for local models.

Never commit a filled-in `.env`, and never reuse the demo passwords from `.env.example` or `config/keycloak/federis-realm.json`.

## 3. Database and upgrades

PostgreSQL is the system of record. Migrations live in [`apps/api/migrations`](../apps/api/migrations) and are tracked in the `federis_schema_migrations` table.

- **Compose:** the `migrate` service applies new migrations before the API starts.
- **From source:** run `pnpm db:migrate` before the first start and after every upgrade.

Both use the same ledger, so a migration is applied once and never re-run.

To upgrade:

1. Back up the database (`pg_dump`) and, when it is on disk, the audit vault directory (`FEDERIS_AUDIT_VAULT_DIR`).
2. Pull the new version and run `pnpm install`.
3. Apply migrations (`pnpm db:migrate`, or restart Compose).
4. Restart the API and check `/health/ready` and `/api/control-center`.

## 4. Monitoring

| Surface | Where |
|---|---|
| Liveness and readiness | API `GET /health/live` and `GET /health/ready`; inference gateway `GET /health/live` |
| Metrics (Prometheus format) | API `GET /api/metrics`; inference gateway `GET /metrics` |
| Platform posture | API `GET /api/control-center`, and System Status in the Admin Console |
| Traces | OTLP export to your own collector ([OTLP guide](otlp-observability.md)) |

Watch for rising request latency, inference queue depth, worker timeouts, sustained use of a fallback provider, and unusual numbers of denials or refusals in the audit ledger.

## 5. Day-2 checklist

### Daily

- API `/health/ready` and inference gateway `/health/live` are healthy.
- Recent audit activity shows no unusual denial, refusal or degradation pattern.

### Weekly

- The approved model catalog still matches the models you intend to serve.
- With a filesystem audit vault, anchors keep advancing and `GET /api/audit` reports `verification.verified: true`.
- Keycloak and OPA configuration has not drifted from what you reviewed.

### Monthly

- Rotate sensitive secrets according to your policy.
- Restore a database backup somewhere else to prove it works.
- Review the deployment profile shown in the Control Center.

### After any major change

Inspect `/api/control-center`, then send at least one request of each kind and check its audit record: an allowed query, a policy denial, a refusal, and a query constrained by governance.

## 6. Failure triage

1. Read the API startup log: configuration and profile errors name their cause.
2. `relation "…" does not exist` at startup means the schema is missing: run `pnpm db:migrate`.
3. Check that PostgreSQL is reachable with the credentials in `FEDERIS_POSTGRES_URL`.
4. With sign-in on, check that the API can reach Keycloak's JWKS URL.
5. With OPA on, check `FEDERIS_OPA_URL`. The policy engine fails closed, so an unreachable OPA denies every request.
6. Check the inference gateway `/metrics` for queue backlog or admission denials.

See also the [runbook](runbook.md) and the [security notes](security.md).
