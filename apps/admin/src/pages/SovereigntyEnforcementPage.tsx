import { Ban, Globe2, MapPinned, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { EnforcementPanel } from "../components/sovereignty/EnforcementPanel.js";
import { RegulatoryPanel } from "../components/sovereignty/RegulatoryPanel.js";
import { RoutingPanel } from "../components/sovereignty/RoutingPanel.js";
import { RegionsTable } from "../components/sovereignty/RegionsTable.js";
import { RulesPanel } from "../components/sovereignty/RulesPanel.js";
import { ViolationsLog } from "../components/sovereignty/ViolationsLog.js";
import { GovButton, GovNotice, GovPageHeader, GovScope, GovStatGrid, GovTabs } from "../components/governance-ui.js";
import { Skeleton } from "../components/LoadingSkeleton.js";
import { fetchSovereigntyOverview, type SovereigntyOverview } from "../lib/api.js";
import { regionsInUse, WINDOWS } from "../lib/sovereignty.js";

// Where data and requests may go, and what the platform did about those that
// should not. Everything is read from the policy engine's configuration, the
// published Data Sovereignty policy and the audit trail.

type Tab = "enforcement" | "routing" | "regions" | "rules" | "violations" | "regulatory";

export function SovereigntyEnforcementPage({ onNavigate, canOpen }: { onNavigate: (tabId: string) => void; canOpen: (tabId: string) => boolean }) {
  const [tab, setTab] = useState<Tab>("enforcement");
  const [days, setDays] = useState<number>(30);
  const [overview, setOverview] = useState<SovereigntyOverview | null>(null);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setOverview(await fetchSovereigntyOverview(days));
    } catch (err) {
      setError(err instanceof Error ? err.message : "The sovereignty overview could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [days]);
  useEffect(() => {
    void load();
  }, [load]);

  const first = loading && !overview;
  const wait = <Skeleton width="2em" />;
  const allowed = overview?.enforcement.publishedAllowedRegions;
  const tabs: Array<{ id: Tab; label: string }> = [
    { id: "enforcement", label: "Enforcement" },
    { id: "routing", label: "Live routing" },
    { id: "regions", label: "Regions" },
    { id: "rules", label: "Geofence rules" },
    { id: "violations", label: "Violations log" },
    ...(canOpen("compliance-controls") ? [{ id: "regulatory" as const, label: "Regulatory compliance" }] : [])
  ];

  return (
    <GovScope className="gov-flat">
      <GovPageHeader icon={<Globe2 size={22} />} title="Sovereignty Enforcement" subtitle="Where data and requests may go, and what the platform did about those that should not: the enforced boundary, traffic by region and the denials." />
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
        <label style={{ display: "inline-flex", gap: 8, alignItems: "center", fontSize: 13 }}>
          Window
          <select className="gov-select" value={days} onChange={(event) => setDays(Number(event.target.value))}>
            {WINDOWS.map((window) => <option key={window} value={window}>Last {window} days</option>)}
          </select>
        </label>
        <div style={{ marginLeft: "auto" }}>
          <GovButton disabled={loading} onClick={() => void load()}>{loading ? "Refreshing…" : "Refresh"}</GovButton>
        </div>
      </div>

      {error && <GovNotice tone="danger" action={<GovButton onClick={() => void load()}>Retry</GovButton>}>Could not load the sovereignty overview: {error}</GovNotice>}

      <GovStatGrid
        minWidth={190}
        items={[
          { label: "Regions in use", value: first ? wait : overview ? regionsInUse(overview.regions).length : "—", icon: <MapPinned size={14} />, valueColor: "var(--accent-cyan)", sub: "with a user, a tenant or a request" },
          { label: "Permitted regions", value: first ? wait : allowed ? allowed.length : "—", icon: <ShieldCheck size={14} />, valueColor: "var(--accent-emerald)", sub: allowed ? allowed.join(", ") || "none" : "no policy published" },
          { label: "Requests", value: first ? wait : (overview?.totals.requests ?? "—").toLocaleString(), icon: <Globe2 size={14} />, valueColor: "var(--accent-indigo)", sub: `last ${days} days` },
          { label: "Denied by a sovereignty rule", value: first ? wait : (overview?.totals.sovereigntyDenied ?? "—").toLocaleString(), icon: <Ban size={14} />, valueColor: "var(--accent-rose)", sub: overview ? `${overview.totals.denied} denied for any reason` : undefined }
        ]}
      />

      <div style={{ margin: "14px 0" }}>
        <GovTabs tabs={tabs} active={tab} onChange={setTab} label="Sovereignty sections" />
      </div>

      {tab === "enforcement" && (overview ? <EnforcementPanel enforcement={overview.enforcement} canOpen={canOpen} onOpen={onNavigate} /> : <div className="skeleton-card" style={{ height: 260 }} aria-busy="true" />)}
      {tab === "routing" && <RoutingPanel regions={overview?.regions ?? []} />}
      {tab === "regions" && (overview ? <RegionsTable regions={overview.regions} totalRequests={overview.totals.requests} windowDays={days} /> : <div className="skeleton-card" style={{ height: 200 }} aria-busy="true" />)}
      {tab === "rules" && <RulesPanel permitted={allowed ?? null} regionNames={overview?.regions.map((region) => region.region) ?? []} canOpen={canOpen} onOpen={onNavigate} />}
      {tab === "violations" && <ViolationsLog windowDays={days} />}
      {tab === "regulatory" && <RegulatoryPanel canOpen={canOpen} onOpen={onNavigate} />}
    </GovScope>
  );
}

export default SovereigntyEnforcementPage;
