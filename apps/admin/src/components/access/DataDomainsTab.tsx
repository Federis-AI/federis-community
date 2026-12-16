import { Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { assignUserToDataDomain, createDataDomain, fetchDataDomainUsers, fetchMyDataDomains, removeUserFromDataDomain } from "../../lib/api.js";
import { CLEARANCES, DATA_DOMAIN_TYPES, words, type Classification, type DataDomain, type Member } from "../../lib/access.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { MembersModal } from "./MembersModal.js";

// Data domains: retrieval isolation boundaries, siblings of workspace under
// tenant. A user must be granted a domain before queries or documents scoped to
// it are reachable.

type Toast = (text: string, type?: "success" | "error" | "info") => void;

function CreateDataDomainModal({ activeTenant, currentActorId, showToast, onClose, onCreated }: { activeTenant: string; currentActorId: string; showToast: Toast; onClose: () => void; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [type, setType] = useState<DataDomain["domainType"]>("GENERAL");
  const [classification, setClassification] = useState<Classification>("CONFIDENTIAL");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      await createDataDomain({ tenantId: activeTenant, domainName: name.trim(), domainType: type, classification, ownerUserId: currentActorId });
      showToast("Data domain created.", "success");
      onClose();
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create data domain.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovernanceModal flat title="Create Data Domain" subtitle="A retrieval boundary that users are granted access to." onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <label className="gov-field">
          Name
          <input className="form-input" placeholder="e.g. Fraud and Transaction Risk" value={name} onChange={(event) => setName(event.target.value)} required />
        </label>
        <div className="gov-form-grid">
          <label className="gov-field">
            Domain Type
            <select className="form-select" value={type} onChange={(event) => setType(event.target.value as DataDomain["domainType"])}>
              {DATA_DOMAIN_TYPES.map((entry) => (
                <option key={entry} value={entry}>
                  {entry === "HR" ? "HR" : words(entry)}
                </option>
              ))}
            </select>
          </label>
          <label className="gov-field">
            Classification Ceiling
            <select className="form-select" value={classification} onChange={(event) => setClassification(event.target.value as Classification)}>
              {CLEARANCES.map((level) => (
                <option key={level} value={level}>
                  {words(level)}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error && <GovNotice tone="danger">{error}</GovNotice>}
        <div className="gov-modal-actions">
          <GovButton onClick={onClose}>Cancel</GovButton>
          <GovButton type="submit" tone="info" variant="primary" disabled={saving}>
            {saving ? "Creating…" : "Create Data Domain"}
          </GovButton>
        </div>
      </form>
    </GovernanceModal>
  );
}

export function DataDomainsTab({ activeTenant, currentActorId, showToast, onMembershipChanged }: { activeTenant: string; currentActorId: string; showToast: Toast; onMembershipChanged?: (() => void) | undefined }) {
  const [domains, setDomains] = useState<DataDomain[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [managing, setManaging] = useState<{ domain: DataDomain; members: Member[] } | null>(null);

  // The caller's own tenant, as the server resolves it from the token.
  const load = useCallback(() => {
    fetchMyDataDomains()
      .then((response) => {
        setError(null);
        setDomains(response.domains ?? []);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Failed to load data domains."));
  }, []);

  useEffect(load, [load, activeTenant]);

  const members = async (domain: DataDomain): Promise<Member[]> => {
    const response = await fetchDataDomainUsers(domain.domainId);
    return response.success && Array.isArray(response.data) ? response.data : [];
  };

  const manage = async (domain: DataDomain) => {
    try {
      setManaging({ domain, members: await members(domain) });
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to load who has access.", "error");
    }
  };

  const change = async (domain: DataDomain, run: () => Promise<unknown>, done: string) => {
    try {
      await run();
      setManaging({ domain, members: await members(domain) });
      onMembershipChanged?.();
      showToast(done, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "The change failed.", "error");
    }
  };

  return (
    <GovCard>
      <GovSectionHead
        title="Data Domains"
        description="Retrieval isolation boundaries, siblings of workspace under tenant. A user must be explicitly granted a domain before queries or ingested documents scoped to it are reachable."
        actions={
          <GovButton tone="info" variant="primary" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setCreating(true)}>
            Create Data Domain
          </GovButton>
        }
      />
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      {domains && domains.length === 0 ? (
        <GovEmpty>No data domains registered for this tenant yet.</GovEmpty>
      ) : (
        <GovTable minWidth={620}>
          <thead>
            <tr>
              <th>Domain</th>
              <th>Type</th>
              <th>Classification</th>
              <th>Owner</th>
              <th style={{ textAlign: "right" }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {(domains ?? []).map((domain) => (
              <tr key={domain.domainId} className="gov-request-row">
                <td>
                  <strong>{domain.domainName}</strong>
                  <div className="gov-meta gov-mono" style={{ margin: 0 }}>{domain.domainId}</div>
                </td>
                <td>{words(domain.domainType)}</td>
                <td>
                  <GovPill tone={domain.classification === "TOP_SECRET" || domain.classification === "SECRET" ? "danger" : "neutral"}>{domain.classification}</GovPill>
                </td>
                <td>{domain.ownerUserId}</td>
                <td>
                  <div className="gov-row-actions">
                    <GovButton onClick={() => void manage(domain)}>Manage access</GovButton>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </GovTable>
      )}
      {creating && <CreateDataDomainModal activeTenant={activeTenant} currentActorId={currentActorId} showToast={showToast} onClose={() => setCreating(false)} onCreated={load} />}
      {managing && (
        <MembersModal
          title={`${managing.domain.domainName} — Access`}
          subtitle="Search for a user to grant access to this data domain."
          members={managing.members}
          emptyText="No one has been granted access yet."
          onAdd={(userId) => change(managing.domain, () => assignUserToDataDomain(managing.domain.domainId, userId), "User granted access to data domain.")}
          onRemove={(userId) => change(managing.domain, () => removeUserFromDataDomain(managing.domain.domainId, userId), "User's data-domain access revoked.")}
          onClose={() => setManaging(null)}
        />
      )}
    </GovCard>
  );
}
