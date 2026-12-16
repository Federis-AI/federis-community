import { useState } from "react";

import { updateGuardrailEnforcementConfig } from "../../lib/api.js";
import { ENFORCEMENT_MODES, type EnforcementMode } from "../../lib/guardrail-rules.js";
import { GovCard, GovSectionHead } from "../governance-ui.js";
import { Tooltip } from "../Tooltip.js";

// The persisted enforcement mode. It drives real enforcement (the guardrails
// engine reads it at request time), so what is selected is what the server
// holds: a failed save puts the previous mode back.

export function EnforcementModeSection({
  mode,
  onChange,
  showToast
}: {
  mode: EnforcementMode;
  onChange: (mode: EnforcementMode) => void;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}) {
  const [saving, setSaving] = useState(false);

  const select = async (next: EnforcementMode) => {
    if (next === mode || saving) return;
    const previous = mode;
    onChange(next);
    setSaving(true);
    try {
      await updateGuardrailEnforcementConfig({ mode: next });
      showToast(`Enforcement mode set to ${next.toLowerCase()}.`, "success");
    } catch (error) {
      onChange(previous);
      showToast(error instanceof Error ? error.message : "Could not save the enforcement mode.", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovCard style={{ marginTop: 14 }}>
      <GovSectionHead
        title={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            Enforcement Mode
            <Tooltip text="How strictly matched rules are enforced, across every rule. It changes what the guardrails engine does on the next request." />
          </span>
        }
      />
      <div className="gov-modes" role="radiogroup" aria-label="Enforcement mode">
        {ENFORCEMENT_MODES.map((option) => (
          <button
            key={option.mode}
            type="button"
            role="radio"
            aria-checked={mode === option.mode}
            className="gov-mode"
            data-selected={mode === option.mode ? "true" : undefined}
            disabled={saving}
            onClick={() => void select(option.mode)}
          >
            <span className="gov-mode__title">
              <span className="gov-mode__radio" aria-hidden="true" />
              {option.label}
            </span>
            <span className="gov-mode__description">{option.description}</span>
          </button>
        ))}
      </div>
    </GovCard>
  );
}
