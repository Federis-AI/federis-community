# Federis AI Helm Chart

Production Kubernetes deployment chart for the Federis AI control plane (`api` + `inference-gateway`) with non-root security contexts, `/health/live` & `/health/ready` probes, HPA, PodDisruptionBudget, and NetworkPolicy isolation.

## Quick Install

```bash
helm upgrade --install federis ./deploy/helm/federis \
  --namespace federis \
  --create-namespace \
  --set api.existingSecret=federis-api-secrets
```

## Required Secret Keys (`federis-api-secrets`)

- `FEDERIS_POSTGRES_URL`
- `FEDERIS_KEYCLOAK_ISSUER` / `FEDERIS_KEYCLOAK_AUDIENCE` (when `FEDERIS_AUTH_MODE=keycloak`)
- `FEDERIS_AUDIT_SIGNING_KEY`
