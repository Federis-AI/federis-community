import type { GuardrailConfig } from "@federis/contracts";
import { useState } from "react";

import { createGuardrail } from "../../lib/api.js";
import { GovButton } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";

// Adds a safety guardrail filter: what it inspects, how it is enforced, and
// what it looks for.

type Action = "ALLOW" | "MASK" | "BLOCK" | "REFUSE" | "REVIEW";
type Severity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
type Stage = "PRE" | "POST";

const parseList = (value: string): string[] =>
  value
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean);

const FILTER_TYPES: ReadonlyArray<[string, string]> = [
  ["pii_masking", "PII Redaction (pii_masking)"],
  ["injection_detection", "Prompt Injection Shield (injection_detection)"],
  ["jailbreak_detection", "Jailbreak Classifier (jailbreak_detection)"],
  ["toxicity_check", "Toxicity Filter (toxicity_check)"],
  ["hallucination_shield", "Hallucination Shield (hallucination_shield)"],
  ["data_leakage", "Data Leakage Detector (data_leakage)"],
  ["custom", "Custom policy filter..."]
];

export function GuardrailFilterModal({
  currentActorId,
  showToast,
  onClose,
  onCreated
}: {
  currentActorId: string;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [stage, setStage] = useState<Stage>("PRE");
  const [type, setType] = useState("pii_masking");
  const [customType, setCustomType] = useState("");
  const [action, setAction] = useState<Action>("BLOCK");
  const [severity, setSeverity] = useState<Severity>("HIGH");
  const [sensitiveTypes, setSensitiveTypes] = useState("AADHAAR, PAN, ACCOUNT");
  const [blockedTerms, setBlockedTerms] = useState("");
  const [deniedTopics, setDeniedTopics] = useState("");
  const [groundingRequired, setGroundingRequired] = useState(false);
  const [tokenizationEnabled, setTokenizationEnabled] = useState(true);
  const [creating, setCreating] = useState(false);

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const effectiveType = type === "custom" ? customType.trim() : type;
    if (!name || !effectiveType) {
      showToast("Please fill in Name and Type.", "error");
      return;
    }
    const sensitiveInfoTypes = parseList(sensitiveTypes) as NonNullable<GuardrailConfig["sensitiveInfoTypes"]>;
    const topics = parseList(deniedTopics);
    const terms = parseList(blockedTerms);
    const isInjection = effectiveType.includes("injection") || effectiveType.includes("jailbreak");
    const safeguardCategories = Array.from(
      new Set([
        ...(sensitiveInfoTypes.length > 0 || effectiveType.includes("pii") ? ["SENSITIVE_INFORMATION"] : []),
        ...(topics.length > 0 ? ["DENIED_TOPICS"] : []),
        ...(terms.length > 0 ? ["WORD_FILTER"] : []),
        ...(groundingRequired || effectiveType.includes("hallucination") ? ["CONTEXTUAL_GROUNDING"] : []),
        ...(isInjection ? ["PROMPT_ATTACK"] : []),
        ...(effectiveType.includes("toxicity") ? ["CONTENT_FILTER"] : [])
      ])
    ) as NonNullable<GuardrailConfig["safeguardCategories"]>;
    setCreating(true);
    try {
      await createGuardrail({
        name,
        stage,
        type: effectiveType,
        status: "ENABLED",
        actorId: currentActorId,
        reason: "Provision new safety guardrail filter",
        enforcementAction: action,
        severity,
        safeguardCategories,
        thresholds: {
          ...(effectiveType.includes("toxicity") ? { toxicity: action === "BLOCK" ? "BLOCK" : "HIGH" } : {}),
          ...(isInjection ? { promptAttack: "BLOCK" } : {}),
          ...(groundingRequired ? { grounding: "HIGH" } : {})
        },
        deniedTopics: topics,
        blockedTerms: terms,
        sensitiveInfoTypes,
        groundingRequired,
        automatedReasoningRequired: false,
        promptAttackDetection: isInjection,
        tokenizationEnabled,
        scope: { tenantIds: [], workspaceIds: [], modelIds: [], regions: [] },
        tags: []
      });
      showToast("Safety guardrail filter created successfully!", "success");
      onClose();
      await onCreated();
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to create guardrail.", "error");
    } finally {
      setCreating(false);
    }
  };

  return (
    <GovernanceModal flat title="Configure Safety Guardrail Filter" subtitle="Create a dynamic guardrail filter for real-time inference inspection." onClose={onClose}>
      <form onSubmit={(event) => void handleCreate(event)}>
        <label className="gov-field">
          Guardrail Name
          <input type="text" className="form-input" placeholder="e.g. Aadhaar Masking Guard" value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="gov-field">
          Inspection Stage
          <select className="form-select" value={stage} onChange={(event) => setStage(event.target.value as Stage)}>
            <option value="PRE">PRE (Pre-inference input filter)</option>
            <option value="POST">POST (Post-inference output scanner)</option>
          </select>
        </label>
        <label className="gov-field">
          Filter Type
          <select className="form-select" value={type} onChange={(event) => setType(event.target.value)}>
            {FILTER_TYPES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {type === "custom" && (
          <label className="gov-field">
            Custom Filter Identifier
            <input type="text" className="form-input" placeholder="e.g. rbi_trade_hours_guard, aml_high_risk_review" value={customType} onChange={(event) => setCustomType(event.target.value)} />
          </label>
        )}
        <div className="gov-form-grid">
          <label className="gov-field">
            Enforcement Action
            <select className="form-select" value={action} onChange={(event) => setAction(event.target.value as Action)}>
              {["BLOCK", "MASK", "REFUSE", "REVIEW", "ALLOW"].map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </label>
          <label className="gov-field">
            Severity
            <select className="form-select" value={severity} onChange={(event) => setSeverity(event.target.value as Severity)}>
              {["LOW", "MEDIUM", "HIGH", "CRITICAL"].map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="gov-field">
          Sensitive Info Types
          <input type="text" className="form-input" placeholder="AADHAAR, PAN, ACCOUNT, EMAIL" value={sensitiveTypes} onChange={(event) => setSensitiveTypes(event.target.value)} />
        </label>
        <label className="gov-field">
          Denied Topics
          <textarea
            className="form-textarea"
            rows={2}
            placeholder="e.g. customer credit score override, unapproved loan eligibility promise"
            value={deniedTopics}
            onChange={(event) => setDeniedTopics(event.target.value)}
          />
        </label>
        <label className="gov-field">
          Blocked Terms / Phrases
          <textarea className="form-textarea" rows={2} placeholder="Comma or newline separated terms." value={blockedTerms} onChange={(event) => setBlockedTerms(event.target.value)} />
        </label>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
          <label className="gov-checkbox">
            <input type="checkbox" checked={groundingRequired} onChange={(event) => setGroundingRequired(event.target.checked)} />
            Require grounded evidence
          </label>
          <label className="gov-checkbox">
            <input type="checkbox" checked={tokenizationEnabled} onChange={(event) => setTokenizationEnabled(event.target.checked)} />
            Tokenize matched identifiers
          </label>
        </div>
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={creating}>
            {creating ? "Adding Guardrail…" : "Add Guardrail Filter"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}
