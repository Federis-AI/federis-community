# Federis AI Helm Chart

Production Kubernetes deployment chart for the full Federis AI stack (`api`, `admin`, `chat`, `inference-gateway`, `multimodal-gateway`) with non-root security contexts, `ServiceAccount` (`automountServiceAccountToken: false`), `ConfigMap`, optional audit-vault `PersistentVolumeClaim`, pre-install/pre-upgrade DB migration `Job`, `Ingress`, HPA, PodDisruptionBudget, and NetworkPolicy isolation.

## Validate & Install

```bash
helm lint deploy/helm/federis
helm template federis deploy/helm/federis > /dev/null

helm upgrade --install federis ./deploy/helm/federis \
  --namespace federis \
  --create-namespace \
  --set api.existingSecret=federis-api-secrets \
  --set api.persistence.enabled=true \
  --set admin.env.VITE_FEDERIS_API_BASE_URL=https://api.federis.example.com \
  --set chat.env.VITE_FEDERIS_API_BASE_URL=https://api.federis.example.com
```

> If you are not deploying Apache Tika for document/OCR extraction, pass `--set multimodalGateway.enabled=false`.

## Required Secret Keys (`federis-api-secrets`)

Valid `FEDERIS_DEPLOYMENT_PROFILE` values are `private-cloud` (chart default), `on-prem`, `air-gapped`, and `local-demo`. For sovereign profiles (`private-cloud`, `on-prem`, `air-gapped`), supply the following keys via `federis-api-secrets` (or mounted `*_FILE` secrets as required by your security policy):

- `FEDERIS_POSTGRES_URL` (and optionally `FEDERIS_POSTGRES_ADMIN_URL` for the DDL migration job)
- `FEDERIS_KEYCLOAK_JWKS_URL`, `FEDERIS_KEYCLOAK_ISSUER`, and `FEDERIS_KEYCLOAK_AUDIENCE` (required when `FEDERIS_AUTH_MODE=keycloak`)
- `FEDERIS_AUDIT_ANCHOR_SIGNING_KEY` (or `FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE` — non-demo secret required when `FEDERIS_AUDIT_ANCHOR_SIGNING_MODE=hmac-sha256`)
- `FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN` (or `FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_FILE` when `FEDERIS_INFERENCE_FABRIC_MODE=gateway`)
- `FEDERIS_MODEL_ALLOWED_REGIONS` (required for `on-prem` and `air-gapped` profiles, e.g. `IN`)
