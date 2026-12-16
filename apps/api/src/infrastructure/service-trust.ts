import { existsSync } from "node:fs";
import { connect } from "node:net";
import { X509Certificate } from "node:crypto";

import type { ServiceTrustPosture } from "@federis/contracts";

import type { ApiConfig } from "./config.js";
import { SpireWorkloadClient, type SpireClientState } from "./spire-workload-client.js";

// ============================================================================
// Dynamic SVID Lifecycle Manager
// ============================================================================

let spireClient: SpireWorkloadClient | null = null;

export const getSpireClient = (): SpireWorkloadClient | null => spireClient;

export const initializeSpireWorkloadClient = (config: Pick<
  ApiConfig,
  | "FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH"
  | "FEDERIS_WORKLOAD_SPIFFE_ID"
  | "FEDERIS_WORKLOAD_TRUST_DOMAIN"
  | "FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE"
>): SpireWorkloadClient | null => {
  if (config.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE !== "workload-api") {
    return null;
  }

  const socketPath = config.FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH;
  if (!socketPath) return null;

  spireClient = new SpireWorkloadClient({
    socketPath,
    spiffeId: config.FEDERIS_WORKLOAD_SPIFFE_ID,
    trustDomain: config.FEDERIS_WORKLOAD_TRUST_DOMAIN,
    pollIntervalMs: 30_000,
    rotationThresholdMs: 300_000
  });

  spireClient.on("rotated", (event) => {
    console.log(`[SPIRE] SVID rotated for ${event.spiffeId}, new expiry: ${event.newExpiry.toISOString()}`);
  });

  spireClient.on("error", (error) => {
    console.error("[SPIRE] Workload API error:", error.message);
  });

  spireClient.start().catch((err) => {
    console.error("[SPIRE] Failed to start workload client:", err);
  });

  return spireClient;
};

export const getSpireClientState = (): SpireClientState | null => {
  return spireClient?.getState() ?? null;
};

/**
 * story-020: Fail-closed SPIRE workload API reachability check.
 *
 * When the server is configured to obtain its workload identity from the SPIRE
 * Workload API (FEDERIS_WORKLOAD_IDENTITY_MODE=spiffe and
 * FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE=workload-api), this function
 * attempts to connect to the agent socket and throw a fatal error if it is not
 * reachable.  Call this at startup (e.g. inside the Fastify onReady hook) so
 * the process refuses to accept requests until a valid SVID is obtainable.
 *
 * @throws {Error} when the socket path is not present on disk or the
 *   connection attempt times out / errors.
 */
export const assertSpireWorkloadApiReachable = async (
  config: Pick<
    ApiConfig,
    | "FEDERIS_WORKLOAD_IDENTITY_MODE"
    | "FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE"
    | "FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH"
  >,
  timeoutMs = 3_000
): Promise<void> => {
  if (
    config.FEDERIS_WORKLOAD_IDENTITY_MODE !== "spiffe" ||
    config.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE !== "workload-api"
  ) {
    // Not in SPIRE workload-api mode — nothing to check.
    return;
  }

  const socketPath = config.FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH;

  if (!socketPath) {
    throw new Error(
      "Federis AI startup validation failed (story-020): " +
        "FEDERIS_WORKLOAD_IDENTITY_MODE=spiffe with FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE=workload-api " +
        "requires FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH to be set."
    );
  }

  if (!existsSync(socketPath)) {
    throw new Error(
      `Federis AI startup validation failed (story-020): ` +
        `SPIRE Workload API socket is not present at ${socketPath}. ` +
        `The SPIRE agent must be running and the socket mounted before the API starts. ` +
        `Set FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE=file to use a pre-mounted identity document instead.`
    );
  }

  // Attempt a TCP-equivalent connection probe on the Unix domain socket.
  await new Promise<void>((resolve, reject) => {
    const socket = connect({ path: socketPath });
    let settled = false;

    const fail = (reason: string): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(
        new Error(
          `Federis AI startup validation failed (story-020): ` +
            `SPIRE Workload API socket at ${socketPath} is not reachable: ${reason}. ` +
            `Ensure the SPIRE agent is healthy and the socket is correctly mounted.`
        )
      );
    };

    const succeed = (): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve();
    };

    socket.once("connect", succeed);
    socket.once("error", (err) => fail(err.message));
    socket.setTimeout(timeoutMs, () => fail(`connection timed out after ${timeoutMs}ms`));
  });
};

/**
 * Get the live certificate PEM from the SPIRE client if available,
 * falling back to the static mounted certificate.
 */
export const getLiveCertificatePem = (
  config: Pick<ApiConfig, "FEDERIS_SERVICE_MTLS_CERT">
): string | undefined => {
  const dynamicCert = spireClient?.getCertificatePem();
  if (dynamicCert) return dynamicCert;
  return config.FEDERIS_SERVICE_MTLS_CERT;
};

const expiringSoonSeconds = 24 * 60 * 60;

const parseSpiffeUris = (subjectAltName: string | undefined): string[] =>
  subjectAltName
    ?.split(",")
    .map((value) => value.trim())
    .filter((value) => value.startsWith("URI:spiffe://"))
    .map((value) => value.replace(/^URI:/, "")) ?? [];

export const describeServiceTrustPosture = (
  config: Pick<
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
  now = new Date()
): ServiceTrustPosture => {
  const identityConfigured =
    config.FEDERIS_WORKLOAD_IDENTITY_MODE === "spiffe" &&
    Boolean(config.FEDERIS_WORKLOAD_SPIFFE_ID) &&
    Boolean(config.FEDERIS_WORKLOAD_TRUST_DOMAIN);
  const mtlsConfigured =
    config.FEDERIS_SERVICE_MTLS_MODE === "strict" &&
    config.FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE === "mounted";
  const identityBoundAuthorization =
    config.FEDERIS_MESH_AUTHORIZATION_POLICY_MODE === "identity-bound";
  const certificateText = config.FEDERIS_SERVICE_MTLS_CERT;
  const workloadApiSocketPath = config.FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH;
  const workloadApiSocketAvailable = Boolean(
    workloadApiSocketPath && existsSync(workloadApiSocketPath)
  );
  const workloadApiRequired =
    config.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE === "workload-api";
  const trustControlsConfigured =
    identityConfigured &&
    mtlsConfigured &&
    identityBoundAuthorization &&
    (!workloadApiRequired || workloadApiSocketAvailable);
  const reasons: string[] = [];

  if (!identityConfigured) {
    reasons.push("SPIFFE workload identity is not fully configured.");
  }

  if (!mtlsConfigured) {
    reasons.push("Strict mounted service mTLS is not fully configured.");
  }

  if (!identityBoundAuthorization) {
    reasons.push("Mesh authorization is not configured as identity-bound.");
  }

  if (workloadApiRequired && !workloadApiSocketAvailable) {
    reasons.push(
      "SPIRE Workload API socket is configured as the workload identity source but is not available."
    );
  }

  if (!certificateText) {
    reasons.push(
      "No mounted service certificate is available for live validation."
    );

    return {
      status: trustControlsConfigured ? "Configured" : "Demo",
      workloadIdentityMode: config.FEDERIS_WORKLOAD_IDENTITY_MODE,
      workloadIdentityDocumentSource:
        config.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE,
      serviceMtlsMode: config.FEDERIS_SERVICE_MTLS_MODE,
      serviceMtlsBundleSource: config.FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE,
      meshAuthorizationPolicyMode: config.FEDERIS_MESH_AUTHORIZATION_POLICY_MODE,
      ...(config.FEDERIS_WORKLOAD_SPIFFE_ID
        ? { spiffeId: config.FEDERIS_WORKLOAD_SPIFFE_ID }
        : {}),
      ...(config.FEDERIS_WORKLOAD_TRUST_DOMAIN
        ? { trustDomain: config.FEDERIS_WORKLOAD_TRUST_DOMAIN }
        : {}),
      ...(workloadApiSocketPath ? { workloadApiSocketPath } : {}),
      workloadApiSocketAvailable,
      workloadApiSvidLifecycleVerified: false,
      workloadApiSvidRotationStatus: "absent",
      identityConfigured,
      mtlsConfigured,
      identityBoundAuthorization,
      liveCertificateVerified: false,
      certificate: {
        present: false,
        parseable: false,
        spiffeUris: [],
        matchesConfiguredIdentity: false,
        rotationStatus: "absent"
      },
      reasons
    };
  }

  try {
    const certificate = new X509Certificate(certificateText);
    const validFromMs = Date.parse(certificate.validFrom);
    const validToMs = Date.parse(certificate.validTo);
    const nowMs = now.getTime();
    const ageSeconds = Math.max(0, Math.floor((nowMs - validFromMs) / 1000));
    const expiresInSeconds = Math.floor((validToMs - nowMs) / 1000);
    const spiffeUris = parseSpiffeUris(certificate.subjectAltName);
    const matchesConfiguredIdentity = Boolean(
      config.FEDERIS_WORKLOAD_SPIFFE_ID &&
      spiffeUris.includes(config.FEDERIS_WORKLOAD_SPIFFE_ID)
    );
    const expired = expiresInSeconds <= 0;
    const expiring =
      expiresInSeconds > 0 && expiresInSeconds < expiringSoonSeconds;
    const workloadApiSvidLifecycleVerified =
      workloadApiRequired &&
      workloadApiSocketAvailable &&
      matchesConfiguredIdentity &&
      !expired &&
      !expiring;
    const workloadApiSvidRotationStatus = expired
      ? "expired"
      : expiring
        ? "expiring"
        : "valid";

    if (!matchesConfiguredIdentity) {
      reasons.push(
        "Mounted certificate does not contain the configured SPIFFE ID."
      );
    }

    if (expired) {
      reasons.push("Mounted service certificate is expired.");
    } else if (expiring) {
      reasons.push("Mounted service certificate expires within 24 hours.");
    }

    const liveCertificateVerified =
      identityConfigured &&
      mtlsConfigured &&
      identityBoundAuthorization &&
      (!workloadApiRequired || workloadApiSocketAvailable) &&
      matchesConfiguredIdentity &&
      !expired;

    return {
      status: liveCertificateVerified
        ? "Verified"
        : identityConfigured && mtlsConfigured && identityBoundAuthorization
          ? "Degraded"
          : "Configured",
      workloadIdentityMode: config.FEDERIS_WORKLOAD_IDENTITY_MODE,
      workloadIdentityDocumentSource:
        config.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE,
      serviceMtlsMode: config.FEDERIS_SERVICE_MTLS_MODE,
      serviceMtlsBundleSource: config.FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE,
      meshAuthorizationPolicyMode: config.FEDERIS_MESH_AUTHORIZATION_POLICY_MODE,
      ...(config.FEDERIS_WORKLOAD_SPIFFE_ID
        ? { spiffeId: config.FEDERIS_WORKLOAD_SPIFFE_ID }
        : {}),
      ...(config.FEDERIS_WORKLOAD_TRUST_DOMAIN
        ? { trustDomain: config.FEDERIS_WORKLOAD_TRUST_DOMAIN }
        : {}),
      ...(workloadApiSocketPath ? { workloadApiSocketPath } : {}),
      workloadApiSocketAvailable,
      workloadApiSvidLifecycleVerified,
      workloadApiSvidRotationStatus,
      identityConfigured,
      mtlsConfigured,
      identityBoundAuthorization,
      liveCertificateVerified,
      certificate: {
        present: true,
        parseable: true,
        subject: certificate.subject,
        issuer: certificate.issuer,
        validFrom: new Date(validFromMs).toISOString(),
        validTo: new Date(validToMs).toISOString(),
        ageSeconds,
        expiresInSeconds,
        spiffeUris,
        matchesConfiguredIdentity,
        rotationStatus: expired ? "expired" : expiring ? "expiring" : "valid"
      },
      reasons
    };
  } catch {
    reasons.push(
      "Mounted service certificate is present but cannot be parsed."
    );

    return {
      status: trustControlsConfigured ? "Degraded" : "Configured",
      workloadIdentityMode: config.FEDERIS_WORKLOAD_IDENTITY_MODE,
      workloadIdentityDocumentSource:
        config.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE,
      serviceMtlsMode: config.FEDERIS_SERVICE_MTLS_MODE,
      serviceMtlsBundleSource: config.FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE,
      meshAuthorizationPolicyMode: config.FEDERIS_MESH_AUTHORIZATION_POLICY_MODE,
      ...(config.FEDERIS_WORKLOAD_SPIFFE_ID
        ? { spiffeId: config.FEDERIS_WORKLOAD_SPIFFE_ID }
        : {}),
      ...(config.FEDERIS_WORKLOAD_TRUST_DOMAIN
        ? { trustDomain: config.FEDERIS_WORKLOAD_TRUST_DOMAIN }
        : {}),
      ...(workloadApiSocketPath ? { workloadApiSocketPath } : {}),
      workloadApiSocketAvailable,
      workloadApiSvidLifecycleVerified: false,
      workloadApiSvidRotationStatus: "unparseable",
      identityConfigured,
      mtlsConfigured,
      identityBoundAuthorization,
      liveCertificateVerified: false,
      certificate: {
        present: true,
        parseable: false,
        spiffeUris: [],
        matchesConfiguredIdentity: false,
        rotationStatus: "unparseable"
      },
      reasons
    };
  }
};
