import { Plus } from "lucide-react";
import { useState } from "react";

import { createPlatformRole, deletePlatformRole, mutatePlatformRole } from "../../lib/api.js";
import { CLEARANCES, type Classification, type ManagedRole } from "../../lib/access.js";
import { parseList } from "../../lib/lists.js";
import { ConfirmModal } from "../ConfirmModal.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";

// Managed roles: the permissions each carries and the clearance it is capped at.

type Toast = (text: string, type?: "success" | "error" | "info") => void;

function RoleFormModal({ role, currentActorId, showToast, onClose, onSaved }: { role: ManagedRole | null; currentActorId: string; showToast: Toast; onClose: () => void; onSaved: () => Promise<void> }) {
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [permissions, setPermissions] = useState((role?.permissions ?? []).join(", "));
  const [clearance, setClearance] = useState<Classification>(role?.clearanceCeiling ?? "CONFIDENTIAL");
  const [status, setStatus] = useState<"ACTIVE" | "DISABLED">(role?.status ?? "ACTIVE");
  const [assignable, setAssignable] = useState(role?.assignable ?? true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      if (role) {
        await mutatePlatformRole(role.id, { actorId: currentActorId, name: name.trim(), description, permissions: parseList(permissions), clearanceCeiling: clearance, status, assignable, reason: "Update role via console" });
        showToast("Role details updated.", "success");
      } else {
        await createPlatformRole({ actorId: currentActorId, name: name.trim(), description, permissions: parseList(permissions), clearanceCeiling: clearance, assignable: true, reason: "Create role via console" });
        showToast(`Role ${name.trim()} created.`, "success");
      }
      onClose();
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the role.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovernanceModal flat title={role ? `Edit role — ${role.name}` : "Create Governed Security Role"} subtitle={role ? role.id : "The role's code is issued when it is created."} onClose={onClose}>
      <form onSubmit={(event) => void save(event)}>
        <label className="gov-field">
          Display Name
          <input className="form-input" placeholder="e.g. Sovereign Auditor" value={name} onChange={(event) => setName(event.target.value)} required />
        </label>
        <label className="gov-field">
          Description
          <input className="form-input" placeholder="Role capabilities summary..." value={description} onChange={(event) => setDescription(event.target.value)} />
        </label>
        <div className="gov-form-grid">
          <label className="gov-field">
            Clearance Ceiling
            <select className="form-select" value={clearance} onChange={(event) => setClearance(event.target.value as Classification)}>
              {CLEARANCES.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
          {role && (
            <label className="gov-field">
              Status
              <select className="form-select" value={status} onChange={(event) => setStatus(event.target.value as "ACTIVE" | "DISABLED")}>
                <option value="ACTIVE">ACTIVE</option>
                <option value="DISABLED">DISABLED</option>
              </select>
            </label>
          )}
        </div>
        <label className="gov-field">
          Permissions bundle (comma separated)
          <textarea className="form-textarea" rows={3} placeholder="e.g. audit:read, audit:verify" value={permissions} onChange={(event) => setPermissions(event.target.value)} />
        </label>
        {role && (
          <label className="gov-checkbox">
            <input type="checkbox" checked={assignable} onChange={(event) => setAssignable(event.target.checked)} />
            Assignable to users
          </label>
        )}
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
            {saving ? "Saving…" : role ? "Save Role" : "Create Role Profile"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}

export function RolesTab({ roles, currentActorId, showToast, onChanged }: { roles: ManagedRole[]; currentActorId: string; showToast: Toast; onChanged: () => Promise<void> }) {
  const [form, setForm] = useState<{ role: ManagedRole | null } | null>(null);
  const [deleting, setDeleting] = useState<ManagedRole | null>(null);

  const remove = async (role: ManagedRole) => {
    try {
      await deletePlatformRole(role.id, { actorId: currentActorId, reason: "Delete role via console" });
      showToast(`Role ${role.name} deleted.`, "info");
      setDeleting(null);
      await onChanged();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to delete role.", "error");
    }
  };

  return (
    <GovCard>
      <GovSectionHead
        title="Managed Roles & Privileges"
        description="Configure RBAC definitions, clearance ceilings, and entitlement scopes."
        actions={
          <GovButton tone="info" variant="primary" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setForm({ role: null })}>
            Create Role
          </GovButton>
        }
      />
      {roles.length === 0 ? (
        <GovEmpty>No roles are defined.</GovEmpty>
      ) : (
        <div className="gov-audit-table">
          <GovTable minWidth={820}>
            <thead>
              <tr>
                <th>Role Code</th>
                <th>Display Name</th>
                <th>Description</th>
                <th>Entitled Permissions</th>
                <th>Clearance Ceiling</th>
                <th>Status</th>
                <th style={{ textAlign: "right" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {roles.map((role) => (
                <tr key={role.id} className="gov-request-row">
                  <td className="gov-mono" style={{ fontSize: 12, overflowWrap: "anywhere" }}>{role.id}</td>
                  <td>
                    <strong>{role.name}</strong>
                  </td>
                  <td style={{ maxWidth: 220 }}>{role.description}</td>
                  <td style={{ maxWidth: 260, fontSize: 12 }}>{role.permissions.join(", ")}</td>
                  <td>
                    <GovPill tone="info">{role.clearanceCeiling}</GovPill>
                  </td>
                  <td>
                    <GovPill tone={role.status === "ACTIVE" ? "success" : "danger"}>{role.status}</GovPill>
                  </td>
                  <td>
                    <div className="gov-row-actions">
                      <GovButton onClick={() => setForm({ role })}>Edit</GovButton>
                      <GovButton tone="danger" onClick={() => setDeleting(role)}>
                        Delete
                      </GovButton>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </GovTable>
        </div>
      )}
      {form && <RoleFormModal role={form.role} currentActorId={currentActorId} showToast={showToast} onClose={() => setForm(null)} onSaved={onChanged} />}
      {deleting && (
        <ConfirmModal title="Delete role" message={`Delete the role ${deleting.name}? Users holding it lose what it grants, and the deletion is recorded in the audit trail.`} confirmLabel="Delete role" busyLabel="Deleting…" onConfirm={() => remove(deleting)} onClose={() => setDeleting(null)} />
      )}
    </GovCard>
  );
}
