import {
  type AuditEvent,
  type ClaimReadinessItem,
  ControlCenterSnapshotSchema,
  type CountBreakdownItem,
  type DashboardHealthStatus,
  type Region,
  type RegionCoverageSummary
} from "@federis/contracts";
import type { FastifyPluginAsync } from "fastify";

import {
  isPrivateNetworkUrl,
  parsePrivateHostSuffixes
} from "../infrastructure/config.js";
import { buildObservabilityCorrelation } from "../infrastructure/observability-correlation.js";
import { describeServiceTrustPosture } from "../infrastructure/service-trust.js";
import { requireRoles } from "./access-control.js";

const toCountBreakdown = <T extends string>(
  values: readonly T[]
): CountBreakdownItem[] =>
  [...new Set(values)].map((label) => ({
    label,
    count: values.filter((value) => value === label).length
  }));

const getString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const deriveOperationalCounters = (
  events: readonly AuditEvent[],
  counters: Record<string, number | undefined>
) => {
  const requestIds = new Set<string>();
  const answeredIds = new Set<string>();
  const deniedIds = new Set<string>();
  const refusedIds = new Set<string>();
  let guardrailInterventionsTotal = 0;

  for (const event of events) {
    if (event.type === "request_received") {
      requestIds.add(event.requestId);
    }

    if (event.type === "request_denied") {
      deniedIds.add(event.requestId);
    }

    if (event.type === "response_delivered") {
      const finalStatus = getString(event.detail.finalStatus);
      if (finalStatus === "ANSWERED") answeredIds.add(event.requestId);
      if (finalStatus === "DENIED") deniedIds.add(event.requestId);
      if (finalStatus === "REFUSED") refusedIds.add(event.requestId);
    }

    if (event.type === "guardrail_decided") {
      const action = getString(event.detail.action);
      if (action && action !== "ALLOW") {
        guardrailInterventionsTotal += 1;
      }
    }
  }

  const answered = answeredIds.size || counters.responses_answered_total || 0;
  const denied = deniedIds.size || counters.responses_denied_total || 0;
  const refused = refusedIds.size || counters.responses_refused_total || 0;
  const guardrails = guardrailInterventionsTotal || counters.guardrail_interventions_total || 0;
  const computedTotal = answered + denied + refused + guardrails;
  const reportedTotal = requestIds.size || counters.requests_total || 0;

  return {
    requestsTotal: Math.max(computedTotal, reportedTotal),
    answeredTotal: answered,
    deniedTotal: denied,
    refusedTotal: refused,
    guardrailInterventionsTotal: guardrails,
    rateLimitRejectionsTotal: counters.rate_limit_rejections_total || 0
  };
};

export const controlCenterRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/api/control-center",
    {
      preHandler: requireRoles(
        ["DEVOPS", "PLATFORM_ADMIN", "AUDITOR"],
        "control-center"
      )
    },
    async () => {
      const bootstrap = app.platform.bootstrap;
      const retrievalDocuments = await Promise.resolve(
        app.platform.retrievalProvider.listDocuments()
      )
        .catch((error: unknown) => {
          app.log.warn(
            { error },
            "Control center could not list documents from the retrieval integration."
          );
          return [];
        });
      const directoryUsers = app.platform.queryService.listUsers();
      const modelCatalog = await app.platform.adminRegistry.getModelCatalog();
      const supportedRegions = [
        ...new Set(retrievalDocuments.map((document) => document.region))
      ];
      const metrics = app.platform.metricsRegistry.snapshot();
      const events = app.platform.auditVault.listAll();
      const operationalCounters = deriveOperationalCounters(
        events,
        metrics.counters
      );
      const verification = app.platform.auditVault.verifyIntegrity(events);
      const auditVault = app.platform.auditVault.describePosture();
      const observability = buildObservabilityCorrelation(app.config, {
        events: events.slice(-8)
      });
      const serviceTrust = describeServiceTrustPosture(app.config);

      const providers = bootstrap.providers.map((provider) => {
        const state = metrics.circuitState[provider.id] ?? "UNKNOWN";

        return {
          ...provider,
          state,
          // UNKNOWN means no requests yet (clean start) — not a circuit failure
          degraded: state === "OPEN"
        };
      });

      // What an administrator registered (Inference Providers page).
      const RUNTIME_ENGINE_TYPES: Record<string, string> = { vllm: "vLLM engine", triton: "Triton engine", ollama: "Ollama engine" };
      const registeredProviders = (await app.platform.adminRegistry.getOperations()).llmProviderProfiles.map((profile) => ({
        id: profile.id,
        label: profile.label,
        type: (profile.runtimeEngine && RUNTIME_ENGINE_TYPES[profile.runtimeEngine]) ?? profile.providerType.replace(/_/gu, " "),
        status: profile.status,
        modelCount: profile.modelIds.length
      }));

      const degradedProviders = providers.filter(
        (provider) => provider.degraded
      );
      // Retrieval is ready when its engine is up (the same probe as System
      // Status), not when it holds documents: a deployment may connect data
      // connectors and never upload a document. Whether the index has
      // content is a separate question (retrievalPopulated, below).
      const retrievalReady = app.serviceHealth.isAvailable("retrievalEngine");
      const retrievalPopulated = retrievalDocuments.length > 0;
      const providersReady = bootstrap.providers.length > 0;
      const serviceTrustReady =
        serviceTrust.liveCertificateVerified &&
        (serviceTrust.workloadIdentityDocumentSource !== "workload-api" ||
          serviceTrust.workloadApiSvidLifecycleVerified);
      const secureBootstrap =
        app.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo"
          ? retrievalReady && providersReady
          : serviceTrustReady && providersReady;
      const alerts = [
        ...(!verification.verified
          ? [
              {
                id: "audit_integrity",
                severity: "CRITICAL" as const,
                summary:
                  "Audit chain verification failed. Freeze response trust review until integrity is re-established."
              }
            ]
          : []),
        ...(auditVault.durable
          ? []
          : [
              {
                id: "audit_durability",
                severity: "WARNING" as const,
                summary:
                  "Audit vault is not running in durable mode. Local-demo memory retention is active."
              }
            ]),
        // Audit signing/mirroring warnings only apply to sovereign production profiles
        ...(auditVault.signatureMode !== "disabled" || !auditVault.durable ||
            app.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo"
          ? []
          : [
              {
                id: "audit_signature",
                severity: "WARNING" as const,
                summary:
                  "Audit anchors are not cryptographically signed. Sovereign-grade audit posture is incomplete."
              }
            ]),
        ...(auditVault.mirrorMode !== "disabled" || !auditVault.durable ||
            app.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo"
          ? []
          : [
              {
                id: "audit_mirror",
                severity: "WARNING" as const,
                summary:
                  "Audit anchors are not mirrored to a secondary append-only sink. Dual-record chain-of-custody is incomplete."
              }
            ]),
        ...(degradedProviders.length > 0
          ? [
              {
                id: "provider_degraded",
                severity: "WARNING" as const,
                summary: `${degradedProviders.length} inference provider lane(s) are degraded or open-circuited.`
              }
            ]
          : []),
        ...((metrics.counters.rate_limit_rejections_total ?? 0) > 0
          ? [
              {
                id: "rate_limit_pressure",
                severity: "WARNING" as const,
                summary:
                  "Rate-limit rejections have been observed on the sovereign query lane."
              }
            ]
          : []),
        ...((metrics.counters.responses_refused_total ?? 0) > 0
          ? [
              {
                id: "refusal_pressure",
                severity: "INFO" as const,
                summary:
                  "Recent refusal volume is non-zero. Review evidence coverage and unsupported-claim pressure."
              }
            ]
          : [])
      ];
      const privateHostSuffixes = parsePrivateHostSuffixes(
        app.config.FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES
      );
      const privateNetworkOnly =
        (app.config.FEDERIS_POLICY_ENGINE_MODE !== "opa" ||
          isPrivateNetworkUrl(
            app.config.FEDERIS_OPA_URL,
            privateHostSuffixes
          )) &&
        (app.config.FEDERIS_AUTH_MODE !== "keycloak" ||
          (isPrivateNetworkUrl(
            app.config.FEDERIS_KEYCLOAK_JWKS_URL,
            privateHostSuffixes
          ) &&
            (app.config.FEDERIS_KEYCLOAK_ISSUER
              ? isPrivateNetworkUrl(
                  app.config.FEDERIS_KEYCLOAK_ISSUER,
                  privateHostSuffixes
                )
              : true))) &&
        (app.config.FEDERIS_LLM_OBSERVABILITY_MODE !== "otlp" ||
          (app.config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT
            ? isPrivateNetworkUrl(
                app.config.FEDERIS_LLM_OBSERVABILITY_ENDPOINT,
                privateHostSuffixes
              )
            : false));
      const deployment = {
        profile: app.config.FEDERIS_DEPLOYMENT_PROFILE,
        privateNetworkOnly,
        sovereignReady:
          app.config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo" &&
          privateNetworkOnly &&
          app.config.FEDERIS_AUTH_MODE === "keycloak" &&
          app.config.FEDERIS_POLICY_ENGINE_MODE === "opa" &&
          app.config.FEDERIS_SECRET_PROVIDER_MODE === "mounted" &&
          app.config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE === "mounted" &&
          app.config.FEDERIS_WORKLOAD_IDENTITY_MODE === "spiffe" &&
          app.config.FEDERIS_SERVICE_MTLS_MODE === "strict" &&
          app.config.FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE !== "absent" &&
          app.config.FEDERIS_MESH_AUTHORIZATION_POLICY_MODE === "identity-bound" &&
          (app.config.FEDERIS_DEPLOYMENT_PROFILE === "air-gapped"
            ? app.config.FEDERIS_LLM_OBSERVABILITY_MODE === "disabled"
            : true)
      };
      const integrations = {
        authMode: app.config.FEDERIS_AUTH_MODE,
        policyEngineMode: app.config.FEDERIS_POLICY_ENGINE_MODE,
        llmObservabilityMode: app.config.FEDERIS_LLM_OBSERVABILITY_MODE,
        secretProviderMode: app.config.FEDERIS_SECRET_PROVIDER_MODE,
        workloadIdentityMode: app.config.FEDERIS_WORKLOAD_IDENTITY_MODE,
        workloadIdentityDocumentSource:
          app.config.FEDERIS_WORKLOAD_IDENTITY_DOCUMENT_SOURCE,
        serviceMtlsMode: app.config.FEDERIS_SERVICE_MTLS_MODE,
        serviceMtlsBundleSource: app.config.FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE,
        meshAuthorizationPolicyMode:
          app.config.FEDERIS_MESH_AUTHORIZATION_POLICY_MODE,
        auditSigningKeySource:
          app.config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE,
        runtimeStatus:
          app.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo"
            ? ("Demo" as const)
            : serviceTrust.status,
        runtimeStatusReasons:
          app.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo"
            ? [
                "Local demo mode is active; production integrations may be represented by mock, in-memory, or file-backed adapters."
              ]
            : serviceTrust.reasons.length > 0
              ? serviceTrust.reasons
              : [
                  "Production integration configuration and live service trust checks are verified."
                ],
        ...(app.config.FEDERIS_WORKLOAD_SPIFFE_ID
          ? { workloadSpiffeId: app.config.FEDERIS_WORKLOAD_SPIFFE_ID }
          : {}),
        ...(app.config.FEDERIS_WORKLOAD_TRUST_DOMAIN
          ? { workloadTrustDomain: app.config.FEDERIS_WORKLOAD_TRUST_DOMAIN }
          : {}),
        ...(app.config.FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH
          ? {
              spireWorkloadApiSocketPath:
                app.config.FEDERIS_SPIRE_WORKLOAD_API_SOCKET_PATH
            }
          : {}),
        spireWorkloadApiSocketAvailable:
          serviceTrust.workloadApiSocketAvailable,
        spireWorkloadApiSvidLifecycleVerified:
          serviceTrust.workloadApiSvidLifecycleVerified,
        spireWorkloadApiSvidRotationStatus:
          serviceTrust.workloadApiSvidRotationStatus,
        authEnforced: app.config.FEDERIS_AUTH_MODE === "keycloak",
        externalPolicyRuntime: app.config.FEDERIS_POLICY_ENGINE_MODE === "opa",
        llmTraceExportEnabled:
          app.config.FEDERIS_LLM_OBSERVABILITY_MODE === "otlp",
        productionSecretsConstrained:
          app.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo"
            ? true
            : app.config.FEDERIS_SECRET_PROVIDER_MODE === "mounted" &&
              app.config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE === "mounted",
        serviceTrustReady:
          app.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo"
            ? false
            : serviceTrustReady,
        configuredForProduction:
          app.config.FEDERIS_AUTH_MODE === "keycloak" &&
          app.config.FEDERIS_POLICY_ENGINE_MODE === "opa" &&
          deployment.sovereignReady &&
          auditVault.durable &&
          auditVault.signatureMode === "hmac-sha256" &&
          auditVault.mirrorMode === "file" &&
          (app.config.FEDERIS_DEPLOYMENT_PROFILE === "local-demo" ||
            (app.config.FEDERIS_SECRET_PROVIDER_MODE === "mounted" &&
              app.config.FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE === "mounted" &&
              app.config.FEDERIS_WORKLOAD_IDENTITY_MODE === "spiffe" &&
              app.config.FEDERIS_SERVICE_MTLS_MODE === "strict" &&
              app.config.FEDERIS_SERVICE_MTLS_BUNDLE_SOURCE !== "absent" &&
              app.config.FEDERIS_MESH_AUTHORIZATION_POLICY_MODE ===
                "identity-bound" &&
              serviceTrustReady)) &&
          (app.config.FEDERIS_DEPLOYMENT_PROFILE === "air-gapped"
            ? app.config.FEDERIS_LLM_OBSERVABILITY_MODE === "disabled"
            : true)
      };

      if (
        app.config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo" &&
        !integrations.productionSecretsConstrained
      ) {
        alerts.push({
          id: "secret_handling",
          severity: "WARNING" as const,
          summary:
            "Sovereign runtime secrets are not constrained to mounted-file delivery."
        });
      }

      if (
        app.config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo" &&
        !integrations.serviceTrustReady
      ) {
        alerts.push({
          id: "service_trust",
          severity: "WARNING" as const,
          summary:
            "Workload identity or strict service mTLS posture is incomplete for this sovereign runtime."
        });
      }

      const claimDrafts: ClaimReadinessItem[] = [
        {
          id: "sovereign_boundaries",
          title: "Sovereign Boundary Enforcement",
          status: retrievalPopulated ? "READY" : "PARTIAL",
          summary:
            "Requests are constrained by policy and sovereignty lanes before retrieval and inference.",
          evidence: [
            "Policy decisions enforce region, classification, and model constraints.",
            "Sovereignty decisions expose allowed and blocked regions plus blocked source pools.",
            `Retrieval integration currently exposes ${retrievalDocuments.length} classified documents across ${supportedRegions.length} regions.`
          ],
          gaps: retrievalPopulated
            ? []
            : [
                "Retrieval index must be populated before this claim is demo-safe."
              ]
        },
        {
          id: "authority_limited_ai",
          title: "Authority-Limited AI",
          status: integrations.authEnforced ? "READY" : "PARTIAL",
          summary:
            "Federis AI constrains model access and answer generation to the caller's evaluated authority envelope.",
          evidence: [
            "Control-plane policy decisions enforce model entitlements and clearance ceilings.",
            "Guardrails can reject prompt-injection and unsafe misuse attempts before inference."
          ],
          gaps: integrations.authEnforced
            ? []
            : [
                "Authentication boundary is still disabled in this runtime, so authority currently depends on the trusted operator-console user selector."
              ]
        },
        {
          id: "guarded_generation",
          title: "Guarded Generation and Refusal",
          status: "READY",
          summary:
            "Prompt injection, sensitive input, unsupported claims, and low-evidence outputs can be modified, refused, or rejected.",
          evidence: [
            "Pre-processing guardrails mask sensitive tokens and reject prompt-bypass attempts.",
            "Post-processing guardrails and hallucination checks can refuse unsupported responses.",
            "Guardrail intervention counts and refusal pressure are visible in the control center."
          ],
          gaps: []
        },
        {
          id: "traceability_explainability",
          title: "Traceability and Explainability",
          status: verification.verified ? "READY" : "PARTIAL",
          summary:
            "Every request produces a trace, source-linked citations, and an auditable decision path.",
          evidence: [
            "Trace IDs flow through policy, sovereignty, retrieval, inference, guardrails, and audit events.",
            "Query responses include citations and explainability records tied to retrieved sources.",
            `Audit vault verification currently reports ${verification.eventCount} chained event(s) with ${auditVault.mode} storage.`
          ],
          gaps: verification.verified
            ? []
            : [
                "Audit integrity must verify cleanly before traceability claims should be used externally."
              ]
        },
        {
          id: "immutable_audit",
          title: "Immutable Audit Semantics",
          status:
            auditVault.durable &&
            auditVault.anchored &&
            auditVault.signed &&
            verification.verified
              ? "READY"
              : "PARTIAL",
          summary:
            "The platform seals each audit event into a tamper-evident append-only chain, persists anchored logs on disk, and can cryptographically sign anchor manifests for sovereign deployments.",
          evidence: [
            "Each audit event is sealed with a previous-hash link and chain verification logic.",
            `Audit vault mode is ${auditVault.mode} with anchor type ${auditVault.anchorType}, signature mode ${auditVault.signatureMode}, and mirror mode ${auditVault.mirrorMode}.`,
            "Control center surfaces the live chain head hash, integrity status, and storage posture."
          ],
          gaps: [
            ...(!auditVault.durable
              ? [
                  "Switch to filesystem audit mode for durable append-only retention."
                ]
              : []),
            ...(!auditVault.anchored
              ? ["Audit manifest anchors have not been established yet."]
              : []),
            ...(!auditVault.signed
              ? ["Audit manifest anchors are not yet cryptographically signed."]
              : []),
            ...(!auditVault.mirrored
              ? [
                  "Audit manifest anchors are not yet mirrored to a secondary append-only sink."
                ]
              : [])
          ]
        },
        {
          id: "air_gapped_posture",
          title: "Air-Gapped Deployment Posture",
          status:
            deployment.profile === "air-gapped" && deployment.sovereignReady
              ? "READY"
              : "PARTIAL",
          summary:
            "Federis AI can enforce an air-gapped-style deployment profile and fail startup when prohibited egress is configured.",
          evidence: [
            `Current deployment profile: ${deployment.profile}.`,
            "Startup validation now blocks non-private sovereign endpoints for air-gapped and on-prem profiles.",
            "LLM observability export is disabled by requirement in the air-gapped profile."
          ],
          gaps:
            deployment.profile === "air-gapped" && deployment.sovereignReady
              ? []
              : [
                  "The runtime is not currently operating in the air-gapped profile, so this claim is configuration-ready rather than active."
                ]
        },
        {
          id: "on_prem_posture",
          title: "On-Prem Sovereign Deployment Posture",
          status:
            (deployment.profile === "on-prem" ||
              deployment.profile === "air-gapped") &&
            deployment.privateNetworkOnly
              ? "READY"
              : "PARTIAL",
          summary:
            "The platform now tracks sovereign deployment posture and validates private-network integration boundaries for on-prem operation.",
          evidence: [
            "Deployment profile is part of the runtime configuration and control-center posture.",
            "Private-network validation covers OPA, Keycloak, and the configured observability endpoint when sovereign profiles are selected.",
            "Docker and local stack assets remain available for controlled installation paths.",
            `Audit vault storage posture is ${auditVault.mode}.`
          ],
          gaps:
            (deployment.profile === "on-prem" ||
              deployment.profile === "air-gapped") &&
            deployment.privateNetworkOnly
              ? []
              : [
                  "The runtime is not currently configured as on-prem sovereign, or some enabled integrations are not pinned to private-network endpoints."
                ]
        },
        {
          id: "deployment_roadmap",
          title: "Phased Deployment Roadmap",
          status: "READY",
          summary:
            "The repository includes staged architecture, BDD scenarios, ADRs, and operational docs that support a phased rollout narrative.",
          evidence: [
            "Stage 0 through Stage 9 are documented in ADRs and BDD features.",
            "Runbook, incident playbook, and reference-stack docs support transition from prototype to sovereign deployment."
          ],
          gaps: []
        }
      ];

      if (!integrations.configuredForProduction &&
          app.config.FEDERIS_DEPLOYMENT_PROFILE !== "local-demo") {
        alerts.push({
          id: "production_integrations_incomplete",
          severity: "INFO" as const,
          summary:
            "One or more production integrations are still running in local or disabled mode."
        });
      }

      let overallStatus: DashboardHealthStatus = "HEALTHY";
      if (
        !secureBootstrap ||
        !retrievalReady ||
        !providersReady ||
        !verification.verified
      ) {
        overallStatus = "ATTENTION";
      } else if (alerts.some((alert) => alert.severity === "WARNING")) {
        overallStatus = "DEGRADED";
      }

      const regionalCoverage: RegionCoverageSummary[] = supportedRegions.map(
        (region) => ({
          region: region as Region,
          documentCount: retrievalDocuments.filter(
            (document) => document.region === region
          ).length,
          operatorCount: directoryUsers.filter(
            (user) =>
              user.region === region ||
              user.assignedRegions.includes(region as Region)
          ).length
        })
      );

      const timings = metrics.timingsMs;
      const slowestStageEntry = Object.entries(timings).sort(
        (left, right) => right[1] - left[1]
      )[0];

      return ControlCenterSnapshotSchema.parse({
        productName: "Federis AI",
        generatedAt: new Date().toISOString(),
        posture: {
          overallStatus,
          secureBootstrap,
          retrievalReady,
          providersReady,
          auditIntegrityVerified: verification.verified,
          chainHeadHash: verification.chainHeadHash,
          activeAlerts: alerts
        },
        operations: {
          requestsTotal: operationalCounters.requestsTotal,
          answeredTotal: operationalCounters.answeredTotal,
          deniedTotal: operationalCounters.deniedTotal,
          refusedTotal: operationalCounters.refusedTotal,
          guardrailInterventionsTotal:
            operationalCounters.guardrailInterventionsTotal,
          auditEventsTotal: verification.eventCount,
          rateLimitRejectionsTotal:
            operationalCounters.rateLimitRejectionsTotal
        },
        performance: {
          timingsMs: timings,
          slowestStage: slowestStageEntry
            ? {
                name: slowestStageEntry[0],
                durationMs: slowestStageEntry[1]
              }
            : null
        },
        deployment,
        auditVault,
        observability,
        serviceTrust,
        integrations,
        // A claim with open gaps isn't ready, whatever its own checks say.
        claimReadiness: claimDrafts.map((claim) => (claim.status === "READY" && claim.gaps.length > 0 ? { ...claim, status: "PARTIAL" as const } : claim)),
        providers,
        registeredProviders,
        regionalCoverage,
        classificationCoverage: toCountBreakdown(
          retrievalDocuments.map((document) => document.classification)
        ),
        userRoleCoverage: toCountBreakdown(
          directoryUsers.map((user) => user.role)
        ),
        policySeverityCoverage: toCountBreakdown(
          bootstrap.policies.map((policy) => policy.severity)
        ),
        modelCoverage: modelCatalog.models.map((model) => ({
          label: model.id,
          count: directoryUsers.filter((user) =>
            user.allowedModels.includes(model.id)
          ).length
        })),
        recentAuditEvents: events
          .slice(-8)
          .reverse()
          .map((event) => ({
            id: event.id,
            requestId: event.requestId,
            traceId: event.traceId,
            type: event.type,
            summary: event.summary,
            occurredAt: event.occurredAt
          }))
      });
    }
  );
};
