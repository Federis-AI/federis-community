import { useState, type FormEvent } from "react";

import { permitLabel, permitTone, share, type Region } from "../../lib/sovereignty.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";

// Each region with who and what is in it, the requests that targeted it in the
// window, how many were denied, and whether the published policy permits it.

export function RegionsTable({ regions, totalRequests, windowDays }: { regions: readonly Region[]; totalRequests: number; windowDays: number }) {
  const most = Math.max(1, ...regions.map((region) => region.requests));
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ code: "", name: "" });
  const [previewed, setPreviewed] = useState<string>();

  // Placeholder: adding a region is not built yet (regions are a fixed set in this deployment), so this saves nothing.
  const preview = (event: FormEvent) => {
    event.preventDefault();
    setPreviewed(draft.code.trim().toUpperCase() || "the region");
    setDraft({ code: "", name: "" });
    setAdding(false);
  };

  return (
    <GovCard as="section" aria-label="Regions" style={{ margin: 0 }}>
      <GovSectionHead
        title="Regions"
        description={`Users, tenants and the requests that targeted each region in the last ${windowDays} days.`}
        actions={<GovButton variant="primary" onClick={() => { setAdding((open) => !open); setPreviewed(undefined); }}>{adding ? "Cancel" : "+ Add region"}</GovButton>}
      />
      {previewed && <GovNotice tone="warning">Preview only: {previewed} was not added. Regions are a fixed set in this deployment (IN, US, EU, GLOBAL), and nothing was saved.</GovNotice>}
      {adding && (
        <form onSubmit={preview} aria-label="Add region" style={{ margin: "0 0 14px" }}>
          <div className="gov-form-grid" style={{ marginBottom: 12 }}>
            <label className="gov-field">Region code
              <input className="form-input" value={draft.code} maxLength={12} onChange={(event) => setDraft({ ...draft, code: event.target.value })} placeholder="e.g. IN-WEST" />
            </label>
            <label className="gov-field">Name
              <input className="form-input" value={draft.name} maxLength={80} onChange={(event) => setDraft({ ...draft, name: event.target.value })} placeholder="e.g. West India" />
            </label>
          </div>
          <GovButton type="submit" variant="primary" disabled={!draft.code.trim()}>Create region</GovButton>
        </form>
      )}
      {regions.length === 0 ? (
        <GovEmpty>No region has a user, a tenant or a request yet.</GovEmpty>
      ) : (
        <GovTable minWidth={720}>
          <thead>
            <tr><th>Region</th><th>Policy</th><th style={{ textAlign: "right" }}>Users</th><th style={{ textAlign: "right" }}>Tenants</th><th>Requests</th><th style={{ textAlign: "right" }}>Denied</th><th style={{ textAlign: "right" }}>By sovereignty rule</th></tr>
          </thead>
          <tbody>
            {regions.map((region) => (
              <tr key={region.region}>
                <td className="gov-mono"><strong>{region.region}</strong></td>
                <td><GovPill tone={permitTone(region.permitted)}>{permitLabel(region.permitted)}</GovPill></td>
                <td style={{ textAlign: "right" }}>{region.users}</td>
                <td style={{ textAlign: "right" }}>{region.tenants}</td>
                <td style={{ minWidth: 150 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5 }}>
                    <strong>{region.requests.toLocaleString()}</strong>
                    <span style={{ color: "var(--text-muted)" }}>{share(region.requests, totalRequests)}%</span>
                  </div>
                  <div aria-hidden="true" style={{ height: 5, marginTop: 4, borderRadius: 999, background: "var(--gov-strip-bg)" }}>
                    <div style={{ width: `${(region.requests / most) * 100}%`, height: "100%", borderRadius: 999, background: "var(--gov-info)" }} />
                  </div>
                </td>
                <td style={{ textAlign: "right" }}>{region.denied ? <GovPill tone="danger">{region.denied}</GovPill> : 0}</td>
                <td style={{ textAlign: "right" }}>{region.sovereigntyDenied ? <GovPill tone="danger">{region.sovereigntyDenied}</GovPill> : 0}</td>
              </tr>
            ))}
          </tbody>
        </GovTable>
      )}
    </GovCard>
  );
}
