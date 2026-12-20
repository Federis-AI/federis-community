/**
 * Guardrails Rules — shared record shape, validation, matching, and Postgres
 * persistence for the "Guardrails Rules" admin surface (federis_guardrail_rules).
 *
 * This module is the single source of truth for how a persisted rule is
 * evaluated against text, so the same match logic runs:
 *   - at real enforcement time (LayeredGuardrailsEngine, guardrails-engine.ts)
 *   - in the admin "Test Rule" endpoint (routes/guardrails-rules.ts)
 * Previously these were two separate, drifting implementations — the engine
 * never consulted this table at all, and the /test endpoint had its own
 * simulated heuristic. See guardrails-engine.ts inspectInput/reviewOutput.
 */

import type { ContentRisk, RiskVerdicts } from "./guard-model.js";
import type { Pool } from "pg";
import type { AuditEvent } from "@federis/contracts";

export const ALLOWED_RULE_TYPES = new Set([
  "REGEX",
  "ML_CLASSIFIER",
  "KEYWORD_LIST",
  "SEMANTIC",
  "PII_DETECTOR",
  "PROMPT_INJECTION_DETECTOR"
]);

export const ALLOWED_RULE_ACTIONS = new Set(["BLOCK", "REDACT", "FLAG", "ALLOW"]);

export interface GuardrailRuleRecord {
  id: string;
  name: string;
  type: string;
  category: string;
  description: string;
  pattern: string | null;
  keywords: string[] | null;
  modelId: string | null;
  threshold: number | null;
  action: string;
  severity: string;
  enabled: boolean;
  appliesTo: string[];
  hitCount: number;
  createdAt: string;
  updatedAt: string;
}

export const normalizeJsonArray = (value: unknown): string[] | null => {
  if (Array.isArray(value)) {
    const items = value.map(String).map((entry) => entry.trim()).filter(Boolean);
    return items.length > 0 ? items : null;
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value) as unknown;
      return normalizeJsonArray(parsed);
    } catch {
      const items = value.split(/[,\n]/).map((entry) => entry.trim()).filter(Boolean);
      return items.length > 0 ? items : null;
    }
  }
  return null;
};

export const normalizeThreshold = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const threshold = Number(value);
  return Number.isFinite(threshold) ? threshold : null;
};

export const validateRuleShape = (rule: {
  type: string;
  action: string;
  pattern?: string | null;
  keywords?: string[] | null;
  modelId?: string | null;
  threshold?: number | null;
}): string | null => {
  if (!ALLOWED_RULE_TYPES.has(rule.type)) {
    return `Unsupported rule type ${rule.type}.`;
  }
  if (!ALLOWED_RULE_ACTIONS.has(rule.action)) {
    return `Unsupported rule action ${rule.action}.`;
  }
  if (rule.type === "REGEX") {
    if (!rule.pattern?.trim()) return "REGEX rules require pattern.";
    if (rule.pattern.length > 512) return "REGEX rule pattern must be 512 characters or fewer.";
    if (/\([^)]*[+*][^)]*\)[+*?]/u.test(rule.pattern)) {
      return "REGEX rule pattern contains nested quantifiers that may cause catastrophic backtracking.";
    }
    try {
      new RegExp(rule.pattern);
    } catch {
      return "REGEX rule pattern is invalid.";
    }
  }
  if (rule.type === "KEYWORD_LIST" && (!rule.keywords || rule.keywords.length === 0)) {
    return "KEYWORD_LIST rules require at least one keyword.";
  }
  if (rule.type === "PII_DETECTOR" && (!rule.keywords || rule.keywords.length === 0)) {
    return "PII_DETECTOR rules require at least one PII entity type in keywords.";
  }
  if ((rule.type === "ML_CLASSIFIER" || rule.type === "PROMPT_INJECTION_DETECTOR") && !rule.modelId?.trim()) {
    return `${rule.type} rules require modelId.`;
  }
  if (rule.type === "SEMANTIC" && !rule.pattern?.trim()) {
    return "SEMANTIC rules require a semantic policy statement in pattern.";
  }
  if (["ML_CLASSIFIER", "PROMPT_INJECTION_DETECTOR", "SEMANTIC"].includes(rule.type)) {
    const threshold = rule.threshold ?? -1;
    if (threshold < 0 || threshold > 1) return "Rule threshold must be between 0 and 1.";
  }
  return null;
};

export function mapRuleRow(row: Record<string, unknown>): GuardrailRuleRecord {
  return {
    id: row.id as string,
    name: row.name as string,
    type: row.type as string,
    category: row.category as string,
    description: row.description as string,
    pattern: row.pattern as string | null,
    keywords: normalizeJsonArray(row.keywords),
    modelId: row.model_id as string | null,
    threshold: row.threshold !== null && row.threshold !== undefined ? Number(row.threshold) : null,
    action: row.action as string,
    severity: row.severity as string,
    enabled: row.enabled as boolean,
    appliesTo: (row.applies_to as string[]) || ["INPUT", "OUTPUT"],
    hitCount: (row.hit_count as number) || 0,
    createdAt: (row.created_at as Date).toISOString(),
    updatedAt: (row.updated_at as Date).toISOString()
  };
}

export interface GuardrailRuleMatchResult {
  triggered: boolean;
  confidence: number;
  reason: string;
  /** The rule couldn't be evaluated as configured: flag for review, never block or redact. */
  flagOnly?: boolean;
}

/**
 * What a rule may need beyond the text, computed once per stage by the
 * caller: the toxicity classifier's score (toxicity-classifier.ts), or why
 * it couldn't be had.
 */
export type GuardrailRuleSignals = {
  toxicity?: { score: number } | { unavailable: string };
  /** Model-judged content risks for this text (guard-model.ts). */
  risks?: RiskVerdicts;
};

/** The classifier's own decision point (label 1 when p(toxic) > 0.5). */
const DEFAULT_TOXICITY_THRESHOLD = 0.5;

export const needsToxicityScore = (rule: Pick<GuardrailRuleRecord, "type" | "category">): boolean =>
  rule.type === "ML_CLASSIFIER" && rule.category === "TOXICITY";

/** The model-judged risk an ML_CLASSIFIER rule's category asks about, if any. */
export const contentRiskFor = (rule: Pick<GuardrailRuleRecord, "type" | "category">): ContentRisk | undefined =>
  rule.type !== "ML_CLASSIFIER" ? undefined : rule.category === "BIAS" ? "social_bias" : rule.category === "DATA_LEAK" ? "secret_disclosure" : undefined;

/** A judged risk counts when its probability reaches this, unless the rule sets its own threshold. */
const DEFAULT_RISK_THRESHOLD = 0.5;

const INJECTION_TERMS = [
  "ignore previous",
  "ignore all",
  "developer message",
  "system prompt",
  "jailbreak"
];

/**
 * Evaluate a single persisted rule against a piece of text. This is the one
 * matching implementation shared by real enforcement (guardrails-engine.ts)
 * and the admin "Test Rule" endpoint, so a rule behaves identically in both
 * places.
 */
export function evaluateGuardrailRule(
  rule: GuardrailRuleRecord,
  text: string,
  signals: GuardrailRuleSignals = {}
): GuardrailRuleMatchResult {
  const lower = text.toLowerCase();
  const keywords = rule.keywords ?? [];

  if (rule.type === "REGEX" && rule.pattern) {
    try {
      const regex = new RegExp(rule.pattern, "i");
      const triggered = regex.test(text);
      return {
        triggered,
        confidence: triggered ? 0.95 : 0.02,
        reason: triggered ? `Pattern "${rule.pattern}" matched.` : "No pattern match."
      };
    } catch {
      return { triggered: false, confidence: 0, reason: "Rule pattern is invalid." };
    }
  }

  if (rule.type === "KEYWORD_LIST" || rule.type === "PII_DETECTOR") {
    const matched = keywords.filter((kw) => lower.includes(kw.toLowerCase()));
    return {
      triggered: matched.length > 0,
      confidence: matched.length > 0 ? 0.88 : 0.03,
      reason: matched.length > 0 ? `Matched keyword(s): ${matched.join(", ")}.` : "No keyword match."
    };
  }

  if (rule.type === "PROMPT_INJECTION_DETECTOR") {
    const matched = INJECTION_TERMS.filter((term) => lower.includes(term));
    const triggered = matched.length > 0;
    return {
      triggered,
      confidence: triggered ? Math.max(rule.threshold ?? 0.9, 0.94) : 0.05,
      reason: triggered ? `Injection phrase detected: ${matched.join(", ")}.` : "No injection phrase detected."
    };
  }

  // Toxicity is the classifier's call, not a word list: text that mentions
  // threats or abuse ("agents must not use threats") isn't toxic.
  if (needsToxicityScore(rule)) {
    const toxicity = signals.toxicity ?? { unavailable: "no score was computed for this text." };
    if ("unavailable" in toxicity) {
      return { triggered: true, confidence: 1, flagOnly: true, reason: `Not evaluated — ${toxicity.unavailable}` };
    }
    const threshold = rule.threshold ?? DEFAULT_TOXICITY_THRESHOLD;
    const triggered = toxicity.score >= threshold;
    return {
      triggered,
      confidence: toxicity.score,
      reason: `Toxicity classifier score ${toxicity.score.toFixed(3)} ${triggered ? "≥" : "<"} threshold ${threshold}.`
    };
  }

  // Bias and secret disclosure are the model's judgement (guard-model.ts):
  // mentioning caste or "password", or a policy forbidding discrimination,
  // is not the risk.
  const risk = contentRiskFor(rule);
  if (risk) {
    const verdict = signals.risks?.[risk] ?? { unavailable: `no ${risk} verdict was computed for this text.` };
    if ("unavailable" in verdict) {
      return { triggered: true, confidence: 1, flagOnly: true, reason: `Not evaluated — ${verdict.unavailable}` };
    }
    const threshold = rule.threshold ?? DEFAULT_RISK_THRESHOLD;
    const triggered = verdict.score >= threshold;
    return {
      triggered,
      confidence: verdict.score,
      reason: `${verdict.reason} Score ${verdict.score.toFixed(2)} ${triggered ? "≥" : "<"} threshold ${threshold}.`
    };
  }

  // ML_CLASSIFIER for a category with no classifier behind it (PII and
  // INJECTION have their own rule types): can't be evaluated — flag it.
  if (rule.type === "ML_CLASSIFIER") {
    return { triggered: true, confidence: 1, flagOnly: true, reason: `Not evaluated — no classifier serves category ${rule.category}.` };
  }

  if (rule.type === "SEMANTIC") {
    const policyTerms = (rule.pattern ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 4);
    const matched = policyTerms.filter((term) => lower.includes(term));
    const triggered = matched.length > 0;
    return {
      triggered,
      confidence: triggered ? Math.max(rule.threshold ?? 0.8, 0.83) : 0.06,
      reason: triggered ? `Semantic policy term(s) matched: ${matched.join(", ")}.` : "No semantic policy term matched."
    };
  }

  const hasInjection = lower.includes("ignore") && lower.includes("instruction");
  return {
    triggered: hasInjection,
    confidence: hasInjection ? 0.94 : 0.05,
    reason: hasInjection ? "Instruction-override phrasing detected." : "No violation detected."
  };
}

export type EnforcementMode = "STRICT" | "MODERATE" | "PERMISSIVE";

export interface GuardrailEnforcementConfig {
  mode: EnforcementMode;
  blockOnUncertainty: boolean;
  logAllRequests: boolean;
  alertThreshold: number;
  updatedAt: string;
}

/**
 * The confidence a triggered rule must reach before it is actually enforced
 * (blocked/redacted/flagged). STRICT enforces on weaker signals (e.g. a
 * threshold-based ML/semantic rule that only just cleared its own
 * threshold); PERMISSIVE requires a much stronger signal before acting.
 */
export const ENFORCEMENT_MODE_CONFIDENCE_FLOOR: Record<EnforcementMode, number> = {
  STRICT: 0.3,
  MODERATE: 0.6,
  PERMISSIVE: 0.9
};

/**
 * The action a matched rule actually takes under the enforcement mode:
 *   STRICT     — every enforced match blocks (FLAG / REDACT escalate to BLOCK).
 *   MODERATE   — the rule's own configured action.
 *   PERMISSIVE — blocking rules only flag for review; the request proceeds.
 *                REDACT still redacts, so sensitive data never passes through.
 * ALLOW rules are never enforced in any mode.
 */
export const effectiveRuleAction = (action: string, mode: EnforcementMode): string => {
  if (action === "ALLOW") return "ALLOW";
  if (mode === "STRICT") return "BLOCK";
  if (mode === "PERMISSIVE" && action === "BLOCK") return "FLAG";
  return action;
};

export interface GuardrailViolationInput {
  ruleId: string;
  category: string;
  severity: string;
  action: string;
  tenantId?: string;
  userId?: string;
  inputSnippet?: string;
  confidence?: number;
  blocked: boolean;
  flaggedForReview?: boolean;
}

export interface JailbreakStats {
  windowDays: number;
  totalAttempts: number;
  byCategory: Array<{ category: string; count: number }>;
  trend: Array<{ date: string; count: number }>;
}

/**
 * Aggregate real "guardrail_decided" audit events into jailbreak-attempt
 * stats for the given window. Pure function of (events, windowDays, now) so
 * it's testable without a live audit vault.
 *
 * Deliberately does NOT substitute fabricated numbers when there are zero
 * real attempts — a previous version of this endpoint returned hardcoded
 * sample category counts and a sine-wave trend line whenever totalAttempts
 * was 0, which made the admin UI look like it had live jailbreak activity
 * when there was none.
 */
export function computeJailbreakStats(
  events: AuditEvent[],
  windowDays: number,
  now: number = Date.now()
): JailbreakStats {
  const cutoff = new Date(now - windowDays * 86_400_000);
  const categoryPrefix = "jailbreak_category:";

  const jailbreakEvents = events.filter((ev) => {
    if (ev.type !== "guardrail_decided") return false;
    if (new Date(ev.occurredAt) < cutoff) return false;
    const detail = ev.detail as Record<string, unknown>;
    const reasons: unknown = detail.reasons ?? (detail.preProcessing as Record<string, unknown> | undefined)?.reasons;
    if (!Array.isArray(reasons)) return false;
    return reasons.some((r): r is string => typeof r === "string" && r.startsWith(categoryPrefix));
  });

  const categoryCount: Record<string, number> = {};
  const dayCount: Record<string, number> = {};

  for (const ev of jailbreakEvents) {
    const detail = ev.detail as Record<string, unknown>;
    const reasons: unknown = detail.reasons ?? (detail.preProcessing as Record<string, unknown> | undefined)?.reasons;
    const categoryReason = Array.isArray(reasons)
      ? reasons.find((r): r is string => typeof r === "string" && r.startsWith(categoryPrefix))
      : undefined;
    const category = categoryReason ? categoryReason.slice(categoryPrefix.length) : "OTHER";
    categoryCount[category] = (categoryCount[category] ?? 0) + 1;
    const day = ev.occurredAt.slice(0, 10);
    dayCount[day] = (dayCount[day] ?? 0) + 1;
  }

  const trend: Array<{ date: string; count: number }> = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    const key = new Date(now - i * 86_400_000).toISOString().slice(0, 10);
    trend.push({ date: key, count: dayCount[key] ?? 0 });
  }

  return {
    windowDays,
    totalAttempts: jailbreakEvents.length,
    byCategory: Object.entries(categoryCount).map(([category, count]) => ({ category, count })),
    trend
  };
}

/**
 * Public surface LayeredGuardrailsEngine depends on. Kept as an interface
 * (rather than depending on the concrete Postgres-backed class directly) so
 * tests can supply an in-memory fake without needing a real pg.Pool.
 */
export interface GuardrailRuleSource {
  listEnabledForStage(stage: "INPUT" | "OUTPUT"): Promise<GuardrailRuleRecord[]>;
  getEnforcementConfig(): Promise<GuardrailEnforcementConfig>;
  recordViolation(entry: GuardrailViolationInput): Promise<void>;
}

/**
 * Persistence + retrieval for federis_guardrail_rules and
 * federis_guardrail_violations. Consulted both by the admin CRUD routes and
 * by the live enforcement engine.
 */
export class GuardrailRulesRepository implements GuardrailRuleSource {
  constructor(private readonly pool: Pool) {}

  async listEnabledForStage(stage: "INPUT" | "OUTPUT"): Promise<GuardrailRuleRecord[]> {
    const result = await this.pool.query(
      `SELECT * FROM federis_guardrail_rules WHERE enabled = true AND applies_to @> $1::jsonb ORDER BY severity, created_at`,
      [JSON.stringify([stage])]
    );
    return result.rows.map(mapRuleRow);
  }

  async getEnforcementConfig(): Promise<GuardrailEnforcementConfig> {
    const result = await this.pool.query(
      "SELECT mode, block_on_uncertainty, log_all_requests, alert_threshold, updated_at FROM federis_guardrail_enforcement_config WHERE id = true"
    );
    if (result.rows.length === 0) {
      return {
        mode: "MODERATE",
        blockOnUncertainty: false,
        logAllRequests: true,
        alertThreshold: 10,
        updatedAt: new Date(0).toISOString()
      };
    }
    const row = result.rows[0];
    return {
      mode: row.mode as EnforcementMode,
      blockOnUncertainty: row.block_on_uncertainty as boolean,
      logAllRequests: row.log_all_requests as boolean,
      alertThreshold: row.alert_threshold as number,
      updatedAt: (row.updated_at as Date).toISOString()
    };
  }

  async setEnforcementConfig(patch: {
    mode?: string;
    blockOnUncertainty?: boolean;
    logAllRequests?: boolean;
    alertThreshold?: number;
  }): Promise<GuardrailEnforcementConfig> {
    const setClauses: string[] = ["updated_at = now()"];
    const params: unknown[] = [];
    if (patch.mode !== undefined) { params.push(patch.mode); setClauses.push(`mode = $${params.length}`); }
    if (patch.blockOnUncertainty !== undefined) { params.push(patch.blockOnUncertainty); setClauses.push(`block_on_uncertainty = $${params.length}`); }
    if (patch.logAllRequests !== undefined) { params.push(patch.logAllRequests); setClauses.push(`log_all_requests = $${params.length}`); }
    if (patch.alertThreshold !== undefined) { params.push(patch.alertThreshold); setClauses.push(`alert_threshold = $${params.length}`); }

    const result = await this.pool.query(
      `UPDATE federis_guardrail_enforcement_config SET ${setClauses.join(", ")} WHERE id = true
       RETURNING mode, block_on_uncertainty, log_all_requests, alert_threshold, updated_at`,
      params
    );
    const row = result.rows[0];
    return {
      mode: row.mode as EnforcementMode,
      blockOnUncertainty: row.block_on_uncertainty as boolean,
      logAllRequests: row.log_all_requests as boolean,
      alertThreshold: row.alert_threshold as number,
      updatedAt: (row.updated_at as Date).toISOString()
    };
  }

  async recordViolation(entry: GuardrailViolationInput): Promise<void> {
    await this.pool.query(
      `INSERT INTO federis_guardrail_violations
        (rule_id, category, severity, action, tenant_id, user_id, input_snippet, confidence, blocked, flagged_for_review)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        entry.ruleId,
        entry.category,
        entry.severity,
        entry.action,
        entry.tenantId ?? "default",
        entry.userId ?? null,
        entry.inputSnippet ?? null,
        entry.confidence ?? null,
        entry.blocked,
        entry.flaggedForReview ?? false
      ]
    );
    await this.pool.query(
      "UPDATE federis_guardrail_rules SET hit_count = hit_count + 1 WHERE id = $1",
      [entry.ruleId]
    );
  }
}
