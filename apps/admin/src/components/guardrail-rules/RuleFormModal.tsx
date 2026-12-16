import { useState } from "react";

import { createGuardrailRule, updateGuardrailRule } from "../../lib/api.js";
import { CATEGORIES, CLASSIFIER_MODELS, PII_ENTITY_TYPES, RULE_ACTIONS, RULE_TYPES, draftError, rulePayload, type RuleAction, type RuleCategory, type RuleDraft, type RuleType } from "../../lib/guardrail-rules.js";
import { GovButton, GovNotice } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";

// Creates a guardrail rule, or edits one. The fields shown follow the rule
// type: a pattern, keywords, PII entities, a classifier and threshold, or a
// semantic policy.

export function RuleFormModal({
  editingId,
  initial,
  onClose,
  onSaved
}: {
  editingId: string | null;
  initial: RuleDraft;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<RuleDraft>(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof RuleDraft>(key: K, value: RuleDraft[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const usesClassifier = draft.type === "ML_CLASSIFIER" || draft.type === "PROMPT_INJECTION_DETECTOR";

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const problem = draftError(draft);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const payload = rulePayload(draft);
      if (editingId) await updateGuardrailRule(editingId, payload);
      else await createGuardrailRule(payload);
      onClose();
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save rule.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovernanceModal flat wide title={editingId ? "Edit Rule" : "New Rule"} subtitle="A content-safety rule the guardrails engine evaluates on requests and responses." onClose={onClose}>
      <form onSubmit={(event) => void save(event)}>
        <div className="gov-form-grid" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
          <label className="gov-field">
            Rule Name
            <input className="form-input" placeholder="e.g., Aadhaar Redaction Rule" value={draft.name} onChange={(event) => set("name", event.target.value)} />
          </label>
          <label className="gov-field">
            Category
            <select className="form-select" value={draft.category} onChange={(event) => set("category", event.target.value as RuleCategory)}>
              {CATEGORIES.map((category) => (
                <option key={category} value={category}>
                  {category}
                </option>
              ))}
            </select>
          </label>
          <label className="gov-field">
            Type
            <select className="form-select" value={draft.type} onChange={(event) => set("type", event.target.value as RuleType)}>
              {RULE_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </label>
        </div>

        {draft.type === "REGEX" && (
          <label className="gov-field">
            Regex Pattern
            <input className="form-input gov-mono" placeholder="e.g., [A-Z]{5}[0-9]{4}[A-Z]" value={draft.pattern} onChange={(event) => set("pattern", event.target.value)} />
          </label>
        )}
        {draft.type === "KEYWORD_LIST" && (
          <label className="gov-field">
            Keywords
            <textarea className="form-textarea" rows={3} placeholder="One keyword per line, or comma separated" value={draft.keywordsText} onChange={(event) => set("keywordsText", event.target.value)} />
          </label>
        )}
        {draft.type === "PII_DETECTOR" && (
          <div className="gov-field">
            PII Entity Types
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {PII_ENTITY_TYPES.map((entity) => {
                const selected = draft.piiTypes.includes(entity);
                return (
                  <GovButton
                    key={entity}
                    tone={selected ? "info" : "neutral"}
                    aria-pressed={selected}
                    onClick={() => set("piiTypes", selected ? draft.piiTypes.filter((item) => item !== entity) : [...draft.piiTypes, entity])}
                  >
                    {entity}
                  </GovButton>
                );
              })}
            </div>
          </div>
        )}
        {usesClassifier && (
          <div className="gov-form-grid">
            <label className="gov-field">
              Classifier Model
              <select className="form-select" value={draft.modelId} onChange={(event) => set("modelId", event.target.value)}>
                {CLASSIFIER_MODELS.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
            </label>
            <label className="gov-field">
              Decision Threshold ({draft.threshold.toFixed(2)})
              <input type="range" min={0} max={1} step={0.01} value={draft.threshold} onChange={(event) => set("threshold", Number(event.target.value))} />
            </label>
          </div>
        )}
        {draft.type === "SEMANTIC" && (
          <>
            <label className="gov-field">
              Semantic Policy Statement
              <textarea
                className="form-textarea"
                rows={3}
                placeholder="e.g., Detect requests attempting to reveal internal customer risk scores or override RBI guardrails."
                value={draft.semanticPolicy}
                onChange={(event) => set("semanticPolicy", event.target.value)}
              />
            </label>
            <label className="gov-field">
              Similarity Threshold ({draft.threshold.toFixed(2)})
              <input type="range" min={0} max={1} step={0.01} value={draft.threshold} onChange={(event) => set("threshold", Number(event.target.value))} />
            </label>
          </>
        )}

        <label className="gov-field" style={{ maxWidth: 260 }}>
          Action
          <select className="form-select" value={draft.action} onChange={(event) => set("action", event.target.value as RuleAction)}>
            {RULE_ACTIONS.map((action) => (
              <option key={action} value={action}>
                {action}
              </option>
            ))}
          </select>
        </label>
        <label className="gov-field">
          Description
          <input className="form-input" placeholder="Describe what this rule catches and why it exists." value={draft.description} onChange={(event) => set("description", event.target.value)} />
        </label>

        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
            {saving ? "Saving…" : editingId ? "Update Rule" : "Save Rule"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}
