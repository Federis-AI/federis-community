import { useCallback, useEffect, useState } from "react";

import { addEgressRule, checkEgressUrl, fetchEgressPolicy, removeEgressRule, setEgressMode, type EgressMode, type EgressPolicy, type EgressRule } from "../../lib/api.js";
import { egressModeTone } from "../../lib/settings.js";
import { timeAgo } from "../../lib/time-ago.js";
import { ConfirmModal } from "../ConfirmModal.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { LabelWithHelp } from "../Tooltip.js";

// Which outside addresses the platform may call: the mode, the rules, and a
// check of any URL against them.

const MODES: ReadonlyArray<{ id: EgressMode; label: string }> = [
  { id: "permissive", label: "Permissive (allow all)" },
  { id: "denylist", label: "Denylist (allow except listed)" },
  { id: "allowlist", label: "Allowlist (deny except listed)" }
];

export function EgressPolicySection({ canManage, showToast }: { canManage: boolean; showToast: (text: string, type?: "success" | "error" | "info") => void }) {
  const [policy, setPolicy] = useState<EgressPolicy | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [pattern, setPattern] = useState("");
  const [action, setAction] = useState<"ALLOW" | "DENY">("DENY");
  const [reason, setReason] = useState("");
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<EgressRule | null>(null);
  const [url, setUrl] = useState("");
  const [checking, setChecking] = useState(false);
  const [verdict, setVerdict] = useState<{ allowed: boolean; reason: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setPolicy(await fetchEgressPolicy());
    } catch (err) {
      setError(err instanceof Error ? err.message : "The egress policy could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const changeMode = async (mode: EgressMode) => {
    try {
      setPolicy(await setEgressMode(mode));
      setVerdict(null);
      showToast(`Egress policy mode set to ${mode}.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "The mode could not be changed.", "error");
    }
  };

  const add = async (event: React.FormEvent) => {
    event.preventDefault();
    setAdding(true);
    try {
      await addEgressRule({ pattern: pattern.trim(), action, reason: reason.trim() });
      showToast(`Rule for ${pattern.trim()} added.`);
      setPattern("");
      setReason("");
      setVerdict(null);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "The rule could not be added.", "error");
    } finally {
      setAdding(false);
    }
  };

  const check = async (event: React.FormEvent) => {
    event.preventDefault();
    setChecking(true);
    setVerdict(null);
    try {
      setVerdict(await checkEgressUrl(url.trim()));
    } catch (err) {
      showToast(err instanceof Error ? err.message : "The URL could not be checked.", "error");
    } finally {
      setChecking(false);
    }
  };

  return (
    <GovCard as="section" aria-label="Egress URL policy" style={{ margin: 0 }}>
      <GovSectionHead title="Egress URL Policy" description="Which outside addresses the platform may call. Sovereign profiles start as a denylist of known external APIs." />
      {error && (
        <GovNotice tone="danger" action={<GovButton onClick={() => void load()}>Retry</GovButton>}>
          Could not load the egress policy: {error}
        </GovNotice>
      )}
      {loading && !policy && <div className="skeleton-card" style={{ height: 120 }} aria-busy="true" aria-label="Loading egress policy" />}
      {policy && (
        <>
          <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
            <LabelWithHelp label="Current mode" tooltip="Permissive: all egress allowed. Allowlist: only listed ALLOW patterns. Denylist: everything except listed DENY patterns." />
            <GovPill tone={egressModeTone(policy.mode)}>{policy.mode.toUpperCase()}</GovPill>
            {canManage && (
              <select className="gov-select" aria-label="Egress mode" value={policy.mode} onChange={(event) => void changeMode(event.target.value as EgressMode)}>
                {MODES.map((mode) => (
                  <option key={mode.id} value={mode.id}>{mode.label}</option>
                ))}
              </select>
            )}
          </div>

          {policy.rules.length === 0 ? (
            <GovEmpty>No egress rules configured.</GovEmpty>
          ) : (
            <GovTable minWidth={720}>
              <thead>
                <tr>
                  <th>Pattern</th>
                  <th>Action</th>
                  <th>Reason</th>
                  <th>Added by</th>
                  <th>Added</th>
                  {canManage && <th aria-label="Remove" />}
                </tr>
              </thead>
              <tbody>
                {policy.rules.map((rule) => (
                  <tr key={rule.id}>
                    <td className="gov-mono">{rule.pattern}</td>
                    <td><GovPill tone={rule.action === "ALLOW" ? "success" : "danger"}>{rule.action}</GovPill></td>
                    <td style={{ color: "var(--text-secondary)" }}>{rule.reason}</td>
                    <td style={{ color: "var(--text-muted)" }}>{rule.addedBy}</td>
                    <td style={{ color: "var(--text-muted)" }} title={new Date(rule.createdAt).toLocaleString()}>{timeAgo(rule.createdAt)}</td>
                    {canManage && (
                      <td style={{ textAlign: "right" }}>
                        <GovButton tone="danger" onClick={() => setRemoving(rule)} aria-label={`Remove rule for ${rule.pattern}`}>Remove</GovButton>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </GovTable>
          )}

          {canManage && (
            <form onSubmit={(event) => void add(event)} style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--gov-border)" }}>
              <LabelWithHelp label="Add rule" tooltip="A hostname, a wildcard (*.example.com) or a URL. It is matched against the host of an outbound call." />
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 180px), 1fr))", gap: 8, alignItems: "stretch", marginTop: 8 }}>
                <label className="gov-field" style={{ margin: 0 }}>Hostname / pattern
                  <input className="form-input" value={pattern} onChange={(event) => setPattern(event.target.value)} placeholder="e.g. api.example.com or *.openai.com" maxLength={255} />
                </label>
                <label className="gov-field" style={{ margin: 0 }}>Action
                  <select className="form-select" value={action} onChange={(event) => setAction(event.target.value as "ALLOW" | "DENY")}>
                    <option value="DENY">DENY</option>
                    <option value="ALLOW">ALLOW</option>
                  </select>
                </label>
                <label className="gov-field" style={{ margin: 0 }}>Reason
                  <input className="form-input" value={reason} onChange={(event) => setReason(event.target.value)} placeholder="e.g. External LLM, blocked by policy" maxLength={500} />
                </label>
                <div className="gov-field" style={{ margin: 0 }}>
                  <span aria-hidden="true">&nbsp;</span>
                  <GovButton type="submit" variant="primary" style={{ flex: 1, justifyContent: "center" }} disabled={adding || !pattern.trim() || !reason.trim()}>{adding ? "Adding…" : "Add rule"}</GovButton>
                </div>
              </div>
            </form>
          )}

          <form onSubmit={(event) => void check(event)} style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--gov-border)" }}>
            <LabelWithHelp label="Test URL" tooltip="Asks the current policy whether the platform could call this address. Nothing is called." />
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <input className="form-input" style={{ flex: 1 }} aria-label="URL to test" value={url} onChange={(event) => { setUrl(event.target.value); setVerdict(null); }} placeholder="e.g. https://api.openai.com/v1/chat/completions" />
              <GovButton type="submit" disabled={checking || !url.trim()}>{checking ? "Testing…" : "Test URL"}</GovButton>
            </div>
            {verdict && (
              <div style={{ marginTop: 10 }}>
                <GovNotice tone={verdict.allowed ? "success" : "danger"}>
                  <strong>{verdict.allowed ? "ALLOWED" : "BLOCKED"}</strong> {verdict.reason}
                </GovNotice>
              </div>
            )}
          </form>
        </>
      )}

      {removing && (
        <ConfirmModal
          title="Remove egress rule"
          message={`Remove the ${removing.action} rule for ${removing.pattern}? Calls to it follow the mode's default afterwards.`}
          confirmLabel="Remove rule"
          busyLabel="Removing…"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            try {
              await removeEgressRule(removing.id);
              showToast(`Rule for ${removing.pattern} removed.`);
              setRemoving(null);
              await load();
            } catch (err) {
              showToast(err instanceof Error ? err.message : "The rule could not be removed.", "error");
              setRemoving(null);
            }
          }}
        />
      )}
    </GovCard>
  );
}
