import type { ComponentStatusRecord } from "@federis/contracts";

import { timeAgo } from "../../lib/time-ago.js";
import { checkTone, isStale, latestCheck, statusPillTone, STATUS_LABEL, type ComponentGroupRows } from "../../lib/system-status.js";
import { GovButton, GovCard, GovPill, GovSectionHead } from "../governance-ui.js";

// One type of component, a card for each: its status, why, when it was last
// checked, what that check found, and a probe that runs its live health check.

export function ComponentGroupCard({
  group,
  canProbe,
  probing,
  onProbe
}: {
  group: ComponentGroupRows;
  canProbe: boolean;
  probing: ReadonlySet<string>;
  onProbe: (component: ComponentStatusRecord) => void;
}) {
  return (
    <section aria-label={group.label}>
      <GovSectionHead title={group.label} description={`${group.components.length} component${group.components.length === 1 ? "" : "s"}`} />
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))", gap: 14 }}>
        {group.components.map((component) => {
          const check = latestCheck(component);
          const running = probing.has(component.componentId);
          return (
            <GovCard key={component.componentId} style={{ margin: 0, display: "flex", flexDirection: "column" }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 10, flex: 1 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
                  <span className="gov-mono" style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{component.componentId}</span>
                  <GovPill tone={statusPillTone(component.status)} dot>
                    {STATUS_LABEL[component.status] ?? component.status}
                  </GovPill>
                </div>
                {component.statusReason && <div style={{ color: "var(--text-secondary)", fontSize: 13 }}>{component.statusReason}</div>}
                <div style={{ color: "var(--text-muted)", fontSize: 12 }} title={component.lastCheckedAt ? new Date(component.lastCheckedAt).toLocaleString() : undefined}>
                  Last checked: {component.lastCheckedAt ? timeAgo(component.lastCheckedAt) : "Never"}
                  {component.lastCheckedAt && isStale(component) && " (not current)"}
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 12, borderTop: "1px solid var(--gov-border)", paddingTop: 10, marginTop: "auto" }}>
                  <div style={{ fontSize: 12, minWidth: 0 }}>
                    {check ? (
                      <span style={{ display: "inline-flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
                        <GovPill tone={checkTone(check.status)}>{check.status}</GovPill>
                        <span style={{ color: "var(--text-secondary)" }}>{check.message}</span>
                        {typeof check.durationMs === "number" && check.status !== "SKIPPED" && <span style={{ color: "var(--text-muted)" }}>{check.durationMs} ms</span>}
                      </span>
                    ) : (
                      <span style={{ color: "var(--text-muted)" }}>No check recorded</span>
                    )}
                  </div>
                  {canProbe &&
                    (component.probeable ? (
                      <GovButton disabled={running} onClick={() => onProbe(component)} aria-label={`Probe ${component.componentId}`}>
                        {running ? "Probing…" : "Probe"}
                      </GovButton>
                    ) : (
                      <span style={{ color: "var(--text-muted)", fontSize: 12, whiteSpace: "nowrap" }}>No live probe</span>
                    ))}
                </div>
              </div>
            </GovCard>
          );
        })}
      </div>
    </section>
  );
}
