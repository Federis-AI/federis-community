import { Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import {
  API_KEY_ALERT_TEXT,
  PERSONAL_KEY_SCOPES,
  createMyApiKey,
  entitlementSummary,
  fetchMyApiKeyAlerts,
  fetchMyApiKeys,
  parseEntitlementList,
  revokeMyApiKey,
  type ApiKeyAlert,
  type MyApiKey
} from "../../lib/access.js";
import { ConfirmModal } from "../ConfirmModal.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { EntitlementFields, IssuedKeyModal } from "./KeysTab.js";

// My API keys: the signed-in user's own keys. Each acts only as them, so it
// never reaches more than they can; nobody else sees these keys.

type Toast = (text: string, type?: "success" | "error" | "info") => void;

function CreateMyKeyModal({ onClose, onIssued }: { onClose: () => void; onIssued: (credential: { keyId: string; rawKey: string }) => Promise<void> }) {
  const [label, setLabel] = useState("");
  const [scopes, setScopes] = useState<string[]>(["query:run"]);
  const [models, setModels] = useState("");
  const [workspaces, setWorkspaces] = useState("");
  const [expires, setExpires] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const toggle = (scope: string) =>
    setScopes((current) => (current.includes(scope) ? current.filter((value) => value !== scope) : [...current, scope]));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!label.trim() || scopes.length === 0) {
      setError("Give the key a label and at least one permission.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const response = await createMyApiKey({
        label: label.trim(),
        scopes,
        allowed_models: parseEntitlementList(models),
        allowed_workspace_ids: parseEntitlementList(workspaces),
        ...(expires ? { expires_at: new Date(`${expires}T23:59:59Z`).toISOString() } : {})
      });
      onClose();
      await onIssued(response.credential);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create the key.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovernanceModal flat title="Create a personal API key" subtitle="Calls made with it act as you, with your access. Without an expiry date it expires in a year." onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <label className="gov-field">
          Label
          <input className="form-input" placeholder="e.g. Notebook on my laptop" value={label} onChange={(event) => setLabel(event.target.value)} required />
        </label>
        <fieldset className="gov-field" style={{ border: 0, padding: 0 }}>
          Permissions
          {PERSONAL_KEY_SCOPES.map(([scope, text]) => (
            <label key={scope} style={{ display: "flex", gap: 8, alignItems: "center", fontWeight: 400 }}>
              <input type="checkbox" checked={scopes.includes(scope)} onChange={() => toggle(scope)} /> {text}
            </label>
          ))}
        </fieldset>
        <EntitlementFields models={models} workspaces={workspaces} expires={expires} onModels={setModels} onWorkspaces={setWorkspaces} onExpires={setExpires} />
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
            {saving ? "Creating…" : "Create key"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}

export function MyApiKeyList({ keys, alerts, busyId, onRevoke }: { keys: MyApiKey[]; alerts: ApiKeyAlert[]; busyId: string | null; onRevoke: (key: MyApiKey) => void }) {
  if (keys.length === 0) return <GovEmpty>You have no personal API keys.</GovEmpty>;
  return (
    <GovTable minWidth={680}>
      <thead>
        <tr>
          <th>Label</th>
          <th>Key</th>
          <th>Entitlements</th>
          <th>Used this month</th>
          <th>Status</th>
          <th style={{ textAlign: "right" }}>Actions</th>
        </tr>
      </thead>
      <tbody>
        {keys.map((key) => {
          const revoked = key.status === "REVOKED";
          const keyAlerts = alerts.filter((alert) => alert.keyId === key.id);
          return (
            <tr key={key.id} className="gov-request-row">
              <td>
                <strong>{key.label}</strong>
                {keyAlerts.map((alert) => (
                  <GovPill key={alert.alertId} tone="warning">
                    {API_KEY_ALERT_TEXT[alert.alertType]}
                  </GovPill>
                ))}
              </td>
              <td className="gov-mono" style={{ fontSize: 12 }}>{key.keyPrefix}…</td>
              <td className="gov-meta" style={{ margin: 0 }}>{entitlementSummary(key)}</td>
              <td>
                {key.monthlyUsage.toLocaleString()} / {key.monthlyLimit.toLocaleString()}
              </td>
              <td>
                <GovPill tone={revoked ? "danger" : "success"}>{key.status}</GovPill>
              </td>
              <td>
                <div className="gov-row-actions">
                  {!revoked && (
                    <GovButton tone="danger" disabled={busyId === key.id} onClick={() => onRevoke(key)}>
                      Revoke
                    </GovButton>
                  )}
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </GovTable>
  );
}

export function MyApiKeysTab({ showToast }: { showToast: Toast }) {
  const [keys, setKeys] = useState<MyApiKey[]>([]);
  const [alerts, setAlerts] = useState<ApiKeyAlert[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState<{ keyId: string; rawKey: string } | null>(null);
  const [revoking, setRevoking] = useState<MyApiKey | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [mine, mineAlerts] = await Promise.all([fetchMyApiKeys(), fetchMyApiKeyAlerts()]);
      setKeys(mine.data);
      setAlerts(mineAlerts.data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load your API keys.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const revoke = async (key: MyApiKey) => {
    setBusyId(key.id);
    try {
      await revokeMyApiKey(key.id);
      showToast("API key revoked.", "success");
      setRevoking(null);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to revoke the key.", "error");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <GovCard>
      <GovSectionHead
        title="My API keys"
        description="Your own keys for scripts and tools. Each acts as you and can be narrowed to some models and workspaces; only you can see them."
        actions={
          <GovButton tone="info" variant="primary" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setCreating(true)}>
            Create key
          </GovButton>
        }
      />
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      <MyApiKeyList keys={keys} alerts={alerts} busyId={busyId} onRevoke={setRevoking} />
      {creating && (
        <CreateMyKeyModal
          onClose={() => setCreating(false)}
          onIssued={async (credential) => {
            setIssued(credential);
            await load();
          }}
        />
      )}
      {issued && <IssuedKeyModal credential={issued} onClose={() => setIssued(null)} />}
      {revoking && (
        <ConfirmModal
          title="Revoke API key"
          message={`Revoke ${revoking.label}? Anything using it stops working straight away.`}
          confirmLabel="Revoke key"
          busyLabel="Revoking…"
          onConfirm={() => revoke(revoking)}
          onClose={() => setRevoking(null)}
        />
      )}
    </GovCard>
  );
}
