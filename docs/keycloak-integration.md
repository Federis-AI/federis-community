# Keycloak Integration

Federis AI now includes a Keycloak-compatible JWT authentication boundary for the query API. Authentication is disabled by default for local demos and can be enabled through environment configuration.

## Runtime Mode

```bash
FEDERIS_AUTH_MODE=keycloak
FEDERIS_KEYCLOAK_JWKS_URL=http://localhost:8080/realms/federis/protocol/openid-connect/certs
FEDERIS_KEYCLOAK_ISSUER=http://localhost:8080/realms/federis
FEDERIS_KEYCLOAK_AUDIENCE=federis-ai-api
FEDERIS_AUTH_TIMEOUT_MS=750
```

Default mode:

```bash
FEDERIS_AUTH_MODE=disabled
```

When Keycloak mode is enabled, startup validation requires both `FEDERIS_KEYCLOAK_ISSUER` and `FEDERIS_KEYCLOAK_AUDIENCE`. This keeps production authentication pinned to an explicit issuer and API audience rather than accepting loosely scoped tokens.

## Bundled Realm

The repo now includes a sovereign-friendly realm export at:

- [config/keycloak/federis-realm.json](../config/keycloak/federis-realm.json)

The bundled realm includes:

- realm `federis`
- client `federis-ai-api`
- synthetic users aligned to the seeded Federis AI operator directory
- configurable local demo password (set via environment / Keycloak admin console for local demo use only)

The client is configured for browser-based authorization code flow with PKCE so the Federis AI web console can sign operators in without embedding a client secret.

Import it into your own Keycloak (for example `kc.sh import --file federis-realm.json`, or Realm settings, Partial import, in the admin console). Replace the `CHANGE_ME_LOCAL_DEMO_ONLY` passwords before any shared use.

## Protected Surface

When Keycloak mode is enabled, Federis AI requires a bearer token for:

- `POST /api/query`

Read-only demo and health endpoints remain available so readiness checks and dashboards can still operate.

## Token Requirements

The verifier currently accepts:

- `RS256` JWTs
- a `kid` matching the configured JWKS endpoint
- a subject claim
- an expiration claim
- unexpired tokens
- active `nbf` windows
- configured issuer when `FEDERIS_KEYCLOAK_ISSUER` is set
- configured audience when `FEDERIS_KEYCLOAK_AUDIENCE` is set

The verifier keeps a bounded JWKS cache and performs a forced JWKS refresh when a token references an unknown `kid`. This supports normal Keycloak signing-key rotation without accepting untrusted algorithms or weakening issuer/audience checks.

The Federis AI user boundary is enforced by matching:

- token `preferred_username`
- request body `userId`

If `preferred_username` is absent, the verifier falls back to token `sub`.

## Failure Behavior

Authentication failures return:

- `401` when the bearer token is missing, malformed, invalid, expired, inactive, or untrusted
- `403` when the authenticated subject tries to submit a query for another Federis AI user

Metrics:

- `auth_rejections_total`
- `auth_subject_mismatch_total`

## Security Notes

- Use Keycloak realm roles and client roles as upstream authorization signals.
- Keep Federis AI policy evaluation as the final authorization decision even after authentication succeeds.
- Do not use `FEDERIS_AUTH_MODE=disabled` outside controlled demos or isolated local development.
- Pin issuer and audience in production.
- Prefer in-cluster or private-network JWKS access for sovereign deployments.
- The web operator console can now submit bearer tokens directly for authenticated mission-workspace runs.

## Web Console Environment

```bash
VITE_FEDERIS_AUTH_MODE=keycloak
VITE_FEDERIS_KEYCLOAK_ISSUER=http://localhost:8080/realms/federis
VITE_FEDERIS_KEYCLOAK_CLIENT_ID=federis-ai-api
VITE_FEDERIS_KEYCLOAK_SCOPE=openid profile email
```

With these values configured, the Mission Workspace can:

- redirect to Keycloak using PKCE
- exchange the returned code for tokens
- refresh the session when it nears expiry
- bind the signed-in `preferred_username` back to the matching seeded Federis AI operator

## Current Implementation Files

- [auth-verifier.ts](../apps/api/src/infrastructure/auth-verifier.ts)
- [app.ts](../apps/api/src/app.ts)
- [config.ts](../apps/api/src/infrastructure/config.ts)
- [auth-verifier.test.ts](../apps/api/test/auth-verifier.test.ts)
- [auth.e2e.test.ts](../apps/api/test/auth.e2e.test.ts)
