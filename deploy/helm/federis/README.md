# Federis AI Helm Chart

Production Kubernetes deployment chart for the full Federis AI stack (`api`, `admin`, `chat`, `inference-gateway`, `multimodal-gateway`) with non-root security contexts, `ServiceAccount` (`automountServiceAccountToken: false`), `ConfigMap`, pre-install/pre-upgrade DB migration `Job`, `Ingress`, HPA, PodDisruptionBudget, and NetworkPolicy isolation.

## Validate & Install

```bash
helm lint deploy/helm/federis
helm template federis deploy/helm/federis > /dev/null

helm upgrade --install federis ./deploy/helm/federis \
  --namespace federis \
  --create-namespace \
  --set api.existingSecret=federis-api-secrets
```

## Required Secret Keys (`federis-api-secrets`)

- `FEDERIS_POSTGRES_URL`
- `FEDERIS_KEYCLOAK_ISSUER` / `FEDERIS_KEYCLOAK_AUDIENCE` (when `FEDERIS_AUTH_MODE=keycloak`)
- `FEDERIS_AUDIT_SIGNING_KEY`
