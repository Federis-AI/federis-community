import { useState } from "react";

import { clearUserQuotaOverride, setUserQuotaOverride } from "../../lib/api.js";
import type { UserTokenRow } from "../../lib/token-usage.js";
import { GovButton, GovNotice } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";

// One user's quota override: a monthly token budget and a request rate that
// replace the department's, and a switch that blocks the user at once.

export type QuotaOverride = { token_budget_monthly: number | null; rate_limit_rpm: number | null } | null;

export function QuotaOverrideModal({ user, override, onClose, onSaved }: { user: UserTokenRow; override: QuotaOverride; onClose: () => void; onSaved: () => Promise<void> }) {
  const [tokenBudget, setTokenBudget] = useState(override?.token_budget_monthly ? String(override.token_budget_monthly) : "");
  const [rateLimit, setRateLimit] = useState(override?.rate_limit_rpm ? String(override.rate_limit_rpm) : "");
  const [enabled, setEnabled] = useState(true);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      onClose();
      await onSaved();
    } catch (err) {
      setError(`${failure}: ${err instanceof Error ? err.message : "unknown error"}.`);
    } finally {
      setBusy(false);
    }
  };

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    void run(
      () =>
        setUserQuotaOverride(user.userId, {
          token_budget_monthly: tokenBudget.trim() === "" ? null : Number(tokenBudget),
          rate_limit_rpm: rateLimit.trim() === "" ? null : Number(rateLimit),
          requests_enabled: enabled,
          ...(reason.trim() ? { reason: reason.trim() } : {})
        }),
      "Could not save this override"
    );
  };

  return (
    <GovernanceModal flat title="Edit Quota Override" subtitle={`${user.displayName} (${user.userId}) · ${user.department}`} onClose={onClose}>
      <form onSubmit={save}>
        <label className="gov-field">
          Monthly token budget (blank = inherit from department)
          <input type="number" min={0} className="form-input" placeholder="e.g. 5000000" value={tokenBudget} onChange={(event) => setTokenBudget(event.target.value)} />
        </label>
        <label className="gov-field">
          Requests per minute (blank = inherit from department)
          <input type="number" min={0} className="form-input" placeholder="e.g. 60" value={rateLimit} onChange={(event) => setRateLimit(event.target.value)} />
        </label>
        <label className="gov-checkbox">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          Requests enabled (uncheck to block this user immediately)
        </label>
        <label className="gov-field" style={{ marginTop: 12 }}>
          Reason
          <input className="form-input" placeholder="e.g. temporary elevated limit for the quarter close" value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions" style={{ justifyContent: "space-between" }}>
          <GovButton disabled={busy} onClick={() => void run(() => clearUserQuotaOverride(user.userId), "Could not clear this override")}>
            Clear override
          </GovButton>
          <span style={{ display: "inline-flex", gap: 8 }}>
            <GovButton disabled={busy} onClick={onClose}>
              Cancel
            </GovButton>
            <GovButton type="submit" tone="info" variant="primary" disabled={busy}>
              {busy ? "Saving…" : "Save override"}
            </GovButton>
          </span>
        </div>
      </form>
    </GovernanceModal>
  );
}
