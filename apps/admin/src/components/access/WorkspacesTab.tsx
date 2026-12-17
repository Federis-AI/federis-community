import { Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { assignUserToWorkspace, createWorkspace, deleteWorkspace, fetchMyDataDomains, fetchWorkspaceUsers, fetchWorkspaces, removeUserFromWorkspace } from "../../lib/api.js";
import {
  fetchWorkspaceDataDomains,
  linkWorkspaceDataDomain,
  parseLimit,
  setWorkspaceLimits,
  setWorkspaceOwner,
  unlinkWorkspaceDataDomain,
  type DataDomain,
  type Department,
  type LinkedDataDomain,
  type Member,
  type Workspace,
  type WorkspaceLimits
} from "../../lib/access.js";
import { ConfirmModal } from "../ConfirmModal.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { MembersModal } from "./MembersModal.js";

// Workspaces: tenant-scoped access entitlements. A user may hold several
// workspace memberships; a workflow or connector belongs to exactly one.
// A workspace may be owned by a department: quota then rolls up department →
// workspace → user, and the tightest limit of the three applies. A workspace
// is linked to the data domains it works with.

type Toast = (text: string, type?: "success" | "error" | "info") => void;

/** The owning-department picker: the tenant's departments, or none. */
export function OwnerDepartmentSelect({ value, departments, onChange }: { value: string; departments: Department[]; onChange: (value: string) => void }) {
  return (
    <select className="form-select" aria-label="Owner department" value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">No owning department</option>
      {departments.map((department) => (
        <option key={department.dept_id} value={department.dept_id}>
          {department.name} ({department.code})
        </option>
      ))}
    </select>
  );
}

const limitText = (workspace: Workspace): string => {
  const parts = [
    Number(workspace.token_budget_monthly ?? 0) > 0 ? `${Number(workspace.token_budget_monthly).toLocaleString()} tokens/month` : null,
    workspace.rate_limit_rpm ? `${workspace.rate_limit_rpm} req/min` : null,
    workspace.rate_limit_tokens_per_min ? `${workspace.rate_limit_tokens_per_min.toLocaleString()} tokens/min` : null,
    workspace.max_concurrent_requests ? `${workspace.max_concurrent_requests} concurrent` : null
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "Department limits only";
};

function WorkspaceSettingsModal({ workspace, departments, showToast, onClose, onSaved }: { workspace: Workspace; departments: Department[]; showToast: Toast; onClose: () => void; onSaved: () => void }) {
  const [owner, setOwner] = useState(workspace.owner_dept_id ?? "");
  const [budget, setBudget] = useState(String(Number(workspace.token_budget_monthly ?? 0) || ""));
  const [rpm, setRpm] = useState(String(workspace.rate_limit_rpm ?? ""));
  const [tpm, setTpm] = useState(String(workspace.rate_limit_tokens_per_min ?? ""));
  const [concurrent, setConcurrent] = useState(String(workspace.max_concurrent_requests ?? ""));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const limits = { rate_limit_rpm: parseLimit(rpm), rate_limit_tokens_per_min: parseLimit(tpm), max_concurrent_requests: parseLimit(concurrent) };
    const monthly = budget.trim() ? Number(budget) : 0;
    if (Object.values(limits).some((value) => value === undefined) || !Number.isInteger(monthly) || monthly < 0) {
      setError("Limits must be whole numbers above zero; leave a field empty for no workspace limit.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if ((owner || null) !== (workspace.owner_dept_id ?? null)) await setWorkspaceOwner(workspace.workspace_id, owner || null);
      await setWorkspaceLimits(workspace.workspace_id, { token_budget_monthly: monthly, ...limits } as WorkspaceLimits);
      showToast("Workspace settings saved.", "success");
      onClose();
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the workspace settings.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovernanceModal flat title={`${workspace.name} — Owner & limits`} subtitle="Requests made here count against the user, this workspace and its owning department; the tightest limit applies." onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <div className="gov-field">
          Owner department
          <OwnerDepartmentSelect value={owner} departments={departments} onChange={setOwner} />
        </div>
        <div className="gov-form-grid">
          <label className="gov-field">
            Monthly token budget (empty = none)
            <input className="form-input" inputMode="numeric" value={budget} onChange={(event) => setBudget(event.target.value)} />
          </label>
          <label className="gov-field">
            Requests per minute
            <input className="form-input" inputMode="numeric" value={rpm} onChange={(event) => setRpm(event.target.value)} />
          </label>
        </div>
        <div className="gov-form-grid">
          <label className="gov-field">
            Tokens per minute
            <input className="form-input" inputMode="numeric" value={tpm} onChange={(event) => setTpm(event.target.value)} />
          </label>
          <label className="gov-field">
            Concurrent requests
            <input className="form-input" inputMode="numeric" value={concurrent} onChange={(event) => setConcurrent(event.target.value)} />
          </label>
        </div>
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}

function WorkspaceDataDomainsModal({ workspace, showToast, onClose, onChanged }: { workspace: Workspace; showToast: Toast; onClose: () => void; onChanged: () => void }) {
  const [linked, setLinked] = useState<LinkedDataDomain[] | null>(null);
  const [available, setAvailable] = useState<DataDomain[]>([]);
  const [choice, setChoice] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchWorkspaceDataDomains(workspace.workspace_id)
      .then((response) => setLinked(response.data ?? []))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Failed to load the linked data domains."));
  }, [workspace.workspace_id]);

  useEffect(() => {
    load();
    fetchMyDataDomains()
      .then((response) => setAvailable(response.domains ?? []))
      .catch(() => undefined);
  }, [load]);

  const change = async (run: () => Promise<unknown>, done: string) => {
    try {
      await run();
      load();
      onChanged();
      showToast(done, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "The change failed.", "error");
    }
  };

  const linkedIds = new Set((linked ?? []).map((domain) => domain.domain_id));
  const candidates = available.filter((domain) => !linkedIds.has(domain.domainId));

  return (
    <GovernanceModal flat title={`${workspace.name} — Data domains`} subtitle="The data domains this workspace works with." onClose={onClose}>
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      <div className="gov-form-grid">
        <select className="form-select" aria-label="Data domain to link" value={choice} onChange={(event) => setChoice(event.target.value)}>
          <option value="">Choose a data domain…</option>
          {candidates.map((domain) => (
            <option key={domain.domainId} value={domain.domainId}>
              {domain.domainName}
            </option>
          ))}
        </select>
        <GovButton tone="info" variant="primary" disabled={!choice} onClick={() => void change(() => linkWorkspaceDataDomain(workspace.workspace_id, choice).then(() => setChoice("")), "Data domain linked.")}>
          Link
        </GovButton>
      </div>
      {linked && linked.length === 0 ? (
        <GovEmpty>No data domains linked yet.</GovEmpty>
      ) : (
        <GovTable minWidth={420}>
          <thead>
            <tr>
              <th>Data domain</th>
              <th>Classification</th>
              <th style={{ textAlign: "right" }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {(linked ?? []).map((domain) => (
              <tr key={domain.domain_id}>
                <td>
                  <strong>{domain.domain_name}</strong>
                  <div className="gov-meta gov-mono" style={{ margin: 0 }}>{domain.domain_id}</div>
                </td>
                <td>{domain.classification}</td>
                <td>
                  <div className="gov-row-actions">
                    <GovButton tone="danger" onClick={() => void change(() => unlinkWorkspaceDataDomain(workspace.workspace_id, domain.domain_id), "Data domain unlinked.")}>
                      Unlink
                    </GovButton>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </GovTable>
      )}
    </GovernanceModal>
  );
}

function CreateWorkspaceModal({ departments, showToast, onClose, onCreated }: { departments: Department[]; showToast: Toast; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [description, setDescription] = useState("");
  const [owner, setOwner] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !code.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await createWorkspace({ name: name.trim(), code: code.trim(), description: description.trim() || undefined, ...(owner ? { owner_dept_id: owner } : {}) });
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
        <div className="gov-field">
          Owner department (its quota covers this workspace)
          <OwnerDepartmentSelect value={owner} departments={departments} onChange={setOwner} />
        </div>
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

export function WorkspacesTab({ departments = [], showToast, onMembershipChanged }: { departments?: Department[]; showToast: Toast; onMembershipChanged?: (() => void) | undefined }) {
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [archiving, setArchiving] = useState<Workspace | null>(null);
  const [managing, setManaging] = useState<{ workspace: Workspace; members: Member[] } | null>(null);
  const [configuring, setConfiguring] = useState<Workspace | null>(null);
  const [linking, setLinking] = useState<Workspace | null>(null);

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
        description="Tenant-scoped access entitlements, each optionally owned by a department. A user may hold several workspace memberships; a workflow or connector belongs to exactly one. Quota rolls up department → workspace → user, and the tightest limit applies."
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
        <GovTable minWidth={860}>
          <thead>
            <tr>
              <th>Name</th>
              <th>Code</th>
              <th>Owner department</th>
              <th>Limits</th>
              <th>Data domains</th>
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
                <td>{workspace.owner_dept_name ?? <span className="gov-meta">None</span>}</td>
                <td className="gov-meta">{limitText(workspace)}</td>
                <td>{workspace.data_domain_ids?.length ?? 0}</td>
                <td>{workspace.user_count ?? 0}</td>
                <td>
                  <GovPill tone={workspace.status === "ACTIVE" ? "success" : "danger"}>{workspace.status}</GovPill>
                </td>
                <td>
                  <div className="gov-row-actions">
                    <GovButton onClick={() => void manage(workspace)}>Manage users</GovButton>
                    <GovButton onClick={() => setLinking(workspace)}>Data domains</GovButton>
                    <GovButton onClick={() => setConfiguring(workspace)}>Owner &amp; limits</GovButton>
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
      {creating && <CreateWorkspaceModal departments={departments} showToast={showToast} onClose={() => setCreating(false)} onCreated={load} />}
      {configuring && <WorkspaceSettingsModal workspace={configuring} departments={departments} showToast={showToast} onClose={() => setConfiguring(null)} onSaved={load} />}
      {linking && <WorkspaceDataDomainsModal workspace={linking} showToast={showToast} onClose={() => setLinking(null)} onChanged={load} />}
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
