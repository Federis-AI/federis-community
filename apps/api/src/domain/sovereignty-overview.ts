import type { AuditEvent } from "@federis/contracts";

// What the audit trail says the sovereignty controls decided: each request once,
// by the region it targeted, and which requests a SOVEREIGNTY rule denied.

type Json = Record<string, unknown>;
const asRecord = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const asRecords = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((item): item is Json => Boolean(item) && typeof item === "object" && !Array.isArray(item)) : []);

export type SovereigntyRule = { policyId: string; title: string; reason: string };

export type SovereigntyDecision = {
  requestId: string;
  occurredAt: string;
  targetRegion: string | null;
  actorUserId: string;
  tenantId: string | null;
  outcome: "ALLOWED" | "CONSTRAINED" | "DENIED";
  /** The sovereignty rule that denied it, when one did. */
  sovereigntyRule?: SovereigntyRule;
};

const DECISION_TYPES = new Set(["policy_evaluated", "final_policy_evaluated"]);

export const sovereigntyDecisions = (events: readonly AuditEvent[]): SovereigntyDecision[] => {
  const byRequest = new Map<string, SovereigntyDecision & { rank: number }>();
  for (const event of events) {
    if (!DECISION_TYPES.has(event.type)) continue;
    const detail = asRecord(event.detail);
    const context = asRecord(detail.requestContext);
    const targetRegion = typeof context.targetRegion === "string" ? context.targetRegion : null;
    if (!targetRegion) continue;
    const outcome = String(detail.outcome ?? "").toUpperCase();
    const rank = outcome === "DENY" ? 2 : outcome === "ALLOW_WITH_CONSTRAINTS" ? 1 : 0;
    const denial = asRecords(detail.ruleResults).find((rule) => rule.category === "SOVEREIGNTY" && rule.effect === "DENY");
    const current = byRequest.get(event.requestId);
    const next: SovereigntyDecision & { rank: number } = {
      requestId: event.requestId,
      occurredAt: current && Date.parse(current.occurredAt) <= Date.parse(event.occurredAt) ? current.occurredAt : event.occurredAt,
      targetRegion: current?.targetRegion ?? targetRegion,
      actorUserId: typeof context.userId === "string" ? context.userId : event.actorUserId,
      tenantId: typeof context.tenantId === "string" ? context.tenantId : (current?.tenantId ?? null),
      outcome: rank > (current?.rank ?? -1) ? (rank === 2 ? "DENIED" : rank === 1 ? "CONSTRAINED" : "ALLOWED") : (current?.outcome ?? "ALLOWED"),
      rank: Math.max(rank, current?.rank ?? 0),
      ...(current?.sovereigntyRule ? { sovereigntyRule: current.sovereigntyRule } : {})
    };
    if (denial && !next.sovereigntyRule) {
      next.sovereigntyRule = { policyId: String(denial.policyId ?? "unknown"), title: String(denial.title ?? denial.policyId ?? "Sovereignty rule"), reason: String(denial.reason ?? "") };
    }
    byRequest.set(event.requestId, next);
  }
  return [...byRequest.values()].map((entry) => {
    const { rank, ...decision } = entry;
    void rank;
    return decision;
  }).sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
};

export type RegionTraffic = { requests: number; denied: number; sovereigntyDenied: number };

export const summarizeRegions = (decisions: readonly SovereigntyDecision[]): Record<string, RegionTraffic> => {
  const regions: Record<string, RegionTraffic> = {};
  for (const decision of decisions) {
    const region = decision.targetRegion ?? "UNKNOWN";
    const entry = (regions[region] ??= { requests: 0, denied: 0, sovereigntyDenied: 0 });
    entry.requests++;
    if (decision.outcome === "DENIED") entry.denied++;
    if (decision.sovereigntyRule) entry.sovereigntyDenied++;
  }
  return regions;
};

export type RoutingSeries = {
  windowMinutes: number;
  bucketMinutes: number;
  /** Start of the first bucket. */
  since: string;
  regions: Array<{ region: string; requests: number; denied: number; sovereigntyDenied: number; lastRequestAt: string; series: number[] }>;
};

/** Requests per region over the last `windowMinutes`, split into `buckets` equal slices, oldest first. */
export const routingSeries = (decisions: readonly SovereigntyDecision[], now: number, windowMinutes: number, buckets: number): RoutingSeries => {
  const windowMs = windowMinutes * 60_000;
  const start = now - windowMs;
  const bucketMs = windowMs / buckets;
  const byRegion = new Map<string, RoutingSeries["regions"][number]>();
  for (const decision of decisions) {
    const at = Date.parse(decision.occurredAt);
    if (at < start) continue;
    const region = decision.targetRegion ?? "UNKNOWN";
    const entry = byRegion.get(region) ?? { region, requests: 0, denied: 0, sovereigntyDenied: 0, lastRequestAt: decision.occurredAt, series: new Array<number>(buckets).fill(0) };
    entry.requests++;
    if (decision.outcome === "DENIED") entry.denied++;
    if (decision.sovereigntyRule) entry.sovereigntyDenied++;
    if (Date.parse(entry.lastRequestAt) < at) entry.lastRequestAt = decision.occurredAt;
    const index = Math.min(buckets - 1, Math.floor((at - start) / bucketMs));
    entry.series[index] = (entry.series[index] ?? 0) + 1;
    byRegion.set(region, entry);
  }
  return { windowMinutes, bucketMinutes: bucketMs / 60_000, since: new Date(start).toISOString(), regions: [...byRegion.values()].sort((a, b) => b.requests - a.requests || a.region.localeCompare(b.region)) };
};
