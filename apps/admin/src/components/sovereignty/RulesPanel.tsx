import { useCallback, useEffect, useState, type FormEvent } from "react";

import { createGeofencePolicy, fetchSovereigntyPolicies, type SovereigntyPolicy } from "../../lib/api.js";
import { useCapabilities } from "../../lib/capabilities.js";
import { CREATE_CAPABILITY } from "../../lib/policy-lifecycle.js";
import { geofenceProblem } from "../../lib/sovereignty.js";
import { timeAgo } from "../../lib/time-ago.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";

// The rules behind the region boundary: the Data Sovereignty policies of the
// policy lifecycle. A published one is enforced when a request is evaluated.

export function RulesPanel({ permitted, regionNames, canOpen, onOpen }: { permitted: string[] | null; regionNames: readonly string[]; canOpen: (tabId: string) => boolean; onOpen: (tabId: string) => void }) {
  const { can } = useCapabilities();
  const canCreate = can("POST", CREATE_CAPABILITY);
  const [policies, setPolicies] = useState<SovereigntyPolicy[] | null>(null);
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState<{ name: string; description: string; regions: string[] }>({ name: "", description: "", regions: [] });
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string>();
  const [created, setCreated] = useState<string>();

  const load = useCallback(async () => {
    try {
      setPolicies(await fetchSovereigntyPolicies());
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The policies could not be loaded.");
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const toggleRegion = (region: string) => setForm((current) => ({ ...current, regions: current.regions.includes(region) ? current.regions.filter((item) => item !== region) : [...current.regions, region] }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const problem = geofenceProblem(form);
    if (problem) return setFormError(problem);
    setSaving(true);
    setFormError(undefined);
    try {
      await createGeofencePolicy({ name: form.name.trim(), description: form.description.trim(), regions: form.regions });
      setCreated(form.name.trim());
      setForm({ name: "", description: "", regions: [] });
      setAdding(false);
      await load();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "The rule could not be created.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <GovCard as="section" aria-label="Geofence rules" style={{ margin: 0 }}>
      <GovSectionHead
        title="Geofence rules"
        description="The region boundary is a published Data Sovereignty policy. Create, approve and publish one in Policy Lifecycle."
        actions={
          canCreate || canOpen("policy-lifecycle") ? (
            <span style={{ display: "inline-flex", gap: 8, flexWrap: "wrap" }}>
              {canCreate && <GovButton variant="primary" onClick={() => { setAdding((open) => !open); setCreated(undefined); }}>{adding ? "Cancel" : "+ Add geofence rule"}</GovButton>}
              {canOpen("policy-lifecycle") && <GovButton onClick={() => onOpen("policy-lifecycle")}>Open Policy Lifecycle</GovButton>}
            </span>
          ) : undefined
        }
      />
      {created && (
        <GovNotice tone="success" action={canOpen("policy-lifecycle") ? <GovButton onClick={() => onOpen("policy-lifecycle")}>Review and publish</GovButton> : undefined}>
          “{created}” was created as a draft. It is enforced only after it is approved and published.
        </GovNotice>
      )}
      {adding && (
        <form onSubmit={(event) => void submit(event)} aria-label="New geofence rule" style={{ margin: "0 0 14px" }}>
          {formError && <GovNotice tone="danger">{formError}</GovNotice>}
          <div className="gov-form-grid" style={{ marginBottom: 12 }}>
            <label className="gov-field">Rule name
              <input className="form-input" value={form.name} maxLength={120} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="e.g. Financial data India only" />
            </label>
            <label className="gov-field">Description (optional)
              <input className="form-input" value={form.description} maxLength={500} onChange={(event) => setForm({ ...form, description: event.target.value })} />
            </label>
          </div>
          <fieldset style={{ border: 0, padding: 0, margin: "0 0 12px" }}>
            <legend className="gov-meta" style={{ margin: "0 0 6px" }}>Permitted regions: requests may target only these</legend>
            <div className="gov-checks">
              {regionNames.map((region) => (
                <label key={region} className="gov-checks__item">
                  <input type="checkbox" checked={form.regions.includes(region)} onChange={() => toggleRegion(region)} />
                  <span className="gov-mono">{region}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <GovButton type="submit" variant="primary" disabled={saving}>{saving ? "Creating…" : "Create draft rule"}</GovButton>
        </form>
      )}
      {error && <GovNotice tone="danger">Could not load the policies: {error}</GovNotice>}
      {permitted && <GovNotice tone="success">Enforced now: requests may target {permitted.length ? permitted.join(", ") : "no region"} only.</GovNotice>}
      {!permitted && policies && <GovNotice tone="warning">No Data Sovereignty policy is published, so no region list is enforced.</GovNotice>}
      {policies && policies.length === 0 ? (
        <GovEmpty>No Data Sovereignty policy exists yet.</GovEmpty>
      ) : (
        policies && (
          <GovTable minWidth={620}>
            <thead>
              <tr><th>Policy</th><th>Status</th><th>Version</th><th>Owner</th><th>Updated</th></tr>
            </thead>
            <tbody>
              {policies.map((policy) => (
                <tr key={policy.policyId}>
                  <td><strong>{policy.name}</strong>{policy.description && <div className="gov-meta" style={{ margin: 0 }}>{policy.description}</div>}</td>
                  <td><GovPill tone={policy.currentStatus === "PUBLISHED" ? "success" : policy.currentStatus === "DEPRECATED" ? "warning" : "neutral"}>{policy.currentStatus.replaceAll("_", " ")}</GovPill></td>
                  <td>v{policy.currentVersion}</td>
                  <td className="gov-mono">{policy.owner}</td>
                  <td title={new Date(policy.updatedAt).toLocaleString()}>{timeAgo(policy.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </GovTable>
        )
      )}
    </GovCard>
  );
}
