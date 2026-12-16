import { useState } from "react";

import { createPlatformUser } from "../../lib/api.js";
import { CLEARANCES, type Classification, type Department, type ManagedRole } from "../../lib/access.js";
import { parseList } from "../../lib/lists.js";
import { DepartmentSelect } from "../DepartmentAutocomplete.js";
import { GovButton, GovNotice } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";

// Provisions a governed user. The user's id is issued by the server.

export function ProvisionUserModal({
  roles,
  departments,
  currentActorId,
  showToast,
  onClose,
  onCreated
}: {
  roles: ManagedRole[];
  departments: Department[];
  currentActorId: string;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [roleId, setRoleId] = useState(roles[0]?.id ?? "");
  const [department, setDepartment] = useState("");
  const [clearance, setClearance] = useState<Classification>("CONFIDENTIAL");
  const [permissions, setPermissions] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const explicit = parseList(permissions);
      await createPlatformUser({
        actorId: currentActorId,
        name: name.trim(),
        roleId,
        department,
        clearance,
        ...(explicit.length > 0 ? { permissions: explicit } : {}),
        access: [],
        rateLimit: 60,
        reason: "Provision user via console"
      });
      showToast(`User ${name.trim()} provisioned.`, "success");
      onClose();
      await onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to provision user.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovernanceModal flat title="Provision Governed User Profile" subtitle="The user's id is issued when the profile is created." onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <label className="gov-field">
          Display Name
          <input className="form-input" placeholder="e.g. Priya Nair" value={name} onChange={(event) => setName(event.target.value)} required />
        </label>
        <div className="gov-form-grid">
          <label className="gov-field">
            Active Role
            <select className="form-select" value={roleId} onChange={(event) => setRoleId(event.target.value)}>
              {roles.map((role) => (
                <option key={role.id} value={role.id}>
                  {role.name}
                </option>
              ))}
            </select>
          </label>
          <div className="gov-field">
            Department / Unit
            <DepartmentSelect value={department} onChange={setDepartment} options={departments} />
          </div>
        </div>
        <div className="gov-form-grid">
          <label className="gov-field">
            Clearance Level
            <select className="form-select" value={clearance} onChange={(event) => setClearance(event.target.value as Classification)}>
              {CLEARANCES.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
          <label className="gov-field">
            Permissions (comma separated)
            <input className="form-input" placeholder="e.g. query:run, audit:read" value={permissions} onChange={(event) => setPermissions(event.target.value)} />
          </label>
        </div>
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
            {saving ? "Provisioning…" : "Provision Profile"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}
