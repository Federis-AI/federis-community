import { Activity, CheckCircle2, Layers, RefreshCw, ShieldAlert, XCircle, AlertTriangle } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ComponentStatusRecord, ComponentStatusesResponse } from "@federis/contracts";

import { ComponentGroupCard } from "../components/system-status/ComponentGroupCard.js";
import { GovButton, GovEmpty, GovNotice, GovPageHeader, GovScope, GovStatGrid } from "../components/governance-ui.js";
import { Skeleton } from "../components/LoadingSkeleton.js";
import { fetchComponentStatuses, probeComponentStatus } from "../lib/api.js";
import { useCapabilities } from "../lib/capabilities.js";
import { groupByType, PROBE_CAPABILITY } from "../lib/system-status.js";

// The platform's components and their status. A probe runs the component's
// live health check and stores what it found; a component with no live check
// is left as it was and says so.

type Outcome = { tone: "success" | "warning" | "danger"; text: string };

export function SystemStatusPage() {
  const { can } = useCapabilities();
  const canProbe = can("POST", PROBE_CAPABILITY);
  const [data, setData] = useState<ComponentStatusesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [probing, setProbing] = useState<ReadonlySet<string>>(new Set());
  const [outcome, setOutcome] = useState<Outcome>();

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setData(await fetchComponentStatuses());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Component status data unavailable.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const probe = async (component: ComponentStatusRecord): Promise<Outcome> => {
    setProbing((current) => new Set(current).add(component.componentId));
    try {
      const result = await probeComponentStatus(component.componentId);
      const failed = result.checks.some((check) => check.status === "FAIL");
      return { tone: failed ? "danger" : "success", text: `${component.componentId}: ${result.summary}${failed ? ` — ${result.checks.find((check) => check.status === "FAIL")?.message}` : ""}` };
    } catch (err) {
      return { tone: "danger", text: `${component.componentId}: probe did not run — ${err instanceof Error ? err.message : "unknown error"}` };
    } finally {
      setProbing((current) => {
        const next = new Set(current);
        next.delete(component.componentId);
        return next;
      });
    }
  };

  const probeOne = async (component: ComponentStatusRecord) => {
    setOutcome(await probe(component));
    await load();
  };

  const probeable = useMemo(() => (data?.components ?? []).filter((component) => component.probeable), [data]);
  const probeAll = async () => {
    const results: Outcome[] = [];
    for (const component of probeable) results.push(await probe(component));
    const failed = results.filter((result) => result.tone === "danger");
    setOutcome(
      failed.length === 0
        ? { tone: "success", text: `Probed ${results.length} component${results.length === 1 ? "" : "s"}: all live checks passed.` }
        : { tone: "danger", text: `Probed ${results.length}: ${failed.length} failed. ${failed.map((result) => result.text).join(" · ")}` }
    );
    await load();
  };

  const first = loading && !data;
  const wait = <Skeleton width="2em" />;
  const summary = data?.summary;
  const groups = useMemo(() => groupByType(data?.components ?? []), [data]);

  return (
    <GovScope className="gov-flat">
      <GovPageHeader
        icon={<Activity size={22} />}
        title="System Status"
        subtitle="Each platform component's status and the latest live health check it recorded. Probe a component to run its health check now."
      />
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
        {canProbe && (
          <GovButton disabled={loading || probing.size > 0 || probeable.length === 0} onClick={() => void probeAll()}>
            {probing.size > 0 ? "Probing…" : `Probe all (${probeable.length})`}
          </GovButton>
        )}
        <GovButton icon={<RefreshCw size={14} aria-hidden="true" />} disabled={loading} onClick={() => void load()}>
          {loading ? "Refreshing…" : "Refresh"}
        </GovButton>
        {data && <span style={{ color: "var(--text-muted)", fontSize: 12 }}>Updated {new Date(data.timestamp).toLocaleString()}</span>}
      </div>

      {error && (
        <GovNotice tone="danger" action={<GovButton onClick={() => void load()}>Retry</GovButton>}>
          Could not load component statuses: {error}
        </GovNotice>
      )}
      {outcome && <GovNotice tone={outcome.tone}>{outcome.text}</GovNotice>}

      <GovStatGrid
        minWidth={170}
        items={[
          { label: "Components", value: first ? wait : (summary?.total ?? "—"), icon: <Layers size={14} />, valueColor: "var(--text-secondary)" },
          { label: "Verified", value: first ? wait : (summary?.verified ?? "—"), icon: <CheckCircle2 size={14} />, valueColor: "var(--accent-emerald)" },
          { label: "Connected", value: first ? wait : (summary?.connected ?? "—"), icon: <Activity size={14} />, valueColor: "var(--accent-cyan)" },
          { label: "Not yet verified", value: first ? wait : summary ? summary.demo + summary.configured : "—", icon: <ShieldAlert size={14} />, valueColor: "var(--text-secondary)", sub: "demo or configured" },
          { label: "Degraded", value: first ? wait : (summary?.degraded ?? "—"), icon: <AlertTriangle size={14} />, valueColor: "var(--accent-orange)" },
          { label: "Unavailable", value: first ? wait : (summary?.unavailable ?? "—"), icon: <XCircle size={14} />, valueColor: "var(--accent-rose)" }
        ]}
      />

      <div style={{ display: "flex", flexDirection: "column", gap: 14, marginTop: 14 }}>
        {data && groups.length === 0 && <GovEmpty>No components are registered with the platform.</GovEmpty>}
        {groups.map((group) => (
          <ComponentGroupCard key={group.type} group={group} canProbe={canProbe} probing={probing} onProbe={(component) => void probeOne(component)} />
        ))}
      </div>
    </GovScope>
  );
}

export default SystemStatusPage;
