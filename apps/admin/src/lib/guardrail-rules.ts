import { parseList } from "./lists.js";
import { getApiBaseUrl, getJson, type GuardrailRuleRecord, type GuardrailViolationRecord } from "./api.js";
import type { GovTone } from "../components/governance-ui.js";

// The content-safety rules (GET/POST/PUT/DELETE /api/admin/guardrails/rules),
// their violations and the threat-intel figures, as the Guardrails Rules page
// shows them.

export type RuleCategory = "PII" | "TOXICITY" | "INJECTION" | "DATA_LEAK" | "BIAS";
export type RuleType = "REGEX" | "ML_CLASSIFIER" | "KEYWORD_LIST" | "SEMANTIC" | "PII_DETECTOR" | "PROMPT_INJECTION_DETECTOR";
export type RuleStatus = "ACTIVE" | "DISABLED";
export type RuleAction = "BLOCK" | "REDACT" | "FLAG" | "ALLOW";
export type EnforcementMode = "STRICT" | "MODERATE" | "PERMISSIVE";

export const CATEGORIES: readonly RuleCategory[] = ["PII", "TOXICITY", "INJECTION", "DATA_LEAK", "BIAS"];
export const RULE_TYPES: readonly RuleType[] = ["REGEX", "ML_CLASSIFIER", "KEYWORD_LIST", "SEMANTIC", "PII_DETECTOR", "PROMPT_INJECTION_DETECTOR"];
export const RULE_ACTIONS: readonly RuleAction[] = ["BLOCK", "REDACT", "FLAG", "ALLOW"];
export const PII_ENTITY_TYPES = ["AADHAAR", "PAN", "ACCOUNT", "EMAIL", "PHONE", "PASSPORT", "API_KEY", "SECRET_MARKER", "CUSTOM_REGEX"] as const;
export const CLASSIFIER_MODELS = [
  "federis-safety-classifier-v1",
  "federis-prompt-injection-v1",
  "federis-toxicity-classifier-v1",
  "federis-bias-classifier-v1",
  "custom-classifier-endpoint"
] as const;

export const ENFORCEMENT_MODES: ReadonlyArray<{ mode: EnforcementMode; label: string; description: string }> = [
  { mode: "STRICT", label: "Strict", description: "Every matched rule blocks — FLAG and REDACT rules escalate to BLOCK. Enforces on weaker signals too." },
  { mode: "MODERATE", label: "Moderate", description: "Each rule takes its own configured action: BLOCK, REDACT or FLAG." },
  { mode: "PERMISSIVE", label: "Permissive", description: "BLOCK rules only flag for review and the request continues. REDACT still redacts. Acts on strong signals only." }
];

export type GuardrailRule = {
  id: string;
  name: string;
  category: RuleCategory;
  type: RuleType;
  status: RuleStatus;
  action: RuleAction;
  triggerCount: number;
  lastTriggered: string | null;
  pattern?: string | undefined;
  keywords?: string[] | undefined;
  modelId?: string | null;
  threshold?: number | null;
  description: string;
  createdAt: string;
};

export type Violation = {
  id: string;
  timestamp: string;
  ruleMatched: string;
  ruleName: string | null;
  ruleCategory: RuleCategory;
  inputSnippet: string;
  actionTaken: RuleAction;
  tenant: string;
};

export type TestResult = { ruleId: string; ruleName: string; category: RuleCategory; action: RuleAction; status: RuleStatus };

export const toRule = (record: GuardrailRuleRecord): GuardrailRule => ({
  id: record.id,
  name: record.name,
  category: record.category as RuleCategory,
  type: record.type as RuleType,
  status: record.enabled ? "ACTIVE" : "DISABLED",
  description: record.description ?? "",
  pattern: record.pattern ?? "",
  keywords: record.keywords ?? [],
  modelId: record.modelId,
  threshold: record.threshold,
  action: record.action as RuleAction,
  triggerCount: record.hitCount,
  lastTriggered: record.updatedAt ?? null,
  createdAt: record.createdAt
});

export const toViolation = (record: GuardrailViolationRecord): Violation => ({
  id: record.id,
  timestamp: record.timestamp,
  ruleMatched: record.ruleId,
  ruleName: record.ruleName,
  ruleCategory: record.category as RuleCategory,
  inputSnippet: record.inputSnippet,
  actionTaken: record.action as RuleAction,
  tenant: record.tenantId
});

export const categoryTone = (category: RuleCategory): GovTone => ({ PII: "indigo", TOXICITY: "danger", INJECTION: "warning", DATA_LEAK: "purple", BIAS: "info" }[category] as GovTone);
export const actionTone = (action: RuleAction): GovTone => ({ BLOCK: "danger", REDACT: "info", FLAG: "warning", ALLOW: "neutral" }[action] as GovTone);

export const words = (value: string): string => value.replace(/_/g, " ");

export const ruleConfigSummary = (rule: GuardrailRule): string => {
  if (rule.type === "REGEX") return rule.pattern ? `Pattern: ${rule.pattern}` : "No regex pattern configured";
  if (rule.type === "KEYWORD_LIST") return rule.keywords?.length ? `${rule.keywords.length} keyword(s)` : "No keywords configured";
  if (rule.type === "PII_DETECTOR") return rule.keywords?.length ? `Entities: ${rule.keywords.join(", ")}` : "Built-in PII entities";
  if (rule.type === "ML_CLASSIFIER") return `${rule.modelId || "classifier"} @ ${(rule.threshold ?? 0.85).toFixed(2)}`;
  if (rule.type === "SEMANTIC") return `${rule.pattern || "semantic policy"} @ ${(rule.threshold ?? 0.8).toFixed(2)}`;
  if (rule.type === "PROMPT_INJECTION_DETECTOR") return `${rule.modelId || "prompt-injection-detector"} @ ${(rule.threshold ?? 0.9).toFixed(2)}`;
  return "Configured";
};

// ── The rule form ──────────────────────────────────────────────────────────

export type RuleDraft = {
  name: string;
  category: RuleCategory;
  type: RuleType;
  pattern: string;
  keywordsText: string;
  modelId: string;
  threshold: number;
  semanticPolicy: string;
  piiTypes: string[];
  action: RuleAction;
  appliesTo: string[];
  description: string;
};

export const DEFAULT_RULE_DRAFT: RuleDraft = {
  name: "",
  category: "PII",
  type: "REGEX",
  pattern: "",
  keywordsText: "",
  modelId: "federis-safety-classifier-v1",
  threshold: 0.85,
  semanticPolicy: "",
  piiTypes: ["AADHAAR"],
  action: "BLOCK",
  appliesTo: ["INPUT", "OUTPUT"],
  description: ""
};

export const draftFromRule = (rule: GuardrailRule): RuleDraft => ({
  ...DEFAULT_RULE_DRAFT,
  name: rule.name,
  category: rule.category,
  type: rule.type,
  pattern: rule.type === "REGEX" ? rule.pattern ?? "" : "",
  keywordsText: rule.type === "KEYWORD_LIST" ? (rule.keywords ?? []).join(", ") : "",
  modelId: rule.modelId ?? DEFAULT_RULE_DRAFT.modelId,
  threshold: rule.threshold ?? DEFAULT_RULE_DRAFT.threshold,
  semanticPolicy: rule.type === "SEMANTIC" ? rule.pattern ?? "" : "",
  piiTypes: rule.type === "PII_DETECTOR" ? rule.keywords ?? ["AADHAAR"] : DEFAULT_RULE_DRAFT.piiTypes,
  action: rule.action,
  description: rule.description
});

export type RulePayload = Omit<GuardrailRuleRecord, "id" | "hitCount" | "createdAt" | "updatedAt">;

export const rulePayload = (draft: RuleDraft): RulePayload => {
  const payload: RulePayload = {
    name: draft.name.trim(),
    type: draft.type,
    category: draft.category,
    description: draft.description.trim(),
    pattern: null,
    keywords: null,
    modelId: null,
    threshold: null,
    action: draft.action,
    severity: draft.action === "BLOCK" ? "HIGH" : "MEDIUM",
    enabled: true,
    appliesTo: draft.appliesTo
  };
  if (draft.type === "REGEX") {
    payload.pattern = draft.pattern.trim();
  } else if (draft.type === "KEYWORD_LIST") {
    payload.keywords = parseList(draft.keywordsText);
  } else if (draft.type === "PII_DETECTOR") {
    payload.keywords = draft.piiTypes;
  } else if (draft.type === "ML_CLASSIFIER" || draft.type === "PROMPT_INJECTION_DETECTOR") {
    payload.modelId = draft.modelId.trim();
    payload.threshold = draft.threshold;
  } else if (draft.type === "SEMANTIC") {
    payload.pattern = draft.semanticPolicy.trim();
    payload.threshold = draft.threshold;
  }
  return payload;
};

/** What is wrong with the draft, or null when it can be saved. */
export const draftError = (draft: RuleDraft): string | null => {
  if (!draft.name.trim()) return "Rule name is required.";
  if (draft.type === "REGEX") {
    if (!draft.pattern.trim()) return "Regex pattern is required for REGEX rules.";
    try {
      new RegExp(draft.pattern);
    } catch {
      return "Regex pattern is invalid.";
    }
  }
  if (draft.type === "KEYWORD_LIST" && parseList(draft.keywordsText).length === 0) return "At least one keyword is required for KEYWORD_LIST rules.";
  if (draft.type === "PII_DETECTOR" && draft.piiTypes.length === 0) return "Select at least one PII entity type.";
  if ((draft.type === "ML_CLASSIFIER" || draft.type === "PROMPT_INJECTION_DETECTOR") && !draft.modelId.trim()) return "Model ID is required for classifier rules.";
  if (draft.type === "SEMANTIC" && !draft.semanticPolicy.trim()) return "Semantic policy statement is required for SEMANTIC rules.";
  if (["ML_CLASSIFIER", "PROMPT_INJECTION_DETECTOR", "SEMANTIC"].includes(draft.type) && (draft.threshold < 0 || draft.threshold > 1)) return "Threshold must be between 0 and 1.";
  return null;
};

// ── Threat intel ───────────────────────────────────────────────────────────

export type JailbreakStats = {
  windowDays: number;
  totalAttempts: number;
  byCategory: Array<{ category: string; count: number }>;
  trend: Array<{ date: string; count: number }>;
};

const REQUEST_TIMEOUT_MS = 15_000;

export const fetchJailbreakStats = (days: number): Promise<JailbreakStats> =>
  getJson<JailbreakStats>(`${getApiBaseUrl()}/api/admin/guardrails/jailbreak-stats?days=${encodeURIComponent(String(days))}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
