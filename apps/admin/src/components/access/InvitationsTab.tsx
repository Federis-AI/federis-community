import { MailPlus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { fetchMyDataDomains, fetchWorkspaces } from "../../lib/api.js";
import {
  INVITATION_STATUS_TONE,
  createInvitation,
  fetchInvitations,
  invitationActions,
  resendInvitation,
  revokeInvitation,
  type DataDomain,
  type Department,
  type Invitation,
  type Workspace
} from "../../lib/access.js";
import { formatDateTime } from "../../lib/format-date.js";
import { ConfirmModal } from "../ConfirmModal.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";

// Invitations: provisioning a user sends them an invitation through Keycloak
// (verify e-mail, set a password). Their department, workspaces and data
// domains are assigned when they are invited, so they arrive with exactly that
// access. The list shows where each invitation stands.

type Toast = (text: string, type?: "success" | "error" | "info") => void;

const toggle = (list: string[], id: string): string[] => (list.includes(id) ? list.filter((entry) => entry !== id) : [...list, id]);

export function InviteUserModal({ departments, showToast, onClose, onInvited }: { departments: Department[]; showToast: Toast; onClose: () => void; onInvited: () => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [deptId, setDeptId] = useState("");
  const [workspaceIds, setWorkspaceIds] = useState<string[]>([]);
  const [domainIds, setDomainIds] = useState<string[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [domains, setDomains] = useState<DataDomain[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetchWorkspaces()
      .then((response) => setWorkspaces(response.success && Array.isArray(response.data) ? response.data : []))
      .catch(() => undefined);
    fetchMyDataDomains()
      .then((response) => setDomains(response.domains ?? []))
      .catch(() => undefined);
  }, []);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!email.trim() || !name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await createInvitation({
        email: email.trim(),
        display_name: name.trim(),
        ...(deptId ? { dept_id: deptId } : {}),
        workspace_ids: workspaceIds,
        data_domain_ids: domainIds
      });
      showToast(`Invitation sent to ${email.trim()}.`, "success");
      onClose();
      onInvited();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The invitation could not be sent.");
      onInvited(); // a failed invitation is recorded with its reason
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovernanceModal flat title="Invite a user" subtitle="Keycloak e-mails them a link to verify their address and set a password." onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <div className="gov-form-grid">
          <label className="gov-field">
            E-mail address
            <input className="form-input" type="email" placeholder="priya.nair@example.com" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
          <label className="gov-field">
            Display name
            <input className="form-input" placeholder="Priya Nair" value={name} onChange={(event) => setName(event.target.value)} required />
          </label>
        </div>
        <label className="gov-field">
          Department
          <select className="form-select" value={deptId} onChange={(event) => setDeptId(event.target.value)}>
            <option value="">No department yet</option>
            {departments.map((department) => (
              <option key={department.dept_id} value={department.dept_id}>
                {department.name} ({department.code})
              </option>
            ))}
          </select>
        </label>
        <fieldset className="gov-field">
          <legend>Workspaces</legend>
          {workspaces.length === 0 ? (
            <span className="gov-meta">No workspaces in this tenant.</span>
          ) : (
            workspaces.map((workspace) => (
              <label key={workspace.workspace_id} className="gov-check">
                <input type="checkbox" checked={workspaceIds.includes(workspace.workspace_id)} onChange={() => setWorkspaceIds((list) => toggle(list, workspace.workspace_id))} /> {workspace.name}
              </label>
            ))
          )}
        </fieldset>
        <fieldset className="gov-field">
          <legend>Data domains</legend>
          {domains.length === 0 ? (
            <span className="gov-meta">No data domains in this tenant.</span>
          ) : (
            domains.map((domain) => (
              <label key={domain.domainId} className="gov-check">
                <input type="checkbox" checked={domainIds.includes(domain.domainId)} onChange={() => setDomainIds((list) => toggle(list, domain.domainId))} /> {domain.domainName}
              </label>
            ))
          )}
        </fieldset>
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
            {saving ? "Sending…" : "Send invitation"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}

export function InvitationList({
  invitations,
  departments,
  onResend,
  onRevoke
}: {
  invitations: Invitation[];
  departments: Department[];
  onResend: (invitation: Invitation) => void;
  onRevoke: (invitation: Invitation) => void;
}) {
  if (invitations.length === 0) return <GovEmpty>No invitations yet for this tenant.</GovEmpty>;
  const departmentName = (id: string | null) => (id ? (departments.find((department) => department.dept_id === id)?.name ?? id) : "—");
  return (
    <GovTable minWidth={760}>
      <thead>
        <tr>
          <th>Invitee</th>
          <th>Department</th>
          <th>Access</th>
          <th>Status</th>
          <th>Sent</th>
          <th style={{ textAlign: "right" }}>Actions</th>
        </tr>
      </thead>
      <tbody>
        {invitations.map((invitation) => {
          const actions = invitationActions(invitation.status);
          return (
            <tr key={invitation.invitation_id} className="gov-request-row">
              <td>
                <strong>{invitation.display_name}</strong>
                <div className="gov-meta" style={{ margin: 0 }}>{invitation.email}</div>
              </td>
              <td>{departmentName(invitation.dept_id)}</td>
              <td className="gov-meta">
                {invitation.workspace_ids.length} workspace{invitation.workspace_ids.length === 1 ? "" : "s"}, {invitation.data_domain_ids.length} data domain
                {invitation.data_domain_ids.length === 1 ? "" : "s"}
              </td>
              <td>
                <GovPill tone={INVITATION_STATUS_TONE[invitation.status]}>{invitation.status}</GovPill>
                {invitation.last_error && invitation.status === "FAILED" && <div className="gov-meta" style={{ margin: 0 }}>{invitation.last_error}</div>}
                {invitation.status === "SENT" && invitation.expires_at && <div className="gov-meta" style={{ margin: 0 }}>Link expires {formatDateTime(invitation.expires_at)}</div>}
              </td>
              <td className="gov-meta">{invitation.sent_at ? formatDateTime(invitation.sent_at) : "—"}</td>
              <td>
                <div className="gov-row-actions">
                  {actions.resend && <GovButton onClick={() => onResend(invitation)}>Resend</GovButton>}
                  {actions.revoke && (
                    <GovButton tone="danger" onClick={() => onRevoke(invitation)}>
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

export function InvitationsTab({ departments, showToast }: { departments: Department[]; showToast: Toast }) {
  const [invitations, setInvitations] = useState<Invitation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [revoking, setRevoking] = useState<Invitation | null>(null);

  const load = useCallback(() => {
    fetchInvitations()
      .then((response) => {
        setError(null);
        setInvitations(response.data ?? []);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Failed to load invitations."));
  }, []);

  useEffect(load, [load]);

  const resend = async (invitation: Invitation) => {
    try {
      await resendInvitation(invitation.invitation_id);
      showToast(`Invitation resent to ${invitation.email}.`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "The invitation could not be resent.", "error");
    }
    load();
  };

  const revoke = async (invitation: Invitation) => {
    try {
      await revokeInvitation(invitation.invitation_id);
      showToast("Invitation revoked.", "success");
      setRevoking(null);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "The invitation could not be revoked.", "error");
    }
    load();
  };

  return (
    <GovCard>
      <GovSectionHead
        title="Invitations"
        description="Users provisioned by invitation through Keycloak. Status: sent, accepted once the user has set a password or signed in, or failed, expired or revoked."
        actions={
          <GovButton tone="info" variant="primary" icon={<MailPlus size={14} aria-hidden="true" />} onClick={() => setInviting(true)}>
            Invite User
          </GovButton>
        }
      />
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      {invitations && <InvitationList invitations={invitations} departments={departments} onResend={(invitation) => void resend(invitation)} onRevoke={setRevoking} />}
      {inviting && <InviteUserModal departments={departments} showToast={showToast} onClose={() => setInviting(false)} onInvited={load} />}
      {revoking && (
        <ConfirmModal
          title="Revoke invitation"
          message={`Revoke the invitation to ${revoking.email}? The unused Keycloak account and the access assigned with it are removed.`}
          confirmLabel="Revoke invitation"
          busyLabel="Revoking…"
          onConfirm={() => revoke(revoking)}
          onClose={() => setRevoking(null)}
        />
      )}
    </GovCard>
  );
}
