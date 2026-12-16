import { ArrowLeft } from "lucide-react";
import { useState } from "react";

import { mutatePlatformUser, roleSyncNotice } from "../../lib/api.js";
import { CLEARANCES, PROFILE_UPDATE_REASON, type Classification, type Department, type GovernedUser, type ManagedRole } from "../../lib/access.js";
import { parseList } from "../../lib/lists.js";
import { DepartmentSelect } from "../DepartmentAutocomplete.js";
import { GovButton, GovCard, GovPill, GovSectionHead } from "../governance-ui.js";

// Editing one user's access profile: identity, department, role, permissions,
// clearance and request limit, submitted as one audited update.

export function UserEditPanel({
  user,
  roles,
  departments,
  currentActorId,
  showToast,
  onBack,
  onToggleStatus,
  onSaved
}: {
  user: GovernedUser;
  roles: ManagedRole[];
  departments: Department[];
  currentActorId: string;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
  onBack: () => void;
  onToggleStatus: (user: GovernedUser) => void;
  onSaved: () => Promise<void>;
}) {
  const [name, setName] = useState(user.name);
  const [department, setDepartment] = useState(user.department);
  const [roleId, setRoleId] = useState(user.roleId || roles.find((role) => role.name === user.role)?.id || "");
  const [clearance, setClearance] = useState<Classification>(user.clearance);
  const [permissions, setPermissions] = useState((user.permissions ?? []).join(", "));
  const [rateLimit, setRateLimit] = useState(user.rateLimit ?? 60);
  const [reason, setReason] = useState(PROFILE_UPDATE_REASON);
  const [saving, setSaving] = useState(false);
  const isActive = user.status === "ACTIVE";

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!reason.trim()) {
      showToast("Audit reason is required before updating a user.", "error");
      return;
    }
    setSaving(true);
    try {
      const response = await mutatePlatformUser(user.id, {
        action: "update_profile",
        actorId: currentActorId,
        name,
        department,
        ...(roleId ? { roleId } : {}),
        clearance,
        permissions: parseList(permissions),
        rateLimit,
        reason: reason.trim()
      });
      const sync = roleSyncNotice(response);
      showToast(sync ? `User profile updated. ${sync.text}` : "User profile updated successfully.", sync?.tone ?? "success");
      onBack();
      await onSaved();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to update user profile.", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovCard>
      <GovButton icon={<ArrowLeft size={14} aria-hidden="true" />} onClick={onBack}>
        Back to governed users
      </GovButton>
      <div style={{ marginTop: 12 }}>
        <GovSectionHead
          title="Edit User Access Profile"
          description="Update identity, department, role assignment, permissions, clearance, and request limits through the audited admin API."
          actions={
            <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
              <GovPill tone={isActive ? "success" : "danger"}>{user.status}</GovPill>
              <GovButton onClick={() => onToggleStatus(user)}>{isActive ? "Block user" : "Unblock user"}</GovButton>
            </span>
          }
        />
      </div>
      <form onSubmit={(event) => void save(event)}>
        <div className="gov-form-grid" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
          <label className="gov-field">
            User ID
            <input className="form-input gov-mono" value={user.id} disabled />
          </label>
          <label className="gov-field">
            Display Name
            <input className="form-input" value={name} onChange={(event) => setName(event.target.value)} required />
          </label>
          <div className="gov-field">
            Department / Business Unit
            <DepartmentSelect value={department} onChange={setDepartment} options={departments} required />
          </div>
        </div>
        <div className="gov-form-grid" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
          <label className="gov-field">
            Assigned Role
            <select
              className="form-select"
              value={roleId}
              onChange={(event) => {
                setRoleId(event.target.value);
                const role = roles.find((entry) => entry.id === event.target.value);
                if (role) {
                  setPermissions(role.permissions.join(", "));
                  setClearance(role.clearanceCeiling);
                }
              }}
            >
              <option value="">Preserve current role</option>
              {roles.map((role) => (
                <option key={role.id} value={role.id}>
                  {role.name}
                </option>
              ))}
            </select>
          </label>
          <label className="gov-field">
            Information Clearance
            <select className="form-select" value={clearance} onChange={(event) => setClearance(event.target.value as Classification)}>
              {CLEARANCES.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
          <label className="gov-field">
            Rate Limit requests / minute
            <input type="number" min={0} className="form-input" value={rateLimit} onChange={(event) => setRateLimit(Number(event.target.value))} required />
          </label>
        </div>
        <label className="gov-field">
          Permissions
          <textarea className="form-textarea" rows={4} placeholder="admin:users:write, audit:read, query:run" value={permissions} onChange={(event) => setPermissions(event.target.value)} />
          <span className="gov-meta" style={{ fontWeight: 400 }}>Comma or newline separated. The backend validates permissions as non-empty scoped strings and enforces active-role clearance ceilings.</span>
        </label>
        <label className="gov-field">
          Audit Reason
          <textarea className="form-textarea" rows={3} minLength={3} value={reason} onChange={(event) => setReason(event.target.value)} required />
        </label>
        <div className="gov-modal-actions" style={{ alignItems: "center", justifyContent: "space-between" }}>
          <span className="gov-meta" style={{ margin: 0 }}>Changes are submitted as a single audited profile update.</span>
          <span style={{ display: "inline-flex", gap: 8 }}>
            <GovButton onClick={onBack}>Cancel</GovButton>
            <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
              {saving ? "Saving…" : "Save User Profile"}
            </GovButton>
          </span>
        </div>
      </form>
    </GovCard>
  );
}
