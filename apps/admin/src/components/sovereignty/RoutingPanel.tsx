import { useCallback, useEffect, useState } from "react";

import { fetchSovereigntyRouting, type SovereigntyRouting } from "../../lib/api.js";
import { barHeights, permitLabel, permitTone, ROUTING_REFRESH_MS, ROUTING_WINDOWS, type Region } from "../../lib/sovereignty.js";
import { timeAgo } from "../../lib/time-ago.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead } from "../governance-ui.js";

// Where requests are going right now: for each region, the requests that
// targeted it over the chosen window, split into time buckets, with the denials.
// Read from the audit trail every 30 seconds; the platform records no latency
// or node counts per region, so none is shown.

export function RoutingPanel({ regions }: { regions: readonly Region[] }) {
  const [minutes, setMinutes] = useState<number>(60);
  const [routing, setRouting] = useState<SovereigntyRouting | null>(null);
  const [error, setError] = useState<string>();
  const [updatedAt, setUpdatedAt] = useState<Date>();

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await fetchSovereigntyRouting(minutes, signal);
      setRouting(next);
      setUpdatedAt(new Date());
      setError(undefined);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : "The routing could not be loaded.");
    }
  }, [minutes]);

  useEffect(() => {
    const controller = new AbortController();
    setRouting(null);
    void load(controller.signal);
    const timer = setInterval(() => void load(controller.signal), ROUTING_REFRESH_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [load]);

  const permitted = (region: string) => regions.find((candidate) => candidate.region === region)?.permitted ?? null;
  const peak = Math.max(0, ...(routing?.regions.flatMap((region) => region.series) ?? []));

  return (
    <GovCard as="section" aria-label="Live routing" style={{ margin: 0 }}>
      <GovSectionHead
        title="Live routing"
        description={routing ? `Requests by the region they targeted, in ${routing.bucketMinutes}-minute slices. Refreshes every 30 seconds${updatedAt ? `; last at ${updatedAt.toLocaleTimeString()}` : ""}.` : "Requests by the region they targeted."}
        actions={
          <span style={{ display: "inline-flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <select className="gov-select" aria-label="Routing window" value={minutes} onChange={(event) => setMinutes(Number(event.target.value))}>
              {ROUTING_WINDOWS.map((window) => <option key={window.minutes} value={window.minutes}>{window.label}</option>)}
            </select>
            <GovButton onClick={() => void load()}>Refresh</GovButton>
          </span>
        }
      />
      {error && <GovNotice tone="danger" action={<GovButton onClick={() => void load()}>Retry</GovButton>}>Could not load the routing: {error}</GovNotice>}
      {!routing && !error && <div className="gov-regions-grid">{[0, 1, 2].map((key) => <div key={key} className="skeleton-card" style={{ height: 150 }} aria-busy="true" />)}</div>}
      {routing && routing.regions.length === 0 && <GovEmpty>No request targeted a region in this window.</GovEmpty>}
      {routing && routing.regions.length > 0 && (
        <div className="gov-regions-grid">
          {routing.regions.map((region) => (
            <div key={region.region} className="gov-region-card" aria-label={`${region.region} routing`}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <strong className="gov-mono" style={{ fontSize: 15 }}>{region.region}</strong>
                <GovPill tone={permitTone(permitted(region.region))}>{permitLabel(permitted(region.region))}</GovPill>
              </div>
              <div style={{ display: "flex", gap: 18, margin: "10px 0 8px" }}>
                <div><div style={{ fontSize: 22, fontWeight: 700 }}>{region.requests.toLocaleString()}</div><div className="gov-meta" style={{ margin: 0 }}>requests</div></div>
                <div><div style={{ fontSize: 22, fontWeight: 700, color: region.denied ? "var(--accent-rose)" : undefined }}>{region.denied}</div><div className="gov-meta" style={{ margin: 0 }}>denied</div></div>
                <div><div style={{ fontSize: 22, fontWeight: 700, color: region.sovereigntyDenied ? "var(--accent-rose)" : undefined }}>{region.sovereigntyDenied}</div><div className="gov-meta" style={{ margin: 0 }}>by sovereignty rule</div></div>
              </div>
              <div role="img" aria-label={`${region.region} requests per ${routing.bucketMinutes} minutes, oldest first: ${region.series.join(", ")}`} style={{ display: "flex", alignItems: "flex-end", gap: 3, height: 44 }}>
                {barHeights(region.series, peak).map((height, index) => (
                  <span key={index} style={{ flex: 1, height: `${Math.max(height * 100, region.series[index] ? 6 : 2)}%`, borderRadius: 2, background: region.series[index] ? "var(--gov-info)" : "var(--gov-strip-bg)" }} />
                ))}
              </div>
              <div className="gov-meta" style={{ margin: "6px 0 0" }}>Last request <span title={new Date(region.lastRequestAt).toLocaleString()}>{timeAgo(region.lastRequestAt)}</span></div>
            </div>
          ))}
        </div>
      )}
    </GovCard>
  );
}
