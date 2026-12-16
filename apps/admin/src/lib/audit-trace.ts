import type { AuditEvent } from "@federis/contracts";

import { getNestedRecord, type AuditRecord } from "./audit-events.js";

// What one request left in the audit trail, read from all of its events (they
// share a trace id): who asked, what policy and guardrails decided, what was
// redacted, which model answered and what was retrieved.

const records = (value: unknown): AuditRecord[] =>
  Array.isArray(value) ? value.filter((item): item is AuditRecord => Boolean(item) && typeof item === "object" && !Array.isArray(item)) : [];
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** The trace's events in the order they happened. */
export const sortTrace = (events: readonly AuditEvent[]): AuditEvent[] => [...events].sort((a, b) => a.sequence - b.sequence);

export type TraceIdentity = { actorUserId: string; userId: string; roleId: string; tenantId: string; workspaceId: string; department: string; clearance: string };

export const traceIdentity = (events: readonly AuditEvent[]): TraceIdentity => {
  const requestEvent = events.find((event) => event.type === "request_received") ?? events[0];
  const context = getNestedRecord(getNestedRecord(requestEvent?.detail).requestContext);
  const subject = getNestedRecord(context.subject);
  const resource = getNestedRecord(context.resource);
  const text = (value: unknown, fallback = "unknown") => (typeof value === "string" && value ? value : fallback);
  return {
    actorUserId: requestEvent?.actorUserId || "unknown",
    userId: text(subject.userId, requestEvent?.actorUserId || "unknown"),
    roleId: text(subject.roleId),
    tenantId: text(resource.tenantId),
    workspaceId: text(resource.workspaceId),
    department: text(subject.department),
    clearance: text(subject.clearance)
  };
};

export type TracePolicy = { id: string; type: string; outcome: string; reason: string; reasons: string[]; appliedPolicyIds: string[]; ruleResults: AuditRecord[] };

export const tracePolicies = (events: readonly AuditEvent[]): TracePolicy[] =>
  events
    .filter((event) => event.type === "policy_evaluated" || event.type === "final_policy_evaluated")
    .map((event) => {
      const detail = getNestedRecord(event.detail);
      const reasons = strings(detail.reasons);
      return {
        id: event.id,
        type: event.type,
        outcome: typeof detail.outcome === "string" ? detail.outcome : "UNKNOWN",
        reason: reasons[0] ?? event.summary,
        reasons,
        appliedPolicyIds: strings(detail.appliedPolicyIds),
        ruleResults: records(detail.ruleResults)
      };
    });

const preInterventions = (detail: AuditRecord): AuditRecord[] => [
  ...records(getNestedRecord(detail.preProcessing).interventions),
  ...records(getNestedRecord(getNestedRecord(detail.guardrail).preProcessing).interventions)
];

export type TraceGuardrail = { id: string; action: string; reasons: string[]; interventions: AuditRecord[] };

export const traceGuardrails = (events: readonly AuditEvent[]): TraceGuardrail[] =>
  events
    .filter((event) => event.type === "guardrail_decided")
    .map((event) => {
      const detail = getNestedRecord(event.detail);
      return {
        id: event.id,
        action: typeof detail.action === "string" ? detail.action : "UNKNOWN",
        reasons: strings(detail.reasons),
        interventions: [...preInterventions(detail), ...records(getNestedRecord(detail.postProcessing).interventions), ...records(getNestedRecord(getNestedRecord(detail.guardrail).postProcessing).interventions)]
      };
    });

export const tracePii = (events: readonly AuditEvent[]): { sanitizedPrompt: string; tokens: string[]; interventions: AuditRecord[] } => {
  const requestEvent = events.find((event) => event.type === "request_received");
  const question = getNestedRecord(getNestedRecord(requestEvent?.detail).requestContext).question;
  const sanitizedPrompt = typeof question === "string" ? question : "";
  const promptTokens = sanitizedPrompt.match(/\[[A-Z0-9_]+\]/g) ?? [];
  const interventions = events.filter((event) => event.type === "guardrail_decided").flatMap((event) => preInterventions(getNestedRecord(event.detail)));
  const interventionTokens = interventions.flatMap((item) => [item.token, item.replacement, item.placeholder]).filter(Boolean).map(String);
  return { sanitizedPrompt, tokens: [...new Set([...promptTokens, ...interventionTokens])], interventions };
};

export const traceModel = (events: readonly AuditEvent[]) => {
  const routing = getNestedRecord(events.find((event) => event.type === "routing_decided")?.detail);
  const inference = getNestedRecord(events.find((event) => event.type === "inference_executed")?.detail);
  return {
    selectedModel: String(routing.selectedModel || inference.model || "unknown"),
    requestedModel: String(routing.requestedModel || "unknown"),
    provider: String(inference.provider || "unknown"),
    latencyMs: Number(inference.latencyMs ?? 0),
    confidence: Number(inference.confidence ?? 0)
  };
};

export const traceRag = (events: readonly AuditEvent[]): { query: string; evidenceScore: number; chunks: AuditRecord[] } => {
  const retrieval = getNestedRecord(events.find((event) => event.type === "retrieval_executed")?.detail);
  const citations = records(retrieval.citations);
  const documents = records(retrieval.documents);
  return {
    query: typeof retrieval.query === "string" ? retrieval.query : "",
    evidenceScore: Number(retrieval.evidenceScore ?? 0),
    chunks: (citations.length > 0 ? citations : documents).slice(0, 5)
  };
};
