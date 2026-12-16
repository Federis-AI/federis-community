import type { AuditEvent } from "@federis/contracts";

// Reading an audit event: which tenant it belongs to, and the allow/deny
// outcome, reasons and rule results its detail carries.

/** An audit event's free-form `detail` (or a part of it): its keys are whatever the emitting route recorded. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AuditRecord = Record<string, any>;

export const getNestedRecord = (value: unknown): AuditRecord =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as AuditRecord) : {};

export const formatAuditHash = (hash?: string): string => hash ? `${hash.substring(0, 18)}...` : "unavailable";

export const getAuditEventTenantId = (event: AuditEvent): string => {
  const detail = getNestedRecord(event.detail);
  const requestContext = getNestedRecord(detail.requestContext);
  const resource = getNestedRecord(requestContext.resource);
  const subject = getNestedRecord(requestContext.subject);
  return String(resource.tenantId || subject.tenantId || detail.tenantId || (event as { tenantId?: unknown }).tenantId || "");
};

const normalizeTenantId = (value: string): string => {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (normalized === "bankhq" || normalized === "tenantbankhq") return "tenantbankhq";
  if (normalized === "defenseforce" || normalized === "tenantdefenseforce") return "tenantdefenseforce";
  if (normalized === "bharatgov" || normalized === "tenantbharatgov") return "tenantbharatgov";
  if (normalized === "financeministry" || normalized === "tenantfinanceministry") return "tenantfinanceministry";
  return normalized;
};

// Every route's local-demo/Keycloak-disabled auth bypass (verifyRequestPrincipal
// in access-control.ts, employee-directory.ts's provisionAuthenticatedEmployee,
// model-builds.ts's appendBuildAudit, etc.) tags events with this literal
// fallback when no real tenant is resolved — it never normalizes to any of
// the four selectable demo tenants below.
const FALLBACK_LOCAL_DEMO_TENANT_ID = "default-system-tenant";

export const isAuditEventRelevantToTenant = (event: AuditEvent, tenant: string): boolean => {
  if (!tenant) return true;
  const explicitTenant = getAuditEventTenantId(event);
  if (!explicitTenant) return true;
  // Without this, every event written under the local-demo fallback tenant
  // — including the entire Model Factory maker-checker/DevOps-deploy audit
  // trail in a local-demo run — would be silently filtered out of the
  // Audit Log and Forensics tabs no matter which tenant is selected, while
  // the header's total count (read unfiltered from the server) kept
  // reporting them as present. Real per-tenant isolation for genuinely
  // tenant-tagged events (tenant_bankhq, tenant_bharatgov, ...) below is
  // unaffected — this only widens the one generic "no real tenant"
  // fallback value to always be visible, rather than never being visible.
  if (normalizeTenantId(explicitTenant) === normalizeTenantId(FALLBACK_LOCAL_DEMO_TENANT_ID)) {
    return true;
  }
  return normalizeTenantId(explicitTenant) === normalizeTenantId(tenant);
};

export type AuditOutcomeTone = "allow" | "deny" | "warn" | "neutral";

export type AuditOutcomeSummary = {
  label: string;
  tone: AuditOutcomeTone;
  reason: string | undefined;
};

const firstString = (value: unknown): string | undefined =>
  Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined;

/**
 * Extracts a compact allow/deny/constrain summary for an audit event, used
 * for the table's Outcome column and the detail modal's headline badge.
 * Returns null for event types with no meaningful allow/deny verdict
 * (e.g. "retrieval_executed", "inference_executed").
 */
export const getAuditEventOutcome = (event: AuditEvent): AuditOutcomeSummary | null => {
  const detail = getNestedRecord(event.detail);

  switch (event.type) {
    case "policy_evaluated":
    case "final_policy_evaluated": {
      const outcome = typeof detail.outcome === "string" ? detail.outcome : "";
      if (!outcome) return null;
      return {
        label: outcome,
        tone: outcome === "DENY" ? "deny" : outcome === "ALLOW_WITH_CONSTRAINTS" ? "warn" : "allow",
        reason: firstString(detail.reasons)
      };
    }
    case "request_denied": {
      const policyDecision = getNestedRecord(detail.policyDecision);
      const sovereigntyDecision = getNestedRecord(detail.sovereigntyDecision);
      const approvalDecision = getNestedRecord(detail.approvalDecision);
      const modelEligibility = getNestedRecord(detail.modelEligibility);
      const reason =
        firstString(policyDecision.reasons) ||
        firstString(sovereigntyDecision.reasons) ||
        (typeof approvalDecision.reason === "string" ? approvalDecision.reason : undefined) ||
        firstString(modelEligibility.reasons);
      return { label: "DENY", tone: "deny", reason };
    }
    case "guardrail_decided": {
      const action = typeof detail.action === "string" ? detail.action : "";
      if (!action) return null;
      const tone: AuditOutcomeTone =
        action === "BLOCK" || action === "REFUSE" || action === "REJECT"
          ? "deny"
          : action === "REDACT" || action === "FLAG"
            ? "warn"
            : "allow";
      return { label: action, tone, reason: firstString(detail.reasons) };
    }
    case "model_governance_evaluated": {
      // The only writer of this event type (lifecycle-proof generation, in
      // admin.ts) stores the field as `deploymentEligible`, never `eligible`
      // — reading the wrong key here meant this always fell through to
      // `false` and rendered as a misleading DENY on every single lifecycle-
      // proof generation/export, regardless of the model's real eligibility.
      const eligible = detail.deploymentEligible === true;
      return {
        label: eligible ? "ALLOW" : "DENY",
        tone: eligible ? "allow" : "deny",
        reason: firstString(detail.reasons ?? getNestedRecord(detail.modelEligibility).reasons)
      };
    }
    case "approval_evaluated": {
      const outcome = typeof detail.outcome === "string" ? detail.outcome : "";
      if (!outcome) return null;
      return {
        label: outcome,
        tone: outcome === "DENIED" ? "deny" : outcome === "PENDING" ? "warn" : "allow",
        reason: typeof detail.reason === "string" ? detail.reason : undefined
      };
    }
    case "hallucination_assessed": {
      const action = typeof detail.action === "string" ? detail.action : "";
      if (!action) return null;
      return {
        label: action,
        tone: action === "REFUSE" ? "deny" : action === "FLAG" ? "warn" : "allow",
        reason: firstString(detail.reasons)
      };
    }
    case "response_delivered": {
      const status = typeof detail.finalStatus === "string" ? detail.finalStatus : "";
      if (!status) return null;
      return {
        label: status,
        tone: status === "DENIED" || status === "REFUSED" ? "deny" : "allow",
        reason: undefined
      };
    }
    default:
      return null;
  }
};

/** Normalizes a rule-results-shaped array (policy ruleResults, or ad-hoc rule lists) for table rendering. */
export const getAuditRuleResults = (detail: AuditRecord): AuditRecord[] => {
  const rules = detail.ruleResults;
  return Array.isArray(rules) ? rules.filter((r) => r && typeof r === "object") : [];
};

/** Normalizes guardrail interventions (pre- and post-processing) for table rendering. */
export const getAuditGuardrailInterventions = (detail: AuditRecord): AuditRecord[] => {
  const pre = getNestedRecord(detail.preProcessing).interventions;
  const post = getNestedRecord(detail.postProcessing).interventions;
  return [
    ...(Array.isArray(pre) ? pre : []),
    ...(Array.isArray(post) ? post : [])
  ].filter((i) => i && typeof i === "object");
};

/** A datetime-local value ("2026-10-26T11:52") as an ISO instant; an end with no seconds runs to the end of that minute. */
export const datetimeLocalToIso = (value: string, boundary: "start" | "end"): string | undefined => {
  if (!value) return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  if (boundary === "end" && value.length <= 16) parsed.setSeconds(59, 999);
  return parsed.toISOString();
};

/** One CSV cell: quoted, with quotes doubled, and a leading = + - @ made literal so a spreadsheet never runs it. */
export const csvCell = (value: unknown): string => {
  const text = value === null || value === undefined ? "" : String(value);
  const safe = /^[=+\-@\t\r]/u.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
};

const AUDIT_CSV_HEADERS = ["Timestamp", "Tenant", "Workspace", "User/Actor ID", "Event Type", "Description", "Request ID", "Trace ID", "Sequence", "Hash", "Previous Hash"];

/** The ledger rows as CSV, one line per event. */
export const auditCsv = (events: readonly AuditEvent[], fallbackTenant: string): string => {
  const rows = events.map((event) => {
    const requestContext = getNestedRecord(getNestedRecord(event.detail).requestContext);
    const resource = getNestedRecord(requestContext.resource);
    return [
      new Date(event.occurredAt).toISOString(),
      getAuditEventTenantId(event) || fallbackTenant,
      resource.workspaceId ?? "",
      event.actorUserId,
      event.type,
      event.summary,
      event.requestId,
      event.traceId,
      event.sequence,
      event.integrity.eventHash,
      event.integrity.previousHash
    ];
  });
  return [AUDIT_CSV_HEADERS, ...rows].map((row) => row.map(csvCell).join(",")).join("\n");
};
