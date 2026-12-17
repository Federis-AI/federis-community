import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  loadApiConfig,
  loadApiConfigAsync,
  parseApiConfig
} from "../src/infrastructure/config.js";

const localPostgresConfig = {
  FEDERIS_POSTGRES_URL: "postgres://federis:secret@localhost:5432/federis"
};

describe("Federis AI production configuration validation", () => {
  const cleanupPaths: string[] = [];
  const writeSecretFile = (name: string, value: string): string => {
    const directory = mkdtempSync(join(tmpdir(), "federis-config-"));
    const path = join(directory, name);
    cleanupPaths.push(directory);
    writeFileSync(path, value, "utf8");
    return path;
  };
  const buildMountedMtlsBundle = () => ({
    FEDERIS_SERVICE_MTLS_CERT_FILE: writeSecretFile(
      "service.crt",
      "mounted-cert\n"
    ),
    FEDERIS_SERVICE_MTLS_KEY_FILE: writeSecretFile(
      "service.key",
      "mounted-key\n"
    ),
    FEDERIS_SERVICE_MTLS_CA_FILE: writeSecretFile("ca.crt", "mounted-ca\n")
  });
  const buildSovereignBase = (
    profile: "on-prem" | "private-cloud" | "air-gapped" = "on-prem"
  ) => {
    const workloadIdentityPath = writeSecretFile(
      "workload-identity.json",
      JSON.stringify({
        spiffeId: "spiffe://federis.local/ns/control-plane/sa/api",
        trustDomain: "federis.local"
      })
    );

    return {
      FEDERIS_DEPLOYMENT_PROFILE: profile,
      FEDERIS_ORGANIZATION_TENANT_ID: "test-governance-tenant",
      FEDERIS_ALLOWED_ORIGINS: "https://console.federis.internal",
      FEDERIS_ENABLE_FAILURE_INJECTION: "false",
      FEDERIS_BOOTSTRAP_DATA_MODE: "external",
      FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: "false",
      FEDERIS_SECRET_PROVIDER_MODE: "mounted",
      FEDERIS_WORKLOAD_IDENTITY_MODE: "spiffe",
      FEDERIS_WORKLOAD_IDENTITY_DOC_PATH: workloadIdentityPath,
      FEDERIS_SERVICE_MTLS_MODE: "strict",
      FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE: "mounted",
      FEDERIS_MESH_AUTHORIZATION_POLICY_MODE: "identity-bound",
      ...buildMountedMtlsBundle(),
      FEDERIS_POSTGRES_URL: "postgres://federis:secret@postgres.local:5432/federis",
      FEDERIS_TOKENIZATION_VAULT_MODE: "http",
      FEDERIS_TOKENIZATION_VAULT_ENDPOINT:
        "http://token-vault.local/v1/sensitive-values",
      FEDERIS_TOKENIZATION_VAULT_API_KEY_FILE: writeSecretFile(
        "token-vault-api-key.txt",
        "token-vault-token\n"
      ),
      FEDERIS_AUDIT_VAULT_MODE: "filesystem",
      FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "hmac-sha256",
      FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: "file",
      FEDERIS_AUDIT_ANCHOR_MIRROR_PATH: "/tmp/federis-mirror.ndjson",
      FEDERIS_POLICY_ENGINE_MODE: "opa",
      FEDERIS_OPA_URL: "http://opa.local:8181",
      FEDERIS_RETRIEVAL_PROVIDER_MODE: "opensearch",
      FEDERIS_OPENSEARCH_URL: "http://opensearch.local:9200",
      FEDERIS_AUTH_MODE: "keycloak",
      FEDERIS_KEYCLOAK_JWKS_URL:
        "http://keycloak.local/realms/federis/protocol/openid-connect/certs",
      FEDERIS_KEYCLOAK_ISSUER: "http://keycloak.local/realms/federis",
      FEDERIS_KEYCLOAK_AUDIENCE: "federis-ai-api",
      FEDERIS_FALLBACK_REQUIRES_APPROVAL: "true"
    };
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const path of cleanupPaths.splice(0)) {
      rmSync(path, { recursive: true, force: true });
    }
  });

  it("loads safe local defaults", () => {
    const config = loadApiConfig({
      FEDERIS_POSTGRES_URL: "postgres://federis:secret@localhost:5432/federis"
    });

    expect(config.FEDERIS_AUTH_MODE).toBe("disabled");
    expect(config.FEDERIS_POLICY_ENGINE_MODE).toBe("local");
    expect(config.FEDERIS_DEFAULT_EMPLOYEE_MODEL_ID).toBeUndefined();
    expect(config.FEDERIS_SOVEREIGNTY_PROVIDER_MODE).toBe("disabled");
    expect(config.FEDERIS_LLM_OBSERVABILITY_MODE).toBe("disabled");
    expect(config.FEDERIS_CONTROL_PLANE_STORE_MODE).toBe("postgres");
  });

  it("loads local login credentials from mounted files", () => {
    const adminPasswordPath = writeSecretFile(
      "demo-admin-password",
      "mounted-admin-password\n"
    );
    const config = loadApiConfig({
      ...localPostgresConfig,
      FEDERIS_DEMO_ADMIN_PASSWORD_FILE: adminPasswordPath
    });

    expect(config.FEDERIS_DEMO_ADMIN_PASSWORD).toBe("mounted-admin-password");
  });

  it("requires an endpoint when OTLP observability export is enabled", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_LLM_OBSERVABILITY_MODE: "otlp"
      })
    ).toThrow(/OTLP observability mode requires/);
  });

  it("requires an endpoint when HTTP embedding provider mode is enabled", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_EMBEDDING_PROVIDER_MODE: "http"
      })
    ).toThrow(/HTTP embedding provider mode requires/);
  });

  it("requires an endpoint when HTTP guardrails provider mode is enabled", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_GUARDRAILS_PROVIDER_MODE: "http"
      })
    ).toThrow(/HTTP guardrails provider mode requires/);
  });

  it("requires an endpoint when HTTP tokenization vault mode is enabled", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_TOKENIZATION_VAULT_MODE: "http"
      })
    ).toThrow(/HTTP tokenization vault mode requires/);
  });

  it("requires an endpoint when HTTP ingestion content provider mode is enabled", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_INGESTION_CONTENT_PROVIDER_MODE: "http"
      })
    ).toThrow(/HTTP ingestion content provider mode requires/);
  });

  it("requires encryption key material for file tokenization vault mode", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_POSTGRES_URL: "postgres://federis:secret@localhost:5432/federis",
        FEDERIS_TOKENIZATION_VAULT_MODE: "file",
        FEDERIS_ALLOW_FILE_TOKENIZATION_VAULT: "true"
      })
    ).toThrow(/File tokenization vault mode requires/);
  });

  it("rejects file-backed tokenization vault state unless explicitly allowed", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_POSTGRES_URL: "postgres://federis:secret@localhost:5432/federis",
        FEDERIS_TOKENIZATION_VAULT_MODE: "file"
      })
    ).toThrow(/File tokenization vault mode is disabled/);
  });

  it("requires an endpoint when HTTP hallucination shield mode is enabled", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_HALLUCINATION_SHIELD_MODE: "http"
      })
    ).toThrow(/HTTP hallucination shield mode requires/);
  });

  it("allows the diagnostic hallucination-shield bypass under the default local-demo profile", () => {
    expect(() =>
      loadApiConfig({
        ...localPostgresConfig,
        FEDERIS_HALLUCINATION_SHIELD_MODE: "disabled"
      })
    ).not.toThrow();
  });

  it("refuses to disable the hallucination shield outside local-demo — it must never be a quiet way to switch off grounding verification for real", () => {
    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_HALLUCINATION_SHIELD_MODE: "disabled"
      })
    ).toThrow(/diagnostic bypass only permitted under FEDERIS_DEPLOYMENT_PROFILE=local-demo/);
  });

  it("requires external embeddings for sovereign hybrid vector retrieval", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_RETRIEVAL_PROVIDER_MODE: "hybrid",
        FEDERIS_OPENSEARCH_URL: "http://opensearch.local:9200",
        FEDERIS_QDRANT_URL: "http://qdrant.local:6333"
      })
    ).toThrow(/vector retrieval requires/);
  });

  it("requires Solr and Milvus endpoints when those retrieval modes are selected", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_RETRIEVAL_PROVIDER_MODE: "solr"
      })
    ).toThrow(/Solr retrieval mode requires/);

    expect(() =>
      loadApiConfig({
        FEDERIS_RETRIEVAL_PROVIDER_MODE: "milvus"
      })
    ).toThrow(/Milvus retrieval mode requires/);
  });

  it("requires external embeddings for sovereign Milvus retrieval", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_RETRIEVAL_PROVIDER_MODE: "milvus",
        FEDERIS_MILVUS_URL: "http://milvus.local:19530"
      })
    ).toThrow(/vector retrieval requires/);
  });

  it("loads mounted embedding API keys for external embedding providers", () => {
    const embeddingKeyPath = writeSecretFile(
      "embedding-key.txt",
      "embedding-token\n"
    );

    const config = loadApiConfig({
      ...localPostgresConfig,
      FEDERIS_EMBEDDING_PROVIDER_MODE: "http",
      FEDERIS_EMBEDDING_ENDPOINT: "http://embedding.local/v1/embeddings",
      FEDERIS_EMBEDDING_API_KEY_FILE: embeddingKeyPath
    });

    expect(config.FEDERIS_EMBEDDING_API_KEY).toBe("embedding-token");
    expect(config.FEDERIS_EMBEDDING_API_KEY_SOURCE).toBe("mounted");
  });

  it("loads mounted guardrail API keys for external guardrail providers", () => {
    const guardrailKeyPath = writeSecretFile(
      "guardrail-key.txt",
      "guardrail-token\n"
    );

    const config = loadApiConfig({
      ...localPostgresConfig,
      FEDERIS_GUARDRAILS_PROVIDER_MODE: "http",
      FEDERIS_GUARDRAILS_ENDPOINT: "http://guardrails.local/v1/check",
      FEDERIS_GUARDRAILS_API_KEY_FILE: guardrailKeyPath
    });

    expect(config.FEDERIS_GUARDRAILS_API_KEY).toBe("guardrail-token");
    expect(config.FEDERIS_GUARDRAILS_API_KEY_SOURCE).toBe("mounted");
  });

  it("loads mounted tokenization vault API keys for external vault providers", () => {
    const tokenVaultKeyPath = writeSecretFile(
      "token-vault-key.txt",
      "token-vault-token\n"
    );

    const config = loadApiConfig({
      ...localPostgresConfig,
      FEDERIS_TOKENIZATION_VAULT_MODE: "http",
      FEDERIS_TOKENIZATION_VAULT_ENDPOINT:
        "http://token-vault.local/v1/sensitive-values",
      FEDERIS_TOKENIZATION_VAULT_API_KEY_FILE: tokenVaultKeyPath
    });

    expect(config.FEDERIS_TOKENIZATION_VAULT_API_KEY).toBe(
      "token-vault-token"
    );
    expect(config.FEDERIS_TOKENIZATION_VAULT_API_KEY_SOURCE).toBe("mounted");
  });

  it("loads mounted verifier API keys for external hallucination shields", () => {
    const verifierKeyPath = writeSecretFile(
      "hallucination-verifier-key.txt",
      "verifier-token\n"
    );

    const config = loadApiConfig({
      ...localPostgresConfig,
      FEDERIS_HALLUCINATION_SHIELD_MODE: "http",
      FEDERIS_HALLUCINATION_SHIELD_ENDPOINT:
        "http://verifier.local/v1/assess",
      FEDERIS_HALLUCINATION_SHIELD_API_KEY_FILE: verifierKeyPath
    });

    expect(config.FEDERIS_HALLUCINATION_SHIELD_API_KEY).toBe("verifier-token");
    expect(config.FEDERIS_HALLUCINATION_SHIELD_API_KEY_SOURCE).toBe("mounted");
  });

  it("loads mounted ingestion content provider API keys for external connectors", () => {
    const providerKeyPath = writeSecretFile(
      "ingestion-provider-key.txt",
      "ingestion-provider-token\n"
    );

    const config = loadApiConfig({
      ...localPostgresConfig,
      FEDERIS_INGESTION_CONTENT_PROVIDER_MODE: "http",
      FEDERIS_INGESTION_CONTENT_PROVIDER_ENDPOINT:
        "http://ingestion-connectors.local/v1/document",
      FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY_FILE: providerKeyPath
    });

    expect(config.FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY).toBe(
      "ingestion-provider-token"
    );
    expect(config.FEDERIS_INGESTION_CONTENT_PROVIDER_API_KEY_SOURCE).toBe(
      "mounted"
    );
  });

  it("requires issuer and audience when Keycloak authentication is enabled", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_AUTH_MODE: "keycloak",
        FEDERIS_KEYCLOAK_AUDIENCE: ""
      })
    ).toThrow(/Keycloak mode requires/);
  });

  it("requires Keycloak authentication outside local demo mode", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_AUTH_MODE: "disabled"
      })
    ).toThrow(/require FEDERIS_AUTH_MODE=keycloak/);
  });

  it("requires explicit CORS origins outside local demo mode", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_ALLOWED_ORIGINS: "*"
      })
    ).toThrow(/require explicit FEDERIS_ALLOWED_ORIGINS/);
  });

  it("rejects OTLP export for the air-gapped deployment profile", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "air-gap-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("air-gapped"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_LLM_OBSERVABILITY_MODE: "otlp",
        FEDERIS_LLM_OBSERVABILITY_ENDPOINT: "http://otel.local/v1/traces"
      })
    ).toThrow(/Air-gapped deployment requires/);
  });

  it("requires private endpoints for sovereign on-prem profile integrations", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_OPA_URL: "https://api.openpolicyagent.dev"
      })
    ).toThrow(/private-network or local endpoint/);
  });

  it("requires an inference gateway URL when gateway fabric mode is enabled", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_INFERENCE_FABRIC_MODE: "gateway"
      })
    ).toThrow(/Inference gateway mode requires FEDERIS_INFERENCE_GATEWAY_URL/);
  });

  it("requires a Postgres URL for the default control-plane store", () => {
    expect(() =>
      loadApiConfig({})
    ).toThrow(/Postgres control-plane store requires/);
  });

  it("rejects file-backed control-plane state unless explicitly allowed", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file"
      })
    ).toThrow(/File-backed control-plane store is disabled/);
  });

  it("loads the Postgres URL from a mounted secret file", () => {
    const postgresUrlPath = writeSecretFile(
      "postgres-url.txt",
      "postgres://federis:secret@postgres.local:5432/federis\n"
    );

    const config = loadApiConfig({
      FEDERIS_CONTROL_PLANE_STORE_MODE: "postgres",
      FEDERIS_POSTGRES_URL_FILE: postgresUrlPath,
      FEDERIS_POSTGRES_SSL_MODE: "require",
      FEDERIS_POSTGRES_POOL_SIZE: "12"
    });

    expect(config.FEDERIS_POSTGRES_URL).toBe(
      "postgres://federis:secret@postgres.local:5432/federis"
    );
    expect(config.FEDERIS_POSTGRES_SSL_MODE).toBe("require");
    expect(config.FEDERIS_POSTGRES_POOL_SIZE).toBe(12);
    expect(config.FEDERIS_POSTGRES_CONNECT_TIMEOUT_MS).toBe(10_000);
  });

  it("requires a private inference gateway endpoint in sovereign profiles", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );
    const gatewayTokenPath = writeSecretFile(
      "gateway-token.txt",
      "gateway-token\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_FILE: gatewayTokenPath,
        FEDERIS_INFERENCE_FABRIC_MODE: "gateway",
        FEDERIS_INFERENCE_GATEWAY_URL: "https://gateway.example.com/v1/generate"
      })
    ).toThrow(
      /require FEDERIS_INFERENCE_GATEWAY_URL to use a private-network or local endpoint/
    );
  });

  it("requires a durable audit vault outside local demo mode", () => {
    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("private-cloud"),
        FEDERIS_AUDIT_VAULT_MODE: "memory"
      })
    ).toThrow(/require FEDERIS_AUDIT_VAULT_MODE=filesystem/);
  });

  it("requires signed audit anchors outside local demo mode", () => {
    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "disabled"
      })
    ).toThrow(/require FEDERIS_AUDIT_ANCHOR_SIGNING_MODE=hmac-sha256/);
  });

  it("requires an anchor signing key when HMAC audit signing is enabled", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "hmac-sha256",
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY: ""
      })
    ).toThrow(/requires a direct or mounted signing key/);
  });

  it("requires mirrored audit anchors outside local demo mode", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "private-cloud-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("private-cloud"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: "disabled"
      })
    ).toThrow(/require FEDERIS_AUDIT_ANCHOR_MIRROR_MODE=file/);
  });

  it("requires a mirror path when file-based audit mirroring is enabled", () => {
    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: "file",
        FEDERIS_AUDIT_ANCHOR_MIRROR_PATH: ""
      })
    ).toThrow(/requires FEDERIS_AUDIT_ANCHOR_MIRROR_PATH/);
  });

  it("loads the audit anchor signing key from a mounted secret file", () => {
    const keyPath = writeSecretFile(
      "audit-key.txt",
      "file-backed-signing-key\n"
    );

    const config = loadApiConfig({
      ...localPostgresConfig,
      FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "hmac-sha256",
      FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: keyPath
    });

    expect(config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY).toBe(
      "file-backed-signing-key"
    );
  });

  it("loads OTLP observability endpoint when configured", () => {
    const config = loadApiConfig({
      ...localPostgresConfig,
      FEDERIS_LLM_OBSERVABILITY_MODE: "otlp",
      FEDERIS_LLM_OBSERVABILITY_ENDPOINT: "http://otel.local/v1/traces"
    });

    expect(config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT).toBe(
      "http://otel.local/v1/traces"
    );
  });

  it("requires at least one investigation endpoint when observability correlation is enabled", () => {
    expect(() =>
      loadApiConfig({
        FEDERIS_OBSERVABILITY_CORRELATION_MODE: "enabled"
      })
    ).toThrow(/Observability correlation mode requires/);
  });

  it("requires private observability correlation endpoints in sovereign profiles", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_OBSERVABILITY_CORRELATION_MODE: "enabled",
        FEDERIS_OBSERVABILITY_LOG_SEARCH_URL:
          "https://logs.example.com/opensearch"
      })
    ).toThrow(
      /require FEDERIS_OBSERVABILITY_LOG_SEARCH_URL to use a private-network or local endpoint/
    );
  });

  it("loads the strict mTLS bundle from mounted files", () => {
    const config = loadApiConfig({
      ...localPostgresConfig,
      FEDERIS_SERVICE_MTLS_MODE: "strict",
      FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE: "mounted",
      ...buildMountedMtlsBundle()
    });

    expect(config.FEDERIS_SERVICE_MTLS_CERT).toBe("mounted-cert");
    expect(config.FEDERIS_SERVICE_MTLS_KEY).toBe("mounted-key");
    expect(config.FEDERIS_SERVICE_MTLS_CA).toBe("mounted-ca");
  });

  it("requires mounted audit signing keys outside local demo mode", () => {
    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY: "inline-key"
      })
    ).toThrow(/require mounted-file audit signing keys/);
  });

  it("requires private OTLP endpoints in sovereign on-prem mode", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_LLM_OBSERVABILITY_MODE: "otlp",
        FEDERIS_LLM_OBSERVABILITY_ENDPOINT:
          "https://collector.example.com/v1/traces"
      })
    ).toThrow(
      /require FEDERIS_LLM_OBSERVABILITY_ENDPOINT to use a private-network or local endpoint/
    );
  });

  it("requires SPIFFE workload identity in sovereign profiles", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_WORKLOAD_IDENTITY_MODE: "disabled",
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath
      })
    ).toThrow(/require FEDERIS_WORKLOAD_IDENTITY_MODE=spiffe/);
  });

  it("rejects inline-only SPIFFE identity in sovereign profiles", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );
    const {
      FEDERIS_WORKLOAD_IDENTITY_DOC_PATH: _workloadIdentityPath,
      ...base
    } = buildSovereignBase("on-prem");
    void _workloadIdentityPath;

    expect(() =>
      loadApiConfig({
        ...base,
        FEDERIS_WORKLOAD_SPIFFE_ID:
          "spiffe://federis.local/ns/control-plane/sa/api",
        FEDERIS_WORKLOAD_TRUST_DOMAIN: "federis.local",
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath
      })
    ).toThrow(/mounted document or SPIRE Workload API/);
  });

  it("accepts SPIRE Workload API as the workload identity source", () => {
    const config = loadApiConfig({
      ...localPostgresConfig,
      FEDERIS_WORKLOAD_IDENTITY_MODE: "spiffe",
      FEDERIS_WORKLOAD_SPIFFE_ID:
        "spiffe://federis.local/ns/control-plane/sa/api",
      FEDERIS_WORKLOAD_TRUST_DOMAIN: "federis.local",
      FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH: "/run/spire/sockets/agent.sock"
    });

    expect(config.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE).toBe(
      "workload-api"
    );
    expect(config.FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH).toBe(
      "/run/spire/sockets/agent.sock"
    );
  });

  it("requires strict service mTLS in sovereign profiles", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_SERVICE_MTLS_MODE: "permissive"
      })
    ).toThrow(/require FEDERIS_SERVICE_MTLS_MODE=strict/);
  });

  it("requires identity-bound mesh authorization in sovereign profiles", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_MESH_AUTHORIZATION_POLICY_MODE: "namespace"
      })
    ).toThrow(/require FEDERIS_MESH_AUTHORIZATION_POLICY_MODE=identity-bound/);
  });

  it("requires mounted secret provider mode in sovereign profiles", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_SECRET_PROVIDER_MODE: "direct",
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath
      })
    ).toThrow(/require FEDERIS_SECRET_PROVIDER_MODE=mounted/);
  });

  it("rejects public resilience providers in sovereign profiles", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_RESILIENCE_PROVIDER_URL: "https://backup.vendor.example/api"
      })
    ).toThrow(/FEDERIS_RESILIENCE_PROVIDER_URL.*private-network or local endpoint/);
  });

  it("requires an external mounted tokenization vault in sovereign profiles", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_TOKENIZATION_VAULT_MODE: "disabled"
      })
    ).toThrow(/require FEDERIS_TOKENIZATION_VAULT_MODE=http/);

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_TOKENIZATION_VAULT_API_KEY_FILE: undefined
      })
    ).toThrow(/tokenization requires a mounted/);
  });

  it("requires a mounted inference gateway token for sovereign gateway fabric", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );

    expect(() =>
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_INFERENCE_FABRIC_MODE: "gateway",
        FEDERIS_INFERENCE_GATEWAY_URL: "http://gateway.local/v1/generate"
      })
    ).toThrow(/requires a mounted FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN/);
  });

  it("preserves mounted secret sources when parsing a resolved config", () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "on-prem-signing-key\n"
    );
    const gatewayTokenPath = writeSecretFile(
      "gateway-token.txt",
      "gateway-token\n"
    );

    const config = loadApiConfig({
      ...buildSovereignBase("on-prem"),
      FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
      FEDERIS_INFERENCE_FABRIC_MODE: "gateway",
      FEDERIS_INFERENCE_GATEWAY_URL: "http://gateway.local/v1/generate",
      FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_FILE: gatewayTokenPath
    });
    const reparsed = parseApiConfig(config);

    expect(reparsed.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE).toBe("mounted");
    expect(reparsed.FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_SOURCE).toBe(
      "mounted"
    );
    expect(reparsed.FEDERIS_TOKENIZATION_VAULT_API_KEY_SOURCE).toBe("mounted");
    // MRMF F12: a production profile enforces the RBI policy unless set otherwise.
    expect(config.FEDERIS_OPA_RBI_ENFORCEMENT).toBe("enforce");
    expect(reparsed.FEDERIS_OPA_RBI_ENFORCEMENT).toBe("enforce");
    expect(
      loadApiConfig({
        ...buildSovereignBase("on-prem"),
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_INFERENCE_FABRIC_MODE: "gateway",
        FEDERIS_INFERENCE_GATEWAY_URL: "http://gateway.local/v1/generate",
        FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_FILE: gatewayTokenPath,
        FEDERIS_OPA_RBI_ENFORCEMENT: "advisory"
      }).FEDERIS_OPA_RBI_ENFORCEMENT
    ).toBe("advisory");
  });

  it("loadApiConfigAsync resolves mounted audit and mTLS material without remote secret fetches", async () => {
    const auditKeyPath = writeSecretFile(
      "audit-key.txt",
      "mounted-audit-key\n"
    );
    const config = await loadApiConfigAsync({
      ...buildSovereignBase("private-cloud"),
      FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
      FEDERIS_LLM_OBSERVABILITY_MODE: "otlp",
      FEDERIS_LLM_OBSERVABILITY_ENDPOINT: "http://otel.local/v1/traces",
      FEDERIS_INFERENCE_FABRIC_MODE: "gateway",
      FEDERIS_INFERENCE_GATEWAY_URL: "http://gateway.local/v1/generate",
      FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_FILE: auditKeyPath
    });

    expect(config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY).toBe("mounted-audit-key");
    expect(config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE).toBe("mounted");
    expect(config.FEDERIS_SERVICE_MTLS_CERT).toBe("mounted-cert");
    expect(config.FEDERIS_SERVICE_MTLS_KEY).toBe("mounted-key");
    expect(config.FEDERIS_SERVICE_MTLS_CA).toBe("mounted-ca");
    expect(config.FEDERIS_SECRET_PROVIDER_MODE).toBe("mounted");
  });
});

describe("RBI MRMF configuration", () => {
  it("requires the catalog governance tenant outside local-demo, never guessing one", () => {
    expect(() => parseApiConfig({ FEDERIS_DEPLOYMENT_PROFILE: "on-prem" })).toThrow(/FEDERIS_ORGANIZATION_TENANT_ID is required outside local-demo/);
  });

  it("refuses an outbox backoff whose base exceeds its maximum", () => {
    expect(() =>
      parseApiConfig({ FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_BASE_SECONDS: "600", FEDERIS_GOVERNANCE_OUTBOX_BACKOFF_MAX_SECONDS: "60" })
    ).toThrow(/BACKOFF_BASE_SECONDS must not exceed/);
  });
});

describe("FEDERIS_OPA_RBI_ENFORCEMENT default by deployment profile (MRMF F12)", () => {
  it("is advisory for local-demo and an explicit value wins", () => {
    const localDemo = { FEDERIS_DEPLOYMENT_PROFILE: "local-demo", FEDERIS_POSTGRES_URL: "postgres://federis:secret@localhost:5432/federis" };
    expect(parseApiConfig(localDemo).FEDERIS_OPA_RBI_ENFORCEMENT).toBe("advisory");
    expect(parseApiConfig({ ...localDemo, FEDERIS_OPA_RBI_ENFORCEMENT: "enforce" }).FEDERIS_OPA_RBI_ENFORCEMENT).toBe("enforce");
  });
});

describe("FEDERIS_MRMF_INSTITUTION_EVIDENCE_CONTENT_TYPES (institution evidence document types)", () => {
  const localDemo = { FEDERIS_DEPLOYMENT_PROFILE: "local-demo", FEDERIS_POSTGRES_URL: "postgres://federis:secret@localhost:5432/federis" };

  it("allows every supported type by default, and a deployment may narrow it", () => {
    const defaults = parseApiConfig(localDemo).FEDERIS_MRMF_INSTITUTION_EVIDENCE_CONTENT_TYPES;
    expect(defaults.split(",")).toContain("application/pdf");
    expect(parseApiConfig({ ...localDemo, FEDERIS_MRMF_INSTITUTION_EVIDENCE_CONTENT_TYPES: "application/pdf,image/png" }).FEDERIS_MRMF_INSTITUTION_EVIDENCE_CONTENT_TYPES).toBe("application/pdf,image/png");
  });

  it("refuses at startup a type the server cannot check, and an empty list", () => {
    expect(() => parseApiConfig({ ...localDemo, FEDERIS_MRMF_INSTITUTION_EVIDENCE_CONTENT_TYPES: "application/pdf,application/zip" })).toThrow(/not supported: application\/zip/);
    expect(() => parseApiConfig({ ...localDemo, FEDERIS_MRMF_INSTITUTION_EVIDENCE_CONTENT_TYPES: " , " })).toThrow(/at least one document type/);
  });

  it("is stable when a parsed config is parsed again", () => {
    const config = parseApiConfig(localDemo);
    expect(parseApiConfig(config).FEDERIS_MRMF_INSTITUTION_EVIDENCE_CONTENT_TYPES).toBe(config.FEDERIS_MRMF_INSTITUTION_EVIDENCE_CONTENT_TYPES);
  });
});
