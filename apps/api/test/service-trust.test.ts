import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { parseApiConfig } from "../src/infrastructure/config.js";
import type { ApiConfig } from "../src/infrastructure/config.js";
import { describeServiceTrustPosture } from "../src/infrastructure/service-trust.js";

describe("Federis AI service trust posture", () => {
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

  it("reports demo posture when identity and mTLS are disabled", () => {
    const posture = describeServiceTrustPosture(
      parseApiConfig({
        FEDERIS_CONTROL_PLANE_STORE_MODE: "file",
        FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true
      })
    );

    expect(posture.status).toBe("Demo");
    expect(posture.identityConfigured).toBe(false);
    expect(posture.mtlsConfigured).toBe(false);
    expect(posture.identityBoundAuthorization).toBe(false);
    expect(posture.workloadApiSvidLifecycleVerified).toBe(false);
    expect(posture.workloadApiSvidRotationStatus).toBe("absent");
    expect(posture.certificate.rotationStatus).toBe("absent");
  });

  it("detects configured but unparseable mounted certificates", () => {
    const posture = describeServiceTrustPosture({
      FEDERIS_WORKLOAD_IDENTITY_MODE: "spiffe",
      FEDERIS_WORKLOAD_SPIFFE_ID:
        "spiffe://federis.local/ns/federis-system/sa/federis-api",
      FEDERIS_WORKLOAD_TRUST_DOMAIN: "federis.local",
      FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE: "config",
      FEDERIS_SERVICE_MTLS_MODE: "strict",
      FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE: "mounted",
      FEDERIS_SERVICE_MTLS_CERT: "not-a-pem-certificate",
      FEDERIS_MESH_AUTHORIZATION_POLICY_MODE: "identity-bound"
    } satisfies Pick<
      ApiConfig,
      | "FEDERIS_WORKLOAD_IDENTITY_MODE"
      | "FEDERIS_WORKLOAD_SPIFFE_ID"
      | "FEDERIS_WORKLOAD_TRUST_DOMAIN"
      | "FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE"
      | "FEDERIS_SERVICE_MTLS_MODE"
      | "FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE"
      | "FEDERIS_SERVICE_MTLS_CERT"
      | "FEDERIS_MESH_AUTHORIZATION_POLICY_MODE"
    >);

    expect(posture.status).toBe("Degraded");
    expect(posture.identityConfigured).toBe(true);
    expect(posture.mtlsConfigured).toBe(true);
    expect(posture.identityBoundAuthorization).toBe(true);
    expect(posture.liveCertificateVerified).toBe(false);
    expect(posture.workloadApiSvidLifecycleVerified).toBe(false);
    expect(posture.workloadApiSvidRotationStatus).toBe("unparseable");
    expect(posture.certificate.present).toBe(true);
    expect(posture.certificate.rotationStatus).toBe("unparseable");
  });

  it("reports SPIRE Workload API socket availability", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-spire-socket-"));
    const socketPath = join(directory, "agent.sock");

    try {
      writeFileSync(socketPath, "", "utf8");

      const posture = describeServiceTrustPosture({
        FEDERIS_WORKLOAD_IDENTITY_MODE: "spiffe",
        FEDERIS_WORKLOAD_SPIFFE_ID:
          "spiffe://federis.local/ns/federis-system/sa/federis-api",
        FEDERIS_WORKLOAD_TRUST_DOMAIN: "federis.local",
        FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE: "workload-api",
        FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH: socketPath,
        FEDERIS_SERVICE_MTLS_MODE: "strict",
        FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE: "mounted",
        FEDERIS_SERVICE_MTLS_CERT: undefined,
        FEDERIS_MESH_AUTHORIZATION_POLICY_MODE: "identity-bound"
      } satisfies Pick<
        ApiConfig,
        | "FEDERIS_WORKLOAD_IDENTITY_MODE"
        | "FEDERIS_WORKLOAD_SPIFFE_ID"
        | "FEDERIS_WORKLOAD_TRUST_DOMAIN"
        | "FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE"
        | "FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH"
        | "FEDERIS_SERVICE_MTLS_MODE"
        | "FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE"
        | "FEDERIS_SERVICE_MTLS_CERT"
        | "FEDERIS_MESH_AUTHORIZATION_POLICY_MODE"
      >);

      expect(posture.workloadIdentityDocumentSource).toBe("workload-api");
      expect(posture.workloadApiSocketPath).toBe(socketPath);
      expect(posture.workloadApiSocketAvailable).toBe(true);
      expect(posture.workloadApiSvidLifecycleVerified).toBe(false);
      expect(posture.workloadApiSvidRotationStatus).toBe("absent");
      expect(posture.status).toBe("Configured");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("verifies workload-api backed SVID lifecycle from the mounted certificate", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-spire-socket-"));
    const socketPath = join(directory, "agent.sock");

    try {
      writeFileSync(socketPath, "", "utf8");

      const posture = describeServiceTrustPosture(
        {
          FEDERIS_WORKLOAD_IDENTITY_MODE: "spiffe",
          FEDERIS_WORKLOAD_SPIFFE_ID:
            "spiffe://federis.local/ns/control-plane/sa/api",
          FEDERIS_WORKLOAD_TRUST_DOMAIN: "federis.local",
          FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE: "workload-api",
          FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH: socketPath,
          FEDERIS_SERVICE_MTLS_MODE: "strict",
          FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE: "mounted",
          FEDERIS_SERVICE_MTLS_CERT: spiffeCertificate,
          FEDERIS_MESH_AUTHORIZATION_POLICY_MODE: "identity-bound"
        } satisfies Pick<
          ApiConfig,
          | "FEDERIS_WORKLOAD_IDENTITY_MODE"
          | "FEDERIS_WORKLOAD_SPIFFE_ID"
          | "FEDERIS_WORKLOAD_TRUST_DOMAIN"
          | "FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE"
          | "FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH"
          | "FEDERIS_SERVICE_MTLS_MODE"
          | "FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE"
          | "FEDERIS_SERVICE_MTLS_CERT"
          | "FEDERIS_MESH_AUTHORIZATION_POLICY_MODE"
        >,
        new Date("2026-05-12T00:00:00.000Z")
      );

      expect(posture.status).toBe("Verified");
      expect(posture.liveCertificateVerified).toBe(true);
      expect(posture.workloadApiSvidLifecycleVerified).toBe(true);
      expect(posture.workloadApiSvidRotationStatus).toBe("valid");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
