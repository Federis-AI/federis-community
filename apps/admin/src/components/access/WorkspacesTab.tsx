import { Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { assignUserToWorkspace, createWorkspace, deleteWorkspace, fetchWorkspaceUsers, fetchWorkspaces, removeUserFromWorkspace } from "../../lib/api.js";
import type { Member, Workspace } from "../../lib/access.js";
import { ConfirmModal } from "../ConfirmModal.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { MembersModal } from "./MembersModal.js";

// Workspaces: tenant-scoped access entitlements. A user may hold several
// workspace memberships; a workflow or connector belongs to exactly one.

type Toast = (text: string, type?: "success" | "error" | "info") => void;

function CreateWorkspaceModal({ showToast, onClose, onCreated }: { showToast: Toast; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !code.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await createWorkspace({ name: name.trim(), code: code.trim(), description: description.trim() || undefined });
      showToast("Workspace created.", "success");
      onClose();
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create workspace.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovernanceModal flat title="Create Workspace" subtitle="Scopes access to the people, workflows and connectors that belong to it." onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <label className="gov-field">
          Name
          <input className="form-input" placeholder="e.g. Retail Banking Operations" value={name} onChange={(event) => setName(event.target.value)} required />
        </label>
        <label className="gov-field">
          Code (slug, used by APIs and policies)
          <input className="form-input gov-mono" placeholder="e.g. retail-banking-ops" value={code} onChange={(event) => setCode(event.target.value.toLowerCase())} required />
        </label>
        <label className="gov-field">
          Description (optional)
          <input className="form-input" placeholder="What this workspace scopes access to" value={description} onChange={(event) => setDescription(event.target.value)} />
        </label>
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
            {saving ? "Creating…" : "Create Workspace"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}

export function WorkspacesTab({ showToast, onMembershipChanged }: { showToast: Toast; onMembershipChanged?: (() => void) | undefined }) {
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [archiving, setArchiving] = useState<Workspace | null>(null);
  const [managing, setManaging] = useState<{ workspace: Workspace; members: Member[] } | null>(null);

  const load = useCallback(() => {
    fetchWorkspaces()
      .then((response) => {
        setError(null);
        setWorkspaces(response.success && Array.isArray(response.data) ? response.data : []);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Failed to load workspaces."));
  }, []);

  useEffect(load, [load]);

  const members = async (workspace: Workspace): Promise<Member[]> => {
    const response = await fetchWorkspaceUsers(workspace.workspace_id);
    return response.success && Array.isArray(response.data) ? response.data : [];
  };

  const manage = async (workspace: Workspace) => {
    try {
      setManaging({ workspace, members: await members(workspace) });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to load the members.", "error");
    }
  };

  const change = async (workspace: Workspace, run: () => Promise<unknown>, done: string) => {
    try {
      await run();
      setManaging({ workspace, members: await members(workspace) });
      load();
      onMembershipChanged?.();
      showToast(done, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "The change failed.", "error");
    }
  };

  const archive = async (workspace: Workspace) => {
    try {
      await deleteWorkspace(workspace.workspace_id);
      showToast("Workspace archived.", "success");
      setArchiving(null);
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to archive workspace.", "error");
    }
  };

  return (
    <GovCard>
      <GovSectionHead
        title="Workspaces"
        description="Tenant-scoped access entitlements. A user may hold several workspace memberships; a workflow or connector belongs to exactly one."
        actions={
          <GovButton tone="info" variant="primary" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setCreating(true)}>
            Create Workspace
          </GovButton>
        }
      />
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      {workspaces && workspaces.length === 0 ? (
        <GovEmpty>No workspaces yet for this tenant.</GovEmpty>
      ) : (
        <GovTable minWidth={620}>
          <thead>
            <tr>
              <th>Name</th>
              <th>Code</th>
              <th>Members</th>
              <th>Status</th>
              <th style={{ textAlign: "right" }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {(workspaces ?? []).map((workspace) => (
              <tr key={workspace.workspace_id} className="gov-request-row">
                <td>
                  <strong>{workspace.name}</strong>
                  {workspace.description && <div className="gov-meta" style={{ margin: 0 }}>{workspace.description}</div>}
                </td>
                <td className="gov-mono">{workspace.code}</td>
                <td>{workspace.user_count ?? 0}</td>
                <td>
                  <GovPill tone={workspace.status === "ACTIVE" ? "success" : "danger"}>{workspace.status}</GovPill>
                </td>
                <td>
                  <div className="gov-row-actions">
                    <GovButton onClick={() => void manage(workspace)}>Manage users</GovButton>
                    <GovButton tone="danger" onClick={() => setArchiving(workspace)}>
                      Archive
                    </GovButton>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </GovTable>
      )}
      {creating && <CreateWorkspaceModal showToast={showToast} onClose={() => setCreating(false)} onCreated={load} />}
      {managing && (
        <MembersModal
          title={`${managing.workspace.name} — Members`}
          subtitle="Search for a user to grant access to this workspace."
          members={managing.members}
          emptyText="No members yet."
          onAdd={(userId) => change(managing.workspace, () => assignUserToWorkspace(managing.workspace.workspace_id, userId), "User assigned to workspace.")}
          onRemove={(userId) => change(managing.workspace, () => removeUserFromWorkspace(managing.workspace.workspace_id, userId), "User removed from workspace.")}
          onClose={() => setManaging(null)}
        />
      )}
      {archiving && (
        <ConfirmModal title="Archive workspace" message={`Archive ${archiving.name}? Its members lose the access it grants.`} confirmLabel="Archive workspace" busyLabel="Archiving…" onConfirm={() => archive(archiving)} onClose={() => setArchiving(null)} />
      )}
    </GovCard>
  );
}
