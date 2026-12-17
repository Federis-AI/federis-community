import { Plus } from "lucide-react";
import { useEffect, useState } from "react";

import { createPlatformApiKey, updatePlatformApiKey } from "../../lib/api.js";
import {
  API_KEY_ALERT_TEXT,
  KEY_APPLICATIONS,
  entitlementSummary,
  fetchApiKeyAlerts,
  parseEntitlementList,
  type ApiKeyAlert,
  type ApiKeyRecord,
  type GovernedUser
} from "../../lib/access.js";
import { ConfirmModal } from "../ConfirmModal.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { UserPicker } from "./UserPicker.js";

// API access keys: the credentials workloads use to reach the gateway. A key's
// secret is shown once, when it is issued or rotated.

type Toast = (text: string, type?: "success" | "error" | "info") => void;
type Issued = { rawKey: string; keyId: string };

/** Models, workspaces and expiry a key is limited to (blank = not restricted). */
export function EntitlementFields({
  models,
  workspaces,
  expires,
  onModels,
  onWorkspaces,
  onExpires
}: {
  models: string;
  workspaces: string;
  expires: string;
  onModels: (value: string) => void;
  onWorkspaces: (value: string) => void;
  onExpires: (value: string) => void;
}) {
  return (
    <div className="gov-form-grid">
      <label className="gov-field">
        Allowed models
        <input className="form-input" placeholder="Any model (or e.g. federis-secure-mini)" value={models} onChange={(event) => onModels(event.target.value)} />
      </label>
      <label className="gov-field">
        Allowed workspaces
        <input className="form-input" placeholder="Any workspace (or workspace ids)" value={workspaces} onChange={(event) => onWorkspaces(event.target.value)} />
      </label>
      <label className="gov-field">
        Expires on
        <input type="date" className="form-input" value={expires} onChange={(event) => onExpires(event.target.value)} />
      </label>
    </div>
  );
}

const expiryFromDate = (value: string): string | undefined =>
  value ? new Date(`${value}T23:59:59Z`).toISOString() : undefined;

function EntitlementsModal({ apiKey, currentActorId, showToast, onClose, onSaved }: { apiKey: ApiKeyRecord; currentActorId: string; showToast: Toast; onClose: () => void; onSaved: () => Promise<void> }) {
  const [models, setModels] = useState((apiKey.allowedModels ?? []).join(", "));
  const [workspaces, setWorkspaces] = useState((apiKey.allowedWorkspaceIds ?? []).join(", "));
  const [expires, setExpires] = useState(apiKey.expiresAt?.slice(0, 10) ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await updatePlatformApiKey(apiKey.id, {
        action: "update_entitlements",
        allowedModels: parseEntitlementList(models),
        allowedWorkspaceIds: parseEntitlementList(workspaces),
        expiresAt: expiryFromDate(expires) ?? null,
        actorId: currentActorId,
        reason: "Update API key entitlements via console"
      });
      showToast("Key entitlements updated.", "success");
      onClose();
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update the key's entitlements.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovernanceModal flat title={`Entitlements — ${apiKey.label}`} subtitle="Requests made with this key can only reach these models and workspaces. Leave a field blank for no restriction." onClose={onClose}>
      <form onSubmit={(event) => void save(event)}>
        <EntitlementFields models={models} workspaces={workspaces} expires={expires} onModels={setModels} onWorkspaces={setWorkspaces} onExpires={setExpires} />
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
            {saving ? "Saving…" : "Save entitlements"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}

export function IssuedKeyModal({ credential, onClose }: { credential: Issued; onClose: () => void }) {
  return (
    <GovernanceModal flat title="Copy the access key now" subtitle="It is shown once. Only its hash is kept, so it cannot be shown again." onClose={onClose}>
      <div className="gov-field">
        Key
        <code className="gov-code gov-hash" style={{ padding: 10 }}>{credential.rawKey}</code>
      </div>
      <p className="gov-meta">Key id: <span className="gov-mono">{credential.keyId}</span></p>
      <div className="gov-modal-actions">
        <GovButton onClick={() => void navigator.clipboard?.writeText(credential.rawKey)}>Copy</GovButton>
        <GovButton tone="info" variant="primary" onClick={onClose}>
          I have copied it
        </GovButton>
      </div>
    </GovernanceModal>
  );
}

function ProvisionKeyModal({ currentActorId, showToast, onClose, onIssued }: { currentActorId: string; showToast: Toast; onClose: () => void; onIssued: (credential: Issued | undefined) => Promise<void> }) {
  const [label, setLabel] = useState("");
  const [owner, setOwner] = useState("");
  const [actingUser, setActingUser] = useState<GovernedUser | null>(null);
  const [applicationId, setApplicationId] = useState("");
  const [monthlyLimit, setMonthlyLimit] = useState(60000);
  const [models, setModels] = useState("");
  const [workspaces, setWorkspaces] = useState("");
  const [expires, setExpires] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!label.trim() || !owner.trim() || !applicationId) {
      setError("Please fill in the label, the owner and the target application.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const response = await createPlatformApiKey({
        label: label.trim(),
        owner: owner.trim(),
        monthlyLimit,
        applicationId,
        scopes: ["query:run"],
        allowedModels: parseEntitlementList(models),
        allowedWorkspaceIds: parseEntitlementList(workspaces),
        ...(expiryFromDate(expires) ? { expiresAt: expiryFromDate(expires) } : {}),
        ...(actingUser ? { actingUserId: actingUser.id } : {}),
        actorId: currentActorId,
        reason: "Provision new platform application access key"
      });
      showToast("API key created successfully!", "success");
      onClose();
      await onIssued(response.issuedCredential);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create API key.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovernanceModal flat title="Provision App/API Access Key" subtitle="Calls made with the key use the model access, clearance and budget of the user it acts as." onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <label className="gov-field">
          Key Descriptive Label
          <input className="form-input" placeholder="e.g. Core Banking Risk Ingestion" value={label} onChange={(event) => setLabel(event.target.value)} required />
        </label>
        <label className="gov-field">
          Owner App / Developer ID
          <input className="form-input" placeholder="e.g. banking-risk-adapter" value={owner} onChange={(event) => setOwner(event.target.value)} required />
        </label>
        <div className="gov-field">
          Acts as (user for API calls)
          {actingUser ? (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
              <strong>{actingUser.name}</strong> <span className="gov-meta" style={{ margin: 0 }}>{actingUser.department}</span>
              <GovButton onClick={() => setActingUser(null)}>Clear</GovButton>
            </span>
          ) : (
            <>
              <span className="gov-meta" style={{ fontWeight: 400 }}>Me — the admin creating this key. Search to choose another user.</span>
              <UserPicker pickLabel="Act as" onPick={setActingUser} />
            </>
          )}
        </div>
        <div className="gov-form-grid">
          <label className="gov-field">
            Target Application
            <select className="form-select" value={applicationId} onChange={(event) => setApplicationId(event.target.value)} required>
              <option value="">— Select application —</option>
              {KEY_APPLICATIONS.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="gov-field">
            Monthly Rate Limit (requests / month)
            <input type="number" min={1} className="form-input" value={monthlyLimit} onChange={(event) => setMonthlyLimit(Number(event.target.value))} required />
          </label>
        </div>
        <EntitlementFields models={models} workspaces={workspaces} expires={expires} onModels={setModels} onWorkspaces={setWorkspaces} onExpires={setExpires} />
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
            {saving ? "Generating…" : "Generate Access Key"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}

export function KeysTab({ keys, currentActorId, showToast, onChanged }: { keys: ApiKeyRecord[]; currentActorId: string; showToast: Toast; onChanged: () => Promise<void> }) {
  const [provisioning, setProvisioning] = useState(false);
  const [issued, setIssued] = useState<Issued | null>(null);
  const [revoking, setRevoking] = useState<ApiKeyRecord | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editing, setEditing] = useState<ApiKeyRecord | null>(null);
  const [alerts, setAlerts] = useState<ApiKeyAlert[]>([]);

  useEffect(() => {
    let active = true;
    fetchApiKeyAlerts()
      .then((response) => {
        if (active) setAlerts(response.alerts ?? []);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [keys]);

  const act = async (key: ApiKeyRecord, action: "revoke" | "rotate") => {
    setBusyId(key.id);
    try {
      const response = await updatePlatformApiKey(key.id, { action, actorId: currentActorId, reason: `${action.toUpperCase()} key via console` });
      showToast(action === "revoke" ? "API key revoked." : "API key rotated.", "success");
      if (response.issuedCredential) setIssued(response.issuedCredential);
      setRevoking(null);
      await onChanged();
    } catch (err) {
      showToast(err instanceof Error ? err.message : `Failed to ${action} the API key.`, "error");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <GovCard>
      <GovSectionHead
        title="Governed API Access Keys"
        description="Credentials utilized by workloads connecting to the gateway endpoints."
        actions={
          <GovButton tone="info" variant="primary" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setProvisioning(true)}>
            Provision API Key
          </GovButton>
        }
      />
      {alerts.length > 0 && (
        <GovNotice tone="warning">
          {alerts.length} key alert{alerts.length === 1 ? "" : "s"}:{" "}
          {alerts
            .slice(0, 5)
            .map((alert) => `${keys.find((key) => key.id === alert.keyId)?.label ?? alert.keyId} — ${API_KEY_ALERT_TEXT[alert.alertType]}`)
            .join("; ")}
        </GovNotice>
      )}
      {keys.length === 0 ? (
        <GovEmpty>No API keys have been provisioned.</GovEmpty>
      ) : (
        <GovTable minWidth={720}>
          <thead>
            <tr>
              <th>Key ID</th>
              <th>Label Name</th>
              <th>Owner / Workload</th>
              <th>Monthly Quota Limit</th>
              <th>Entitlements</th>
              <th>Status</th>
              <th style={{ textAlign: "right" }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {keys.map((key) => {
              const revoked = key.status === "REVOKED";
              return (
                <tr key={key.id} className="gov-request-row">
                  <td className="gov-mono" style={{ fontSize: 12 }}>{key.id}</td>
                  <td>
                    <strong>{key.label}</strong>
                  </td>
                  <td>{key.owner}</td>
                  <td>{key.monthlyLimit.toLocaleString()} reqs/mo</td>
                  <td className="gov-meta" style={{ margin: 0 }}>{entitlementSummary(key)}</td>
                  <td>
                    <GovPill tone={key.status === "ACTIVE" ? "success" : revoked ? "danger" : "warning"}>{key.status}</GovPill>
                  </td>
                  <td>
                    <div className="gov-row-actions">
                      {!revoked && (
                        <GovButton disabled={busyId === key.id} onClick={() => setEditing(key)}>
                          Entitlements
                        </GovButton>
                      )}
                      <GovButton disabled={busyId === key.id} onClick={() => void act(key, "rotate")}>
                        {revoked ? "Reissue" : "Rotate"}
                      </GovButton>
                      {!revoked && (
                        <GovButton tone="danger" disabled={busyId === key.id} onClick={() => setRevoking(key)}>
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
      )}
      {provisioning && <ProvisionKeyModal currentActorId={currentActorId} showToast={showToast} onClose={() => setProvisioning(false)} onIssued={async (credential) => { if (credential) setIssued(credential); await onChanged(); }} />}
      {editing && <EntitlementsModal apiKey={editing} currentActorId={currentActorId} showToast={showToast} onClose={() => setEditing(null)} onSaved={onChanged} />}
      {issued && <IssuedKeyModal credential={issued} onClose={() => setIssued(null)} />}
      {revoking && <ConfirmModal title="Revoke API key" message={`Revoke ${revoking.label}? Workloads using it stop working straight away. It can be reissued later.`} confirmLabel="Revoke key" busyLabel="Revoking…" onConfirm={() => act(revoking, "revoke")} onClose={() => setRevoking(null)} />}
    </GovCard>
  );
}
