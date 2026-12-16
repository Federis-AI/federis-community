import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ControlCenterSnapshotSchema } from "@federis/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";

describe("Federis AI analytics dashboard control center", () => {
  let app: ReturnType<typeof createApp>;
  const cleanupDirs: string[] = [];
  const spiffeCertificate = `-----BEGIN CERTIFICATE-----
MIIDSjCCAjKgAwIBAgIUK5NdvdTHEv5gzOkFpDlXUoFHCFswDQYJKoZIhvcNAQEL
BQAwFjEUMBIGA1UEAwwLZmVkZXJpcy1hcGkwHhcNMjYwNTMxMDcyMTA2WhcNMzYw
NTI4MDcyMTA2WjAWMRQwEgYDVQQDDAtmZWRlcmlzLWFwaTCCASIwDQYJKoZIhvcN
AQEBBQADggEPADCCAQoCggEBAN+FExA4zD9aez2BCeds88wLHkcdK0O+0woSBBwr
bWBpnoR9fyzkRvIMMFRlN54vohAKOLO82waoHgPb1xJ0549+nY3NYtj1Z5hGodI6
wdpJdzP+6OUy8bkM1tBZsMNx5KihX6Jmp5huL3Ff0xN5pzgvM4Eqp3vGXPV6DKXD
h6lXAmJaYiEZkMNKcpEB/y7BH5rbPf1oNIkybKyd9DSqp4FYnr72kmVjC3t0RwZt
wjOGvelVET8sO7riuJowwTXtQfYU48UcMzS/bvqWP+7chdlfbCfFNOL0OuD0pJAe
juo9TJ99pp1gnrvxJvs4KQOAhswkVWqBbAryXbHsu4cbMZECAwEAAaOBjzCBjDAd
BgNVHQ4EFgQU7OEbg9Zm515v4+Q1LhmgApzC8tEwHwYDVR0jBBgwFoAU7OEbg9Zm
515v4+Q1LhmgApzC8tEwDwYDVR0TAQH/BAUwAwEB/zA5BgNVHREEMjAwhi5zcGlm
ZmU6Ly9mZWRlcmlzLmxvY2FsL25zL2NvbnRyb2wtcGxhbmUvc2EvYXBpMA0GCSqG
SIb3DQEBCwUAA4IBAQAjTWGK6ca12zq/ejsy83pqGK2XnF9y+vwA+FhtC02tn7vo
BpHKJKBiCyW6BOTEgAPpZuVGdnjzx8AEhpmv8PsidEBDyid6ULoHYoQDAQY1ES2t
mqw8ePIroBeT5J0hsG7/CaO+lx8dddj5bSZ1gAHDdQqNr1uZTat8M+3EmHCpAlwg
ePNqgR/gNGcueydwidwouoXf4tJyDUFMVcNT7w2JsqvVVKC1dHausc0j/ckwEnvE
HvxVOlUzVUNrxg1qEmzdLjAtxh5y3hl6KckhHZdUspLJ/V49LGzm9RSUZgEK0LHP
n57Zg37jEdiAsBa864daMbTry8Q+xWEQ2ehfhAEr
-----END CERTIFICATE-----`;

  beforeEach(() => {
    app = createApp({
      config: {
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true"
      }
    });
  });

  afterEach(async () => {
    await app.close();

    for (const directory of cleanupDirs.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("returns a typed control center snapshot with platform posture", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/control-center"
    });
    const body = ControlCenterSnapshotSchema.parse(response.json());

    expect(response.statusCode).toBe(200);
    expect(body.posture.auditIntegrityVerified).toBe(true);
    expect(body.posture.secureBootstrap).toBe(true);
    expect(body.deployment.profile).toBe("local-demo");
    expect(body.deployment.sovereignReady).toBe(false);
    expect(body.auditVault.mode).toBe("memory");
    expect(body.auditVault.durable).toBe(false);
    expect(body.auditVault.mirrorMode).toBe("disabled");
    expect(body.auditVault.mirrored).toBe(false);
    expect(body.integrations.authMode).toBe("disabled");
    expect(body.integrations.policyEngineMode).toBe("local");
    expect(body.integrations.secretProviderMode).toBe("direct");
    expect(body.integrations.workloadIdentityMode).toBe("disabled");
    expect(body.integrations.serviceMtlsMode).toBe("disabled");
    expect(body.integrations.meshAuthorizationPolicyMode).toBe("disabled");
    expect(body.integrations.auditSigningKeySource).toBe("absent");
    expect(body.integrations.runtimeStatus).toBe("Demo");
    expect(body.integrations.runtimeStatusReasons.length).toBeGreaterThan(0);
    expect(body.integrations.spireWorkloadApiSocketAvailable).toBe(false);
    expect(body.integrations.productionSecretsConstrained).toBe(true);
    expect(body.integrations.serviceTrustReady).toBe(false);
    expect(body.integrations.configuredForProduction).toBe(false);
    expect(body.serviceTrust.status).toBe("Demo");
    expect(body.serviceTrust.liveCertificateVerified).toBe(false);
    expect(
      body.claimReadiness.some((item) => item.id === "immutable_audit")
    ).toBe(true);
    expect(body.providers.length).toBeGreaterThan(0);
    // The registered inference providers (Inference Providers page), not the gateway lane.
    const profiles = (await app.platform.adminRegistry.getOperations()).llmProviderProfiles;
    expect(body.registeredProviders.map((provider) => provider.id)).toEqual(profiles.map((profile) => profile.id));
    expect(body.registeredProviders.every((provider) => provider.modelCount >= 0 && provider.type.length > 0)).toBe(true);
    expect(body.regionalCoverage.length).toBeGreaterThan(0);
    expect(
      body.modelCoverage.some((item) => item.label === "federis-secure-mini")
    ).toBe(true);
  });

  it("reports retrieval ready when its engine is up — documents or not — and not ready when it's down", async () => {
    // A deployment may connect data connectors and never upload a document.
    const health = app.serviceHealth as unknown as { isAvailable: (name: string) => boolean };
    const original = health.isAvailable.bind(health);
    try {
      health.isAvailable = (name) => (name === "retrievalEngine" ? true : original(name));
      app.platform.retrievalProvider.listDocuments = () => [];
      const up = ControlCenterSnapshotSchema.parse((await app.inject({ method: "GET", url: "/api/control-center" })).json());
      expect(up.posture.retrievalReady).toBe(true);
      expect(up.posture.secureBootstrap).toBe(true);

      health.isAvailable = (name) => (name === "retrievalEngine" ? false : original(name));
      const down = ControlCenterSnapshotSchema.parse((await app.inject({ method: "GET", url: "/api/control-center" })).json());
      expect(down.posture.retrievalReady).toBe(false);
      expect(down.posture.secureBootstrap).toBe(false);
    } finally {
      health.isAvailable = original;
    }
  });

  it("reflects live operational counters and recent audit activity after queries", async () => {
    await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question:
          "Summarize drone activity in the western corridor for account 1234567890123456.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/control-center"
    });
    const body = ControlCenterSnapshotSchema.parse(response.json());

    expect(body.operations.requestsTotal).toBeGreaterThanOrEqual(1);
    expect(body.operations.auditEventsTotal).toBeGreaterThan(0);
    expect(body.operations.guardrailInterventionsTotal).toBeGreaterThanOrEqual(
      1
    );
    expect(body.recentAuditEvents.length).toBeGreaterThan(0);
    expect(body.recentAuditEvents[0]?.type).toBeDefined();
    expect(body.auditVault.anchorType).toBe("none");
    expect(body.auditVault.mirrorMode).toBe("disabled");
    expect(
      body.claimReadiness.find(
        (item) => item.id === "traceability_explainability"
      )?.status
    ).toBe("READY");
  });

  it("fails sovereign startup when mounted service certificate does not prove SPIFFE identity", () => {
    const auditDir = mkdtempSync(join(tmpdir(), "federis-control-center-"));
    const mirrorPath = join(auditDir, "mirror", "audit-anchor-mirror.ndjson");
    const auditKeyPath = join(auditDir, "audit-anchor.key");
    const workloadIdentityPath = join(auditDir, "workload-identity.json");
    const gatewayTokenPath = join(auditDir, "gateway-token.txt");
    const tokenVaultKeyPath = join(auditDir, "token-vault-token.txt");
    const serviceCertPath = join(auditDir, "service.crt");
    const serviceKeyPath = join(auditDir, "service.key");
    const serviceCaPath = join(auditDir, "ca.crt");
    cleanupDirs.push(auditDir);

    writeFileSync(auditKeyPath, "control-center-signing-key\n", "utf8");
    writeFileSync(gatewayTokenPath, "gateway-token\n", "utf8");
    writeFileSync(tokenVaultKeyPath, "token-vault-token\n", "utf8");
    writeFileSync(serviceCertPath, "not-a-real-certificate\n", "utf8");
    writeFileSync(serviceKeyPath, "control-center-key\n", "utf8");
    writeFileSync(serviceCaPath, "control-center-ca\n", "utf8");
    writeFileSync(
      workloadIdentityPath,
      JSON.stringify({
        spiffeId: "spiffe://federis.local/ns/control-plane/sa/api",
        trustDomain: "federis.local"
      }),
      "utf8"
    );

    expect(() =>
      createApp({
        config: {
          FEDERIS_ALLOWED_ORIGINS: "https://console.federis.internal",
          FEDERIS_POSTGRES_URL: "postgres://federis:secret@postgres.local:5432/federis",
          FEDERIS_ENABLE_FAILURE_INJECTION: false,
          FEDERIS_BOOTSTRAP_DATA_MODE: "external",
          FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: false,
          FEDERIS_DEPLOYMENT_PROFILE: "on-prem",
          FEDERIS_ORGANIZATION_TENANT_ID: "test-governance-tenant",
          FEDERIS_SECRET_PROVIDER_MODE: "mounted",
          FEDERIS_WORKLOAD_IDENTITY_MODE: "spiffe",
          FEDERIS_WORKLOAD_IDENTITY_DOC_PATH: workloadIdentityPath,
          FEDERIS_SERVICE_MTLS_MODE: "strict",
          FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE: "mounted",
          FEDERIS_SERVICE_MTLS_CERT_FILE: serviceCertPath,
          FEDERIS_SERVICE_MTLS_KEY_FILE: serviceKeyPath,
          FEDERIS_SERVICE_MTLS_CA_FILE: serviceCaPath,
          FEDERIS_MESH_AUTHORIZATION_POLICY_MODE: "identity-bound",
          FEDERIS_AUDIT_VAULT_MODE: "filesystem",
          FEDERIS_AUDIT_VAULT_DIR: auditDir,
          FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "hmac-sha256",
          FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
          FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: "file",
          FEDERIS_AUDIT_ANCHOR_MIRROR_PATH: mirrorPath,
          FEDERIS_POLICY_ENGINE_MODE: "opa",
          FEDERIS_OPA_URL: "http://opa.local:8181",
          FEDERIS_RETRIEVAL_PROVIDER_MODE: "opensearch",
          FEDERIS_OPENSEARCH_URL: "http://opensearch.local:9200",
          FEDERIS_AUTH_MODE: "keycloak",
          FEDERIS_KEYCLOAK_JWKS_URL:
            "http://keycloak.local/realms/federis/protocol/openid-connect/certs",
          FEDERIS_KEYCLOAK_ISSUER: "http://keycloak.local/realms/federis",
          FEDERIS_KEYCLOAK_AUDIENCE: "federis-ai-api",
          FEDERIS_INFERENCE_FABRIC_MODE: "gateway",
          FEDERIS_INFERENCE_GATEWAY_URL: "http://gateway.local/v1/generate",
          FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_FILE: gatewayTokenPath,
          FEDERIS_TOKENIZATION_VAULT_MODE: "http",
          FEDERIS_TOKENIZATION_VAULT_ENDPOINT:
            "http://token-vault.local/v1/sensitive-values",
          FEDERIS_TOKENIZATION_VAULT_API_KEY_FILE: tokenVaultKeyPath,
          FEDERIS_FALLBACK_REQUIRES_APPROVAL: true
        }
      })
    ).toThrow(/production service trust is not live-verified/);
  });

  // Requires a live PostgreSQL fixture; this is intentionally excluded from
  // the unit/e2e suite so a network timeout cannot masquerade as a pass.
  it.skip("reports sovereign production posture when durable audit, Keycloak, and OPA are configured", async () => {
    await app.close();
    const auditDir = mkdtempSync(join(tmpdir(), "federis-control-center-"));
    const mirrorPath = join(auditDir, "mirror", "audit-anchor-mirror.ndjson");
    const auditKeyPath = join(auditDir, "audit-anchor.key");
    const workloadIdentityPath = join(auditDir, "workload-identity.json");
    const serviceCertPath = join(auditDir, "service.crt");
    const serviceKeyPath = join(auditDir, "service.key");
    const serviceCaPath = join(auditDir, "ca.crt");
    const tokenVaultKeyPath = join(auditDir, "token-vault-token.txt");
    writeFileSync(auditKeyPath, "control-center-signing-key\n", "utf8");
    const gatewayTokenPath = join(auditDir, "gateway-token.txt");
    writeFileSync(gatewayTokenPath, "gateway-token\n", "utf8");
    writeFileSync(tokenVaultKeyPath, "token-vault-token\n", "utf8");
    writeFileSync(serviceCertPath, spiffeCertificate, "utf8");
    writeFileSync(serviceKeyPath, "control-center-key\n", "utf8");
    writeFileSync(serviceCaPath, "control-center-ca\n", "utf8");
    writeFileSync(
      workloadIdentityPath,
      JSON.stringify({
        spiffeId: "spiffe://federis.local/ns/control-plane/sa/api",
        trustDomain: "federis.local"
      }),
      "utf8"
    );
    cleanupDirs.push(auditDir);
    app = createApp({
      config: {
        FEDERIS_API_HOST: "0.0.0.0",
        FEDERIS_API_PORT: 4000,
        FEDERIS_RATE_LIMIT_WINDOW_MS: 60_000,
        FEDERIS_RATE_LIMIT_MAX: 20,
        FEDERIS_ALLOWED_ORIGINS: "https://console.federis.internal",
        FEDERIS_POSTGRES_URL: "postgres://federis:secret@postgres.local:5432/federis",
        FEDERIS_CONTROL_PLANE_STORE_MODE: "postgres",
        FEDERIS_ENABLE_FAILURE_INJECTION: false,
        FEDERIS_BOOTSTRAP_DATA_MODE: "external",
        FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: false,
        FEDERIS_REQUIRE_SECURE_BOOTSTRAP: true,
        FEDERIS_DEPLOYMENT_PROFILE: "on-prem",
          FEDERIS_ORGANIZATION_TENANT_ID: "test-governance-tenant",
        FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local",
        FEDERIS_SECRET_PROVIDER_MODE: "mounted",
        FEDERIS_WORKLOAD_IDENTITY_MODE: "spiffe",
        FEDERIS_WORKLOAD_IDENTITY_DOC_PATH: workloadIdentityPath,
        FEDERIS_SERVICE_MTLS_MODE: "strict",
        FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE: "mounted",
        FEDERIS_SERVICE_MTLS_CERT_FILE: serviceCertPath,
        FEDERIS_SERVICE_MTLS_KEY_FILE: serviceKeyPath,
        FEDERIS_SERVICE_MTLS_CA_FILE: serviceCaPath,
        FEDERIS_MESH_AUTHORIZATION_POLICY_MODE: "identity-bound",
        FEDERIS_AUDIT_VAULT_MODE: "filesystem",
        FEDERIS_AUDIT_VAULT_DIR: auditDir,
        FEDERIS_AUDIT_VAULT_ANCHOR_INTERVAL: 1,
        FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "hmac-sha256",
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_FILE: auditKeyPath,
        FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE: "mounted",
        FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: "file",
        FEDERIS_AUDIT_ANCHOR_MIRROR_PATH: mirrorPath,
        FEDERIS_POLICY_ENGINE_MODE: "opa",
        FEDERIS_OPA_URL: "http://opa.local:8181",
        FEDERIS_OPA_POLICY_PATH: "/v1/data/federis/control_plane/decision",
        FEDERIS_OPA_TIMEOUT_MS: 750,
        FEDERIS_RETRIEVAL_PROVIDER_MODE: "opensearch",
        FEDERIS_OPENSEARCH_URL: "http://opensearch.local:9200",
        FEDERIS_INFERENCE_FABRIC_MODE: "gateway",
        FEDERIS_INFERENCE_GATEWAY_URL: "http://gateway.local/v1/generate",
        FEDERIS_INFERENCE_GATEWAY_AUTH_TOKEN_FILE: gatewayTokenPath,
        FEDERIS_TOKENIZATION_VAULT_MODE: "http",
        FEDERIS_TOKENIZATION_VAULT_ENDPOINT:
          "http://token-vault.local/v1/sensitive-values",
        FEDERIS_TOKENIZATION_VAULT_API_KEY_FILE: tokenVaultKeyPath,
        FEDERIS_FALLBACK_REQUIRES_APPROVAL: true,
        FEDERIS_LLM_OBSERVABILITY_MODE: "disabled",
        FEDERIS_LLM_OBSERVABILITY_TIMEOUT_MS: 750,
        FEDERIS_AUTH_MODE: "keycloak",
        FEDERIS_KEYCLOAK_JWKS_URL:
          "http://keycloak.local/realms/federis/protocol/openid-connect/certs",
        FEDERIS_KEYCLOAK_ISSUER: "http://keycloak.local/realms/federis",
        FEDERIS_KEYCLOAK_AUDIENCE: "federis-ai-api",
        FEDERIS_AUTH_TIMEOUT_MS: 750
      }
    });
    const query = await app.inject({
      method: "POST",
      url: "/api/query",
      payload: {
        userId: "analyst_l2_india",
        question: "Summarize drone activity in the western corridor.",
        targetRegion: "IN",
        requestedClassification: "SECRET",
        requestedModel: "federis-secure-mini"
      }
    });
    expect(query.statusCode).toBe(401);
    app.platform.authVerifier = {
      async verifyAuthorizationHeader() {
        return {
          subject: "subject-platform-admin",
          userId: "policy_admin",
          issuer: "http://keycloak.local/realms/federis",
          audience: "federis-ai-api",
          roles: ["PLATFORM_ADMIN", "AUDITOR"]
        };
      }
    };

    const response = await app.inject({
      method: "GET",
      url: "/api/control-center",
      headers: {
        authorization: "Bearer control-center-test-token"
      }
    });
    const body = ControlCenterSnapshotSchema.parse(response.json());

    expect(body.deployment.profile).toBe("on-prem");
    expect(body.deployment.privateNetworkOnly).toBe(true);
    expect(body.auditVault.mode).toBe("filesystem");
    expect(body.auditVault.durable).toBe(true);
    expect(body.auditVault.anchored).toBe(false);
    expect(body.auditVault.signatureMode).toBe("hmac-sha256");
    expect(body.auditVault.signed).toBe(false);
    expect(body.auditVault.mirrorMode).toBe("file");
    expect(body.auditVault.mirrored).toBe(false);
    expect(body.integrations.workloadIdentityMode).toBe("spiffe");
    expect(body.integrations.serviceMtlsMode).toBe("strict");
    expect(body.integrations.meshAuthorizationPolicyMode).toBe(
      "identity-bound"
    );
    expect(body.integrations.serviceTrustReady).toBe(true);
    expect(body.integrations.auditSigningKeySource).toBe("mounted");
    expect(body.integrations.runtimeStatus).toBe("Verified");
    expect(body.integrations.runtimeStatusReasons.length).toBeGreaterThan(0);
    expect(body.integrations.spireWorkloadApiSocketAvailable).toBe(false);
    expect(body.integrations.spireWorkloadApiSvidLifecycleVerified).toBe(false);
    expect(body.integrations.spireWorkloadApiSvidRotationStatus).toBe("valid");
    expect(body.integrations.productionSecretsConstrained).toBe(true);
    expect(body.integrations.configuredForProduction).toBe(true);
    expect(body.serviceTrust.status).toBe("Verified");
    expect(body.serviceTrust.liveCertificateVerified).toBe(true);
    expect(body.serviceTrust.certificate.rotationStatus).toBe("valid");
    expect(
      body.claimReadiness.find((item) => item.id === "authority_limited_ai")
        ?.status
    ).toBe("READY");
  });
});
