import {
  AuditExportQuerySchema,
  AuditExportResponseSchema,
  AuditEventFiltersSchema,
  AuditLogResponseSchema
} from "@federis/contracts";
import type {
  AuditEvent,
  AuditEventFilters,
  AuditVaultPosture
} from "@federis/contracts";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { createHash } from "node:crypto";
import { z } from "zod/v3";

import type { UserDirectory } from "../domain/ports.js";
import { buildObservabilityCorrelation } from "../infrastructure/observability-correlation.js";
import { isLocalAuthBypassAllowed, requireRoles } from "./access-control.js";
import { installationTenant, tenancyFromConfig } from "../infrastructure/organization-tenant.js";


// Every event recorded before tenant scoping existed has no tenantId at
// all — under strict per-tenant scoping that makes the entire pre-fix
// audit history (thousands of policy/guardrail/governance events) invisible
// to everyone, since an undefined tenantId can never equal any tenant's
// filter. Rewriting those old entries to backfill tenantId isn't an option
// — this is a cryptographic hash chain (verifyAuditChain), and editing a
// past event's content would break every hash after it. Per explicit
// decision: PLATFORM_ADMIN gets a narrow carve-out to still see that
// legacy, untagged history (plus their own tenant's tagged events) —
// every other role stays strictly scoped to their own tenant's tagged
// events only, with no visibility into the untagged legacy data.
const PLATFORM_ADMIN_ROLE_ALIASES = new Set(["PLATFORM_ADMIN", "POLICY_ADMIN", "ADMIN"]);

export const isPlatformAdminPrincipal = (roles: string[] | undefined): boolean =>
  (roles ?? []).some((role) =>
    PLATFORM_ADMIN_ROLE_ALIASES.has(role.trim().replaceAll("-", "_").toUpperCase())
  );

export const visibleToCaller = (
  event: AuditEvent,
  callerTenantId: string,
  callerIsPlatformAdmin: boolean
): boolean =>
  callerIsPlatformAdmin
    ? !event.tenantId || event.tenantId === callerTenantId
    : event.tenantId === callerTenantId;

// The tenant whose events the caller may read: the verified principal's, else
// the installation's. A local demo with sign-in disabled has no verified
// principal, and its requests run — and are audited — in the tenant of the
// demo user they name; naming that user here (x-federis-user-id, as on the
// OpenAI-compatible routes) reads that tenant's events. Anywhere else the
// header is ignored: it is not a credential.
const auditCallerTenant = (request: FastifyRequest): string => {
  if (request.authPrincipal?.tenantId) return request.authPrincipal.tenantId;
  const { config, platform } = request.server;
  if (isLocalAuthBypassAllowed(request) && tenancyFromConfig(config).mode === "demo") {
    const header = request.headers["x-federis-user-id"];
    const userId = (Array.isArray(header) ? header[0] : header)?.trim();
    const demoTenantId = userId ? platform.userDirectory.getUserById(userId)?.tenantId : undefined;
    if (demoTenantId) return demoTenantId;
  }
  return installationTenant(config);
};

type JsonRecord = Record<string, unknown>;

const AuditProofQuerySchema = AuditEventFiltersSchema.extend({
  eventId: z.string().optional()
});

type AuditProofQuery = z.infer<typeof AuditProofQuerySchema>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asRecord = (value: unknown): JsonRecord =>
  isRecord(value) ? value : {};

const asRecordArray = (value: unknown): JsonRecord[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

const asString = (value: unknown, fallback = ""): string =>
  typeof value === "string" && value.trim() ? value : fallback;

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const compactStrings = (values: unknown[]): string[] =>
  Array.from(
    new Set(
      values
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean)
    )
  );

const hashPayload = (payload: unknown): string =>
  createHash("sha256").update(JSON.stringify(payload)).digest("hex");

// `sequence` is assigned from each writer's own in-memory event count at
// append time (see FileSystemAuditVault.append) — durable and monotonic
// *within one process's lifetime*, but this deployment has multiple
// writers appending to the same shared vault file (the API pod across
// every redeploy, plus the separate federis-cloud-fabric-reconciler
// process) with no coordination between their counters. Verified live:
// two events roughly 20 minutes apart carried sequence 12 and 2983 —
// sorting by sequence here produced garbage "newest first" order that
// buried genuinely recent chat activity behind a completely unrelated
// pod's event batch. `occurredAt` is a real wall-clock timestamp every
// writer sets independently, so it stays correct regardless of which
// process appended which event or when it restarted.
const byOccurredAtDesc = (left: AuditEvent, right: AuditEvent): number =>
  new Date(right.occurredAt).getTime() - new Date(left.occurredAt).getTime();

const pickLatestTraceId = (events: AuditEvent[]): string | undefined =>
  [...events]
    .sort(byOccurredAtDesc)
    .find((event) => event.traceId)?.traceId;

const getScopeEvents = (
  events: AuditEvent[],
  query: AuditProofQuery
): { events: AuditEvent[]; filters: AuditEventFilters; scope: string } => {
  const { eventId, ...filters } = query;
  const matchedEvent = eventId
    ? events.find((event) => event.id === eventId)
    : undefined;

  if (matchedEvent) {
    const eventScopeEvents = events.filter((event) =>
      matchedEvent.traceId
        ? event.traceId === matchedEvent.traceId
        : event.requestId === matchedEvent.requestId
    );

    return {
      events: eventScopeEvents.sort((left, right) => left.sequence - right.sequence),
      filters: {
        ...(matchedEvent.traceId ? { traceId: matchedEvent.traceId } : {}),
        ...(matchedEvent.requestId ? { requestId: matchedEvent.requestId } : {}),
        ...(matchedEvent.actorUserId ? { userId: matchedEvent.actorUserId } : {})
      },
      scope: matchedEvent.traceId ? "event-trace" : "event-request"
    };
  }

  const hasFilter = Object.values(filters).some(Boolean);
  const filtered = hasFilter
    ? events.filter((event) => {
        if (filters.requestId && event.requestId !== filters.requestId) return false;
        if (filters.traceId && event.traceId !== filters.traceId) return false;
        if (filters.userId && event.actorUserId !== filters.userId) return false;
        if (filters.tenantId && event.tenantId !== filters.tenantId) return false;
        if (filters.policyOutcome) {
          const decision = asRecord(event.detail.policyDecision ?? event.detail);
          if (decision.outcome !== filters.policyOutcome) return false;
        }
        if (filters.region) {
          const detail = asRecord(event.detail);
          const requestContext = asRecord(detail.requestContext);
          const resource = asRecord(requestContext.resource);
          const retrieval = asRecord(detail.retrieval ?? detail);
          const regions = [
            resource.targetRegion,
            detail.targetRegion,
            ...(
              Array.isArray(retrieval.searchedRegions)
                ? retrieval.searchedRegions
                : []
            )
          ];
          if (!regions.includes(filters.region)) return false;
        }
        if (filters.interventionType) {
          const serialized = JSON.stringify(event.detail);
          if (!serialized.includes(filters.interventionType)) return false;
        }
        return true;
      })
    : events;

  if (filters.traceId) {
    return {
      events: filtered.sort((left, right) => left.sequence - right.sequence),
      filters,
      scope: "trace"
    };
  }

  if (filters.requestId) {
    return {
      events: filtered.sort((left, right) => left.sequence - right.sequence),
      filters,
      scope: "request"
    };
  }

  if (hasFilter) {
    return {
      events: filtered.sort((left, right) => left.sequence - right.sequence),
      filters,
      scope: "filtered-vault"
    };
  }

  const traceId = pickLatestTraceId(filtered);
  const latestTraceEvents = traceId
    ? events.filter((event) => event.traceId === traceId)
    : filtered.slice(-25);

  return {
    events: latestTraceEvents.sort((left, right) => left.sequence - right.sequence),
    filters: traceId ? { traceId } : {},
    scope: traceId ? "latest-trace" : "latest-vault-window"
  };
};

// An actorUserId only names a real, accountable human when it resolves to a
// record in the user directory. Background/system-originated events (e.g.
// scheduler, reconciler, or other non-interactive writers) stamp an
// actorUserId that has no directory entry — for those we deliberately do
// NOT fabricate or guess a name; we surface only the raw id, exactly as
// today, so the consolidated record never implies human involvement where
// there was none. This is the single resolution point reused by every
// place below that needs an actor's display name.
export const resolveActor = (
  actorUserId: string | undefined,
  userDirectory: UserDirectory | undefined
): { actorUserId: string; actorName: string | null; isHumanActor: boolean } => {
  const id = actorUserId ?? "unknown";
  const user = id !== "unknown" ? userDirectory?.getUserById(id) : undefined;
  return {
    actorUserId: id,
    actorName: user?.displayName ?? null,
    isHumanActor: Boolean(user)
  };
};

const extractIdentity = (events: AuditEvent[], userDirectory: UserDirectory | undefined) => {
  const requestEvent = events.find((event) => event.type === "request_received") ?? events[0];
  const requestContext = asRecord(requestEvent?.detail.requestContext);
  const subject = asRecord(requestContext.subject);
  const resource = asRecord(requestContext.resource);
  const actor = resolveActor(requestEvent?.actorUserId, userDirectory);
  return {
    actorUserId: actor.actorUserId,
    actorName: actor.actorName,
    isHumanActor: actor.isHumanActor,
    userId: asString(subject.userId, requestEvent?.actorUserId ?? "unknown"),
    roleId: asString(subject.roleId, "unknown"),
    tenantId: asString(resource.tenantId, "unknown"),
    workspaceId: asString(resource.workspaceId, "unknown"),
    department: asString(subject.department, "unknown"),
    clearance: asString(subject.clearance, "unknown"),
    requestId: requestEvent?.requestId ?? events[0]?.requestId ?? "",
    traceId: requestEvent?.traceId ?? events[0]?.traceId ?? ""
  };
};

const extractPolicyEvidence = (events: AuditEvent[]) =>
  events
    .filter((event) => event.type === "policy_evaluated" || event.type === "final_policy_evaluated")
    .map((event) => {
      const detail = asRecord(event.detail);
      return {
        eventId: event.id,
        eventType: event.type,
        occurredAt: event.occurredAt,
        outcome: asString(detail.outcome, "UNKNOWN"),
        reason: asString(detail.reason, event.summary),
        appliedPolicyIds: compactStrings(Array.isArray(detail.appliedPolicyIds) ? detail.appliedPolicyIds : []),
        violatedConstraints: compactStrings(Array.isArray(detail.violatedConstraints) ? detail.violatedConstraints : []),
        ruleResults: asRecordArray(detail.ruleResults).map((rule) => ({
          policyId: asString(rule.policyId, "unknown-policy"),
          ruleId: asString(rule.ruleId, "unknown-rule"),
          outcome: asString(rule.outcome, "UNKNOWN"),
          message: asString(rule.message, "")
        }))
      };
    });

const extractPiiEvidence = (events: AuditEvent[]) => {
  const requestEvent = events.find((event) => event.type === "request_received");
  const question = asString(asRecord(requestEvent?.detail.requestContext).question);
  const tokens = compactStrings([
    ...question.match(/\[[A-Z0-9_]+\]/g) ?? [],
    ...events.flatMap((event) => {
      const detail = asRecord(event.detail);
      const preProcessing = asRecord(detail.preProcessing);
      const guardrail = asRecord(detail.guardrail);
      const guardrailPre = asRecord(guardrail.preProcessing);
      return [
        ...asRecordArray(preProcessing.interventions),
        ...asRecordArray(guardrailPre.interventions)
      ].flatMap((intervention) => [
        intervention.token,
        intervention.replacement,
        intervention.placeholder
      ]);
    })
  ]);
  const interventions = events
    .filter((event) => event.type === "guardrail_decided")
    .flatMap((event) => {
      const detail = asRecord(event.detail);
      const preProcessing = asRecord(detail.preProcessing);
      const guardrail = asRecord(detail.guardrail);
      const guardrailPre = asRecord(guardrail.preProcessing);
      return [
        ...asRecordArray(preProcessing.interventions),
        ...asRecordArray(guardrailPre.interventions)
      ].map((intervention) => ({
        type: asString(intervention.type, "PII_INTERVENTION"),
        action: asString(intervention.action, "MASK"),
        field: asString(intervention.field, "prompt"),
        token: asString(intervention.token ?? intervention.replacement ?? intervention.placeholder, "")
      }));
    });

  return {
    sanitizedPrompt: question,
    tokenCount: tokens.length,
    tokens,
    interventions
  };
};

const extractModelEvidence = (events: AuditEvent[]) => {
  const routing = asRecord(events.find((event) => event.type === "routing_decided")?.detail);
  const inference = asRecord(events.find((event) => event.type === "inference_executed")?.detail);
  return {
    routingMode: asString(routing.mode, "UNKNOWN"),
    selectedModel: asString(routing.selectedModel ?? inference.model, "unknown"),
    requestedModel: asString(routing.requestedModel, "unknown"),
    provider: asString(inference.provider, "unknown"),
    latencyMs: asNumber(inference.latencyMs) ?? 0,
    confidence: asNumber(inference.confidence) ?? 0,
    degraded: inference.degraded === true
  };
};

const extractRetrievalEvidence = (events: AuditEvent[]) => {
  const retrieval = asRecord(events.find((event) => event.type === "retrieval_executed")?.detail);
  const documents = asRecordArray(retrieval.documents);
  const citations = asRecordArray(retrieval.citations);
  return {
    query: asString(retrieval.query),
    evidenceScore: asNumber(retrieval.evidenceScore) ?? 0,
    searchedRegions: compactStrings(Array.isArray(retrieval.searchedRegions) ? retrieval.searchedRegions : []),
    retrievedDocumentCount: documents.length,
    chunks: (citations.length > 0 ? citations : documents).slice(0, 10).map((item, index) => ({
      rank: index + 1,
      documentId: asString(item.documentId ?? item.id, `document-${index + 1}`),
      title: asString(item.title, "Untitled governed document"),
      classification: asString(item.classification, "unknown"),
      region: asString(item.region, "unknown"),
      score: asNumber(item.score),
      excerpt: asString(item.excerpt ?? item.content, "")
    }))
  };
};

const extractGuardrailEvidence = (events: AuditEvent[]) =>
  events
    .filter((event) => event.type === "guardrail_decided")
    .map((event) => {
      const detail = asRecord(event.detail);
      return {
        eventId: event.id,
        occurredAt: event.occurredAt,
        action: asString(detail.action, "UNKNOWN"),
        reason: asString(detail.reason, event.summary),
        interventions: [
          ...asRecordArray(asRecord(detail.preProcessing).interventions),
          ...asRecordArray(asRecord(asRecord(detail.guardrail).preProcessing).interventions)
        ].map((intervention) => ({
          type: asString(intervention.type, "INTERVENTION"),
          action: asString(intervention.action, "APPLY")
        }))
      };
    });

const extractEventEvidence = (events: AuditEvent[], userDirectory: UserDirectory | undefined) =>
  events.map((event) => {
    const actor = resolveActor(event.actorUserId, userDirectory);
    return {
      id: event.id,
      requestId: event.requestId,
      traceId: event.traceId,
      sequence: event.sequence,
      type: event.type,
      actorUserId: actor.actorUserId,
      // Present only for events tied to a resolvable human user — see
      // resolveActor's comment. Absent (null), never guessed, for
      // system/background-originated events.
      actorName: actor.actorName,
      isHumanActor: actor.isHumanActor,
      occurredAt: event.occurredAt,
      summary: event.summary,
      workloadSpiffeId: event.workloadSpiffeId,
      identityIssuer: event.identityIssuer,
      integrity: event.integrity,
      detail: event.detail
    };
  });

const extractControlEvidence = (
  events: AuditEvent[],
  userDirectory: UserDirectory | undefined
) => {
  const typeCounts = events.reduce<Record<string, number>>((accumulator, event) => {
    accumulator[event.type] = (accumulator[event.type] ?? 0) + 1;
    return accumulator;
  }, {});
  const actors = compactStrings(events.map((event) => event.actorUserId));
  // Human-readable names for whichever of those actor ids are resolvable
  // human users — a strict subset of `actors`, never padded with guesses
  // for the system/background ones. Keyed by id so callers can join back
  // to `actors` without re-resolving.
  const actorNames = Object.fromEntries(
    compactStrings(
      actors
        .map((actorId) => resolveActor(actorId, userDirectory))
        .filter((actor) => actor.isHumanActor)
        .map((actor) => actor.actorUserId)
    ).map((actorId) => [actorId, resolveActor(actorId, userDirectory).actorName])
  );
  const requestIds = compactStrings(events.map((event) => event.requestId));
  const traceIds = compactStrings(events.map((event) => event.traceId));

  return {
    eventTypeCounts: typeCounts,
    actors,
    actorNames,
    requestIds,
    traceIds,
    firstEventAt: events[0]?.occurredAt ?? "",
    lastEventAt: events.at(-1)?.occurredAt ?? "",
    coversQueryExecution: events.some((event) =>
      [
        "request_received",
        "routing_decided",
        "retrieval_executed",
        "inference_executed",
        "guardrail_decided",
        "response_delivered"
      ].includes(event.type)
    ),
    coversAccessOrAdminAction: events.some((event) =>
      ["api_key_authenticated", "token_unmask_requested", "token_unmask_revealed"].includes(event.type)
    ),
    coversPolicyDecision: events.some((event) =>
      event.type === "policy_evaluated" || event.type === "final_policy_evaluated"
    )
  };
};

const buildProofOfExecution = (input: {
  events: AuditEvent[];
  allEvents: AuditEvent[];
  filters: AuditEventFilters;
  scope: string;
  verification: { verified: boolean; chainHeadHash: string; eventCount: number };
  vault: AuditVaultPosture;
  anchors: unknown[];
  userDirectory: UserDirectory | undefined;
}) => {
  const traceEvents = input.events;
  const generatedAt = new Date().toISOString();
  const latestAnchor = input.anchors.at(-1);
  const firstTraceEvent = traceEvents[0];
  const lastTraceEvent = traceEvents.at(-1);
  const proofBody = {
    productName: "Federis AI",
    proofId: `proof-${traceEvents[0]?.traceId ?? "empty"}-${Date.now()}`,
    generatedAt,
    filters: input.filters,
    evidenceScope: input.scope,
    verification: input.verification,
    vault: input.vault,
    retention: {
      minimumYears: 5,
      configuredYears: 7,
      mode: input.vault.appendOnly && input.vault.durable ? "append-only WORM audit vault" : "volatile audit vault",
      enforcement: input.vault.durable
        ? "Vault integrity is verified at API startup and every export. Archive object-lock/HSM posture is reported from runtime configuration."
        : "Durable WORM storage is not active in this runtime."
    },
    trace: {
      traceId: firstTraceEvent?.traceId ?? "",
      requestId: firstTraceEvent?.requestId ?? "",
      eventCount: traceEvents.length,
      sequenceRange: firstTraceEvent
        ? [firstTraceEvent.sequence, lastTraceEvent?.sequence ?? firstTraceEvent.sequence]
        : [],
      timeline: traceEvents.map((event) => {
        const actor = resolveActor(event.actorUserId, input.userDirectory);
        return {
          id: event.id,
          sequence: event.sequence,
          type: event.type,
          actorUserId: actor.actorUserId,
          // null (never guessed) for system/background-originated events —
          // see resolveActor's comment.
          actorName: actor.actorName,
          isHumanActor: actor.isHumanActor,
          occurredAt: event.occurredAt,
          summary: event.summary,
          hash: event.integrity.eventHash,
          previousHash: event.integrity.previousHash
        };
      })
    },
    identity: extractIdentity(traceEvents, input.userDirectory),
    opaPolicyEvidence: extractPolicyEvidence(traceEvents),
    piiRedactionEvidence: extractPiiEvidence(traceEvents),
    modelEvidence: extractModelEvidence(traceEvents),
    ragEvidence: extractRetrievalEvidence(traceEvents),
    guardrailEvidence: extractGuardrailEvidence(traceEvents),
    controlEvidence: extractControlEvidence(traceEvents, input.userDirectory),
    eventEvidence: extractEventEvidence(traceEvents, input.userDirectory),
    chainEvidence: {
      algorithm: "sha256",
      globalEventCount: input.allEvents.length,
      traceEventCount: traceEvents.length,
      globalChainHeadHash: input.verification.chainHeadHash,
      traceFirstPreviousHash: traceEvents[0]?.integrity.previousHash ?? "GENESIS",
      traceLastEventHash: traceEvents.at(-1)?.integrity.eventHash ?? "GENESIS"
    },
    signatureEvidence: {
      signatureMode: input.vault.signatureMode,
      signed: input.vault.signed,
      externallySigned: input.vault.signed,
      hsmBacked: false,
      latestAnchor,
      statement: input.vault.signed
        ? "Audit anchors are signed by the configured external signing path for this deployment."
        : "Audit anchor signing is not active in this runtime; enable the configured HSM or external signer before claiming physical HSM signing."
    },
    anchors: input.anchors.slice(-5)
  };

  return {
    ...proofBody,
    proofHash: hashPayload(proofBody)
  };
};

export const auditRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/api/audit",
    {
      preHandler: requireRoles(["AUDITOR", "PLATFORM_ADMIN"], "audit")
    },
    async (request) => {
      // Server-enforced tenant scope — never trust a client-supplied
      // tenantId query param (that would let one tenant's AUDITOR read
      // another's trail just by passing ?tenantId=...). The security
      // boundary is applied as a post-filter via visibleToCaller (see its
      // comment) rather than folded into `filters`/matchesFilters, so
      // PLATFORM_ADMIN's legacy-event carve-out doesn't require a special
      // case inside the generic filter matcher.
      const filters = AuditEventFiltersSchema.parse(request.query ?? {});
      delete filters.tenantId;
      // limit/offset are kept separate from AuditEventFiltersSchema (same
      // reasoning as the export/proof-of-execution queries that also
      // extend it — see their comments) so a client-set page size can
      // never be mistaken for a content filter. Pagination only slices
      // *how many* of the matching events come back in this response; it
      // never narrows *which* events match (no event-type restriction
      // here at all), so every category — including low-volume ones like
      // policy_evaluated/guardrail_decided/hallucination_assessed — is
      // still reachable by paging through, exactly as before pagination
      // existed, just without downloading the whole trail every load.
      const { limit, offset } = z
        .object({
          limit: z.coerce.number().int().min(1).max(500).default(50),
          offset: z.coerce.number().int().min(0).default(0)
        })
        .parse(request.query ?? {});
      const callerTenantId = auditCallerTenant(request);
      const callerIsPlatformAdmin = isPlatformAdminPrincipal(request.authPrincipal?.roles);
      const allMatchingEvents = app.platform.auditVault
        .listFiltered(filters)
        .filter((event) => visibleToCaller(event, callerTenantId, callerIsPlatformAdmin))
        // Newest first, matching how the admin console renders the
        // ledger. Page 1/offset 0 is always the most recent `limit`
        // events; the underlying vault itself stays strict append order
        // (oldest-first) for hash-chain verification — this sort is
        // purely for response ordering, never touches the vault. Sorted
        // by occurredAt, not sequence — see byOccurredAtDesc's comment.
        .sort(byOccurredAtDesc);
      const total = allMatchingEvents.length;
      const events = allMatchingEvents.slice(offset, offset + limit);

      return AuditLogResponseSchema.parse({
        productName: "Federis AI",
        filters,
        verification: app.platform.auditVault.verifyIntegrity(),
        correlation: buildObservabilityCorrelation(app.config, {
          filters,
          events
        }),
        events,
        total,
        limit,
        offset,
        eventTypes: [
          ...new Set(
            app.platform.auditVault
              .listFiltered({})
              .filter((event) => visibleToCaller(event, callerTenantId, callerIsPlatformAdmin))
              .map((event) => event.type)
          )
        ].sort()
      });
    }
  );

  app.get(
    "/api/audit/export",
    {
      preHandler: requireRoles(["AUDITOR", "PLATFORM_ADMIN"], "audit")
    },
    async (request) => {
      const query = AuditExportQuerySchema.parse(request.query ?? {});
      const { format, ...filters } = query;
      delete filters.tenantId;
      // Same server-enforced tenant scope (+ PLATFORM_ADMIN legacy-event
      // carve-out) as GET /api/audit — see visibleToCaller's comment. An
      // export must not become a bulk cross-tenant data leak.
      const callerTenantId = auditCallerTenant(request);
      const callerIsPlatformAdmin = isPlatformAdminPrincipal(request.authPrincipal?.roles);
      const events = app.platform.auditVault
        .listFiltered(filters)
        .filter((event) => visibleToCaller(event, callerTenantId, callerIsPlatformAdmin));
      const exportedAt = new Date().toISOString();
      const exportId = `audit-export-${Date.now()}`;
      const payload =
        format === "ndjson"
          ? events.map((event) => JSON.stringify(event)).join("\n")
          : JSON.stringify(
              {
                productName: "Federis AI",
                exportedAt,
                filters,
                verification: app.platform.auditVault.verifyIntegrity(events),
                correlation: buildObservabilityCorrelation(app.config, {
                  filters,
                  events
                }),
                events
              },
              null,
              2
            );

      return AuditExportResponseSchema.parse({
        productName: "Federis AI",
        exportId,
        exportedAt,
        format,
        fileName: `${exportId}.${format === "ndjson" ? "ndjson" : "json"}`,
        contentType:
          format === "ndjson"
            ? "application/x-ndjson"
            : "application/json; charset=utf-8",
        filters,
        verification: app.platform.auditVault.verifyIntegrity(events),
        correlation: buildObservabilityCorrelation(app.config, {
          filters,
          events
        }),
        payload
      });
    }
  );

  app.get(
    "/api/audit/proof-of-execution",
    {
      preHandler: requireRoles(["AUDITOR", "PLATFORM_ADMIN"], "audit")
    },
    async (request, reply) => {
      // Same server-enforced tenant scope (+ PLATFORM_ADMIN legacy-event
      // carve-out) as GET /api/audit — a client can't override it via the
      // query string. tenantId is deliberately NOT folded into `query`
      // here (unlike the strict-scoping version this replaced) — that
      // would route through getScopeEvents' internal exact-match tenantId
      // filter, which has no concept of the legacy-event carve-out. The
      // visibleToCaller post-filter below is the actual enforcement point.
      const callerTenantId = auditCallerTenant(request);
      const callerIsPlatformAdmin = isPlatformAdminPrincipal(request.authPrincipal?.roles);
      const query = AuditProofQuerySchema.parse(request.query ?? {});
      delete query.tenantId;
      const allEvents = app.platform.auditVault.listAll();
      const matchedEvent = query.eventId
        ? allEvents.find((event) => event.id === query.eventId)
        : undefined;
      // Treat an event outside the caller's visibility as not found,
      // rather than confirming its existence or building a proof around
      // it — either would leak that another tenant's event has this
      // id/content.
      if (
        query.eventId &&
        (!matchedEvent || !visibleToCaller(matchedEvent, callerTenantId, callerIsPlatformAdmin))
      ) {
        return reply.code(404).send({
          error: "AUDIT_EVENT_NOT_FOUND",
          message: `No audit event exists with id ${query.eventId}.`
        });
      }
      const scoped = getScopeEvents(allEvents, query);
      scoped.events = scoped.events.filter((event) =>
        visibleToCaller(event, callerTenantId, callerIsPlatformAdmin)
      );
      const proof = buildProofOfExecution({
        events: scoped.events,
        allEvents,
        filters: scoped.filters,
        scope: scoped.scope,
        verification: app.platform.auditVault.verifyIntegrity(),
        vault: app.platform.auditVault.describePosture(),
        anchors: app.platform.auditVault.listAnchors(),
        userDirectory: app.platform.userDirectory
      });

      return proof;
    }
  );
};
