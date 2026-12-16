# Federis AI Chat Workspace

Federis AI Chat is the authenticated employee-facing conversational interface.
It is embedded inside the Federis admin console for production access. The
workspace remains a client of the Federis governance API; it does not embed an
inference runtime, identity provider, retrieval engine, or external system
source code.

## Behavior

- Keycloak/OIDC Authorization Code + PKCE login; production fails closed when
  identity configuration is missing.
- Server-side, tenant-and-user isolated conversation history. PostgreSQL is the
  production adapter and enforces row-level security; the in-memory adapter is
  limited to local demo and automated tests.
- Approved-model filtering, policy evaluation, sovereignty checks, guardrails,
  hallucination assessment, source citations, and audit correlation on every
  response.
- Conversation search, pin, rename, archive/restore, permanent delete, JSON
  export, edit-and-resend, regenerate, feedback, and responsive layouts.
- Governed text, Markdown, CSV, JSON, PDF, DOCX, PPTX, XLSX, image, and audio
  artifacts with server-side signature checks, processor verdicts, SHA-256
  integrity, classification enforcement, and authenticated delivery.
- Recorded voice transcription, response speech synthesis, PUBLIC-only web
  search with linked citations, image analysis, and policy-gated image
  generation.
- Configurable server retention through `FEDERIS_CHAT_RETENTION_DAYS` (90 days
  by default).

These capabilities use a separately deployed multimodal gateway. Federis does
not embed OCR, office parsing, speech, web crawler, or image-generation source
code. Production startup rejects enabled multimodal operation unless metadata
uses PostgreSQL and binary artifacts use an external S3-compatible store.

## Multimodal adapter contract

Set `FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE=http` and configure
`FEDERIS_CHAT_MULTIMODAL_ENDPOINT`. The gateway exposes authenticated JSON POST
operations under `/v1`:

- `/artifacts/process`: file name, media type, classification, and base64 data;
  returns `verdict`, bounded `derivedText`, and `summary`.
- `/search`: public query and result limit; returns titled URL, excerpt, and
  normalized score records.
- `/images/generate`: prompt, aspect ratio, and classification; returns media
  type, base64 data, and summary.
- `/audio/speech`: text, voice, and classification; returns media type, base64
  data, and summary.

The gateway remains replaceable and separately deployable. Air-gapped and
on-prem profiles inherit Federis private-egress and mutual-TLS enforcement.

Artifact storage is configured with `FEDERIS_CHAT_ARTIFACT_STORE_MODE=s3` plus
the `FEDERIS_CHAT_ARTIFACT_S3_*` endpoint, bucket, region, and mounted credential
variables. S3-compatible MinIO is supported as an external integration. The
memory adapter is restricted to local development and tests.

## Local development

Run the API on port 4000, then run:

```sh
VITE_FEDERIS_CHAT_STANDALONE_ENABLED=true pnpm --filter @federis/chat dev
```

`VITE_FEDERIS_API_PROXY_TARGET` can point the development proxy at another API
origin. Local credential login works only when the API runs with the explicit
`local-demo` authentication bypass. Production deployments must configure
Keycloak/OIDC through the admin console.

## Runtime configuration

The container writes `runtime-config.js` at startup from:

- `VITE_FEDERIS_API_BASE_URL`
- `VITE_FEDERIS_AUTH_MODE=keycloak`
- `VITE_FEDERIS_KEYCLOAK_ISSUER`
- `VITE_FEDERIS_KEYCLOAK_CLIENT_ID`
- `VITE_FEDERIS_KEYCLOAK_SCOPE`
- `VITE_FEDERIS_KEYCLOAK_REDIRECT_URI`
- `VITE_FEDERIS_KEYCLOAK_LOGOUT_REDIRECT_URI`
- `VITE_FEDERIS_CHAT_STANDALONE_ENABLED=true` when the chat bundle is served as
  its own authenticated employee workspace

The reusable workspace component is bundled into `apps/admin`, and production
manifests also expose the same governed experience as a separate employee
workspace when `VITE_FEDERIS_CHAT_STANDALONE_ENABLED=true`.

Build the local development image from the repository root:

```sh
docker build -f apps/chat/Dockerfile -t federis/chat:local .
```

The API remains the enforcement point for identity, user provisioning, model
allow-lists, policy, guardrails, sovereignty, retention, and audit events.

## Deployment

`federis-chat` is a separately addressable web workload. It remains an
authenticated UI only; all model access, policy decisions, retrieval, quotas,
artifact handling, retention, and audit events are enforced by the API. Allow
the chat origin in the API's CORS settings (`FEDERIS_ALLOWED_ORIGINS`) and in
Keycloak's redirect and web-origin settings.
