import { useMemo, useState } from "react";

import { grantModelToUser, revokeModelFromUser } from "../../lib/api.js";
import { MODEL_ACCESS_REASON, fetchUser, type CatalogModel, type GovernedUser } from "../../lib/access.js";
import { GovButton, GovEmpty, GovNotice, GovPill } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { UserPicker } from "./UserPicker.js";

// Granting or revoking a governed user's access to approved models. Each change
// is applied and audited as it is made: there is no separate save.

export function ModelAccessModal({
  initialUser,
  catalogModels,
  showToast,
  onClose,
  onChanged
}: {
  initialUser: GovernedUser | null;
  catalogModels: CatalogModel[];
  showToast: (text: string, type?: "success" | "error" | "info") => void;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [user, setUser] = useState<GovernedUser | null>(initialUser);
  const [reason, setReason] = useState(MODEL_ACCESS_REASON);
  // A composite key, so granting one model does not show every other model's button as busy.
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  const allowed = user?.allowedModels ?? [];
  const grantable = useMemo(() => {
    const query = search.trim().toLowerCase();
    return catalogModels.filter((model) => !allowed.includes(model.id) && (!query || `${model.displayName} ${model.id}`.toLowerCase().includes(query)));
  }, [catalogModels, allowed, search]);

  const change = async (modelId: string, action: "grant" | "revoke") => {
    if (!user) return;
    setBusyKey(`${modelId}:${action}`);
    setError(null);
    try {
      if (action === "grant") await grantModelToUser(user.id, modelId, reason.trim() || undefined);
      else await revokeModelFromUser(user.id, modelId, reason.trim() || undefined);
      showToast(`${action === "grant" ? "Granted" : "Revoked"} access to ${modelId}.`, "success");
      setUser((await fetchUser(user.id)) ?? user);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${action} model access.`);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <GovernanceModal flat wide title="Allow Models" subtitle="Grant or revoke a governed user's access to specific approved models. Each change is applied and audited immediately." onClose={onClose}>
      <div className="gov-field">
        User
        {user ? (
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <strong>{user.name}</strong>
            <span className="gov-meta gov-mono" style={{ margin: 0 }}>{user.id}</span>
            {!initialUser && <GovButton onClick={() => setUser(null)}>Choose another</GovButton>}
          </div>
        ) : (
          <UserPicker pickLabel="Select" onPick={setUser} />
        )}
      </div>
      <label className="gov-field">
        Reason (recorded in the audit trail)
        <input className="form-input" placeholder="Why is this access being changed?" value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>
      {error && <GovNotice tone="danger">{error}</GovNotice>}

      {user ? (
        <>
          <div className="gov-evidence-block">
            <div className="gov-evidence-block__label">Currently allowed ({allowed.length})</div>
            {allowed.length === 0 ? (
              <GovEmpty>This user has no explicitly granted models yet.</GovEmpty>
            ) : (
              <div className="gov-rulepick">
                {allowed.map((modelId) => {
                  const model = catalogModels.find((entry) => entry.id === modelId);
                  return (
                    <div key={modelId} className="gov-rulepick__row" style={{ cursor: "default" }}>
                      <span className="gov-rulepick__name">
                        {model?.displayName ?? modelId} <span className="gov-meta gov-mono" style={{ margin: 0 }}>{modelId}</span>
                      </span>
                      <GovButton tone="danger" disabled={busyKey === `${modelId}:revoke`} onClick={() => void change(modelId, "revoke")}>
                        {busyKey === `${modelId}:revoke` ? "Revoking…" : "Revoke"}
                      </GovButton>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          <div className="gov-evidence-block">
            <div className="gov-evidence-block__label">Grant access to ({grantable.length} available)</div>
            <input className="form-input" style={{ marginBottom: 8 }} placeholder="Search models" aria-label="Search models" value={search} onChange={(event) => setSearch(event.target.value)} />
            {grantable.length === 0 ? (
              <GovEmpty>{search ? "No model matches." : "This user already has every catalog model allowed."}</GovEmpty>
            ) : (
              <div className="gov-rulepick">
                {grantable.map((model) => (
                  <div key={model.id} className="gov-rulepick__row" style={{ cursor: "default" }}>
                    <span className="gov-rulepick__name">
                      {model.displayName} <span className="gov-meta gov-mono" style={{ margin: 0 }}>{model.id}</span>
                    </span>
                    <GovPill>{model.status}</GovPill>
                    <GovButton tone="info" variant="primary" disabled={busyKey === `${model.id}:grant`} onClick={() => void change(model.id, "grant")}>
                      {busyKey === `${model.id}:grant` ? "Granting…" : "Grant"}
                    </GovButton>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      ) : (
        <GovEmpty>Select a user above to manage their model access.</GovEmpty>
      )}
      <div className="gov-modal-actions">
        <GovButton onClick={onClose}>Done</GovButton>
      </div>
    </GovernanceModal>
  );
}
