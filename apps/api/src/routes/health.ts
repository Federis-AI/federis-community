import type { FastifyPluginAsync } from "fastify";

import { describeServiceTrustPosture } from "../infrastructure/service-trust.js";

export const healthRoutes: FastifyPluginAsync = async (app) => {
  const buildHealthPayload = (status: "ok" | "ready") => {
    const auditVault = app.platform.auditVault.describePosture();
    const serviceTrust = describeServiceTrustPosture(app.config);

    return {
      productName: "Federis AI",
      status,
      checks: {
        bootstrapLoaded: app.platform.bootstrap.documents.length > 0,
        providersConfigured: app.platform.bootstrap.providers.length > 0,
        retrievalFabricIndexed:
          app.platform.bootstrap.retrievalFabric.indexedDocuments > 0,
        auditDurable: auditVault.durable,
        auditAnchored: auditVault.anchored,
        auditSigned: auditVault.signed,
        auditMirrored: auditVault.mirrored,
        workloadIdentityReady: serviceTrust.identityConfigured,
        spireWorkloadApiSocketAvailable:
          serviceTrust.workloadApiSocketAvailable,
        spireWorkloadApiSvidLifecycleVerified:
          serviceTrust.workloadApiSvidLifecycleVerified,
        serviceMtlsStrict: app.config.FEDERIS_SERVICE_MTLS_MODE === "strict",
        mountedSecretProvider:
          app.config.FEDERIS_SECRET_PROVIDER_MODE === "mounted",
        identityBoundMeshAuthorization: serviceTrust.identityBoundAuthorization,
        liveServiceCertificateVerified: serviceTrust.liveCertificateVerified
      },
      serviceTrust
    };
  };

  app.get("/health", async () => buildHealthPayload("ok"));
  app.get("/health/live", async () => buildHealthPayload("ok"));
  app.get("/health/ready", async () => buildHealthPayload("ready"));
};
