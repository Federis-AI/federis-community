import type { AdminOverview, ClaimReadinessItem, ControlCenterSnapshot, ControlPlaneAnalyticsResponse } from "@federis/contracts";
import { Database, Download, KeyRound, Route } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { fetchAdminOverview, fetchAudit, fetchControlCenter, fetchControlPlaneAnalytics, triggerDRDrill } from "../../lib/api.js";
import { isAuditEventRelevantToTenant } from "../../lib/audit-events.js";
import { formatDateTime } from "../../lib/format-date.js";
import { disasterRecovery, networkSegmentation, operationsFigures } from "../../lib/sovereignty-console.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, GovStatGrid, GovTable, type GovTone } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { Skeleton, TableSkeleton } from "../LoadingSkeleton.js";
import { Tooltip } from "../Tooltip.js";

// Live evidence that requests stay inside the sovereign boundary and that the
// platform can recover: control readiness, service levels, the audit vault,
// network trust and disaster-recovery drills.

type Toast = (text: string, type?: "success" | "error" | "info") => void;

const CLAIM_TONE = (status: string): GovTone => (status === "READY" ? "success" : status === "PARTIAL" ? "warning" : "danger");
const msLabel = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`);
const yesNo = (value: boolean | undefined) => (value === undefined ? "—" : value ? "Yes" : "No");
const good = (condition: boolean | undefined): "success" | "warning" => (condition ? "success" : "warning");

const DRILL_TARGETS = [
  { target: "PostgreSQL Database", label: "Database restore", Icon: Database },
  { target: "Tokenization Vault", label: "Key vault sync", Icon: KeyRound },
  { target: "Inference Failover route", label: "Model route failover", Icon: Route }
] as const;

const download = (name: string, body: unknown) => {
  const blob = new Blob([JSON.stringify(body, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
};

function ControlDetailModal({ control, onClose, showToast }: { control: ClaimReadinessItem; onClose: () => void; showToast: Toast }) {
  return (
    <GovernanceModal flat title={control.title} subtitle={<GovPill tone={CLAIM_TONE(control.status)}>{control.status}</GovPill>} onClose={onClose}>
      {control.summary && <p className="gov-meta">{control.summary}</p>}
      <div className="gov-evidence-block">
        <div className="gov-evidence-block__label">Evidence</div>
        {control.evidence.length === 0 ? (
          <p className="gov-meta">No evidence collected yet.</p>
        ) : (
          <ul className="gov-list">
            {control.evidence.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="gov-evidence-block">
        <div className="gov-evidence-block__label">Open gaps</div>
        {control.gaps.length === 0 ? (
          <GovNotice tone="success">No open gaps.</GovNotice>
        ) : (
          <ul className="gov-list">
            {control.gaps.map((gap) => (
              <li key={gap}>{gap}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="gov-modal-actions">
        <GovButton
          icon={<Download size={14} aria-hidden="true" />}
          onClick={() => {
            download(`federis-control-${control.id}-${Date.now()}.json`, { artifactType: "CONTROL_READINESS", source: "control-center", generatedAt: new Date().toISOString(), control });
            showToast("Control readiness record downloaded.", "info");
          }}
        >
          Download Record
        </GovButton>
        <GovButton tone="info" variant="primary" onClick={onClose}>
          Close
        </GovButton>
      </div>
    </GovernanceModal>
  );
}

export function SovereigntyFailoverConsole({ activeTenant, activeWorkspace, showToast }: { activeTenant: string; activeWorkspace: string; showToast: Toast }) {
  const [controlCenter, setControlCenter] = useState<ControlCenterSnapshot | null>(null);
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [usage, setUsage] = useState<ControlPlaneAnalyticsResponse | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [selectedControl, setSelectedControl] = useState<ClaimReadinessItem | null>(null);
  const [drillRunning, setDrillRunning] = useState(false);
  const [drillLog, setDrillLog] = useState<string[]>([]);

  const load = useCallback(async () => {
    try {
      setLoadError(null);
      const [center, admin] = await Promise.all([fetchControlCenter(), fetchAdminOverview()]);
      setControlCenter(center);
      setOverview(admin);
    } catch (err: unknown) {
      setLoadError(err instanceof Error ? err.message : "Failed to load the control center.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Per-model workloads and measured latency from the audit trail, over the last 30 days.
  useEffect(() => {
    let cancelled = false;
    fetchControlPlaneAnalytics({ range: "30d", bucket: "day", groupBy: "department" })
      .then((analytics) => {
        if (cancelled) return;
        setUsage(analytics);
        setUsageError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setUsageError(cause instanceof Error ? cause.message : "Usage could not be loaded.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const figures = useMemo(() => (controlCenter ? operationsFigures(controlCenter) : null), [controlCenter]);
  const network = useMemo(() => (controlCenter && overview ? networkSegmentation(controlCenter, overview) : null), [controlCenter, overview]);
  const recovery = useMemo(() => (controlCenter && overview ? disasterRecovery(controlCenter, overview) : null), [controlCenter, overview]);

  const claims = controlCenter?.claimReadiness ?? null;
  const ready = claims?.filter((claim) => claim.status === "READY").length ?? 0;
  const partial = claims?.filter((claim) => claim.status === "PARTIAL").length ?? 0;
  const slos = overview?.sloStatus ?? [];
  const baselineSlos = slos.some((slo) => slo.source === "baseline");
  const latency = usage?.latency;
  const usagePending = !usage && !usageError;
  const workloads = (usage?.models ?? []).filter((model) => model.requests > 0);
  const workloadCost = workloads.reduce((sum, model) => sum + model.costINR, 0);
  const vault = controlCenter?.auditVault;
  const trust = controlCenter?.integrations;

  const exportPack = async () => {
    try {
      // The pack carries the whole trail for this tenant, so it is fetched when exported.
      const logs = await fetchAudit();
      const events = logs.events.filter((event) => isAuditEventRelevantToTenant(event, activeTenant));
      download(`bank_audit_governance_pack_${Date.now()}.json`, {
        standard: "RBI/DPDP Compliance Audit Ledger",
        exporter: "Federis AI Admin Console",
        timestamp: new Date().toISOString(),
        logChainHash: controlCenter?.posture.chainHeadHash || "unavailable — control-center data not loaded",
        claimReadiness: controlCenter?.claimReadiness ?? [],
        auditVault: controlCenter?.auditVault ?? null,
        eventsCount: events.length,
        events
      });
      showToast("Exported Bank compliance audit ledger.", "success");
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to export the compliance pack.", "error");
    }
  };

  const runDrill = async (component: string) => {
    const isDatabase = component.toLowerCase().includes("database");
    setDrillRunning(true);
    setDrillLog([`[DR] Requesting live resilience-provider drill for ${component}...`]);
    try {
      const response = await triggerDRDrill({
        type: isDatabase ? "restore-test" : "partial-failover",
        scope: { services: [component], regions: ["IN"] },
        scenario: {
          name: `${component} recovery validation`,
          description: `Validate recovery and failover posture for ${component}.`,
          failureMode: isDatabase ? "database-corruption" : "network-partition",
          severity: "medium"
        },
        restoration: { targetEnvironment: "dr-environment" },
        validation: {
          healthChecks: ["readiness", "integrity", "latency"],
          dataIntegrityTests: ["audit-chain", "configuration-drift"],
          performanceBaseline: { maxLatencyMs: 500, minThroughputRps: 1 }
        },
        rollback: { automatic: true, timeoutMinutes: 15 },
        metadata: { requestedFrom: "forensics-sovereignty-failover-controls", tenant: activeTenant, workspace: activeWorkspace }
      });
      setDrillLog([
        `[DR] Provider accepted drill ${response.drillId || response.id || "unknown"}.`,
        `[DR] Status: ${response.status || "unknown"}.`,
        `[DR] Type: ${response.type || "unknown"}.`,
        `[DR] RTO target: ${response.metrics?.rto?.target ?? response.metrics?.rto?.actual ?? "reported by provider"}.`,
        `[DR] RPO target: ${response.metrics?.rpo?.target ?? response.metrics?.rpo?.actual ?? "reported by provider"}.`
      ]);
      await load();
      showToast(`DR drill request submitted for ${component}.`, "success");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to start live DR drill.";
      setDrillLog((previous) => [...previous, "[DR] Provider rejected or failed the drill request.", `[DR] ${message}`]);
      showToast(message, "error");
    } finally {
      setDrillRunning(false);
    }
  };

  return (
    <>
      <GovCard>
        <GovSectionHead
          title="Sovereignty & Failover Controls"
          description="Live evidence that requests stay inside the sovereign boundary and that the platform can recover: control readiness, service levels, the audit vault, network trust and disaster-recovery drills."
          actions={
            <GovButton tone="info" variant="primary" icon={<Download size={14} aria-hidden="true" />} onClick={() => void exportPack()}>
              Export Compliance Pack
            </GovButton>
          }
        />
        {loadError && <GovNotice tone="danger">{loadError}</GovNotice>}
      </GovCard>

      <GovCard style={{ marginTop: 14 }}>
        <GovSectionHead
          title={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Sovereignty Control Matrix
              <Tooltip text="Each control the platform claims (sovereign boundary, guarded generation, traceability…), with the evidence the control center collected for it and any gaps still open." />
            </span>
          }
          description="Select a control to see its evidence and open gaps."
          actions={
            claims ? (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <GovPill tone="success">{ready} ready</GovPill>
                <GovPill tone="warning">{partial} partial</GovPill>
                {claims.length - ready - partial > 0 && <GovPill tone="danger">{claims.length - ready - partial} need attention</GovPill>}
              </div>
            ) : undefined
          }
        />
        {claims === null ? (
          <GovNotice tone="warning">Control readiness is unavailable — the control center did not respond. Retry or check the API connection.</GovNotice>
        ) : claims.length === 0 ? (
          <GovEmpty>The control center reported no controls.</GovEmpty>
        ) : (
          <div className="gov-claims">
            {claims.map((claim) => (
              <button key={claim.id} type="button" className="gov-claim" onClick={() => setSelectedControl(claim)}>
                <span className="gov-claim__head">
                  <strong>{claim.title}</strong>
                  <GovPill tone={CLAIM_TONE(claim.status)}>{claim.status}</GovPill>
                </span>
                <span className="gov-claim__summary">{claim.summary || claim.evidence[0] || "No summary reported."}</span>
                <span className="gov-claim__foot" data-open={claim.gaps.length > 0 ? "true" : undefined}>
                  {claim.evidence.length} evidence item{claim.evidence.length === 1 ? "" : "s"} · {claim.gaps.length === 0 ? "no open gaps" : `${claim.gaps.length} open gap${claim.gaps.length === 1 ? "" : "s"}`}
                </span>
              </button>
            ))}
          </div>
        )}
      </GovCard>

      <div className="gov-two-col" style={{ marginTop: 14 }}>
        <GovCard>
          <GovSectionHead
            title={
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                Service Levels
                <Tooltip text="Response time measured from the audit trail (request received to response delivered), and the service-level objectives configured for this deployment." />
              </span>
            }
            description="Measured response time over the last 30 days, and the configured objectives."
          />
          <GovStatGrid
            minWidth={160}
            items={[
              {
                label: "P95 response time",
                value: latency && latency.samples > 0 ? msLabel(latency.p95Ms) : usagePending ? <Skeleton width="3em" /> : "—",
                sub: usageError ? "Unavailable" : latency ? `${latency.samples.toLocaleString()} measured request(s)` : <Skeleton width="9em" />
              },
              {
                label: "Median response time",
                value: latency && latency.samples > 0 ? msLabel(latency.p50Ms) : usagePending ? <Skeleton width="3em" /> : "—",
                sub: "From the audit trail"
              }
            ]}
          />
          <div style={{ marginTop: 14 }}>
            {slos.length === 0 ? (
              <GovEmpty>No service-level objectives configured.</GovEmpty>
            ) : (
              <>
                {baselineSlos && (
                  <GovNotice tone="warning">
                    Objectives marked <strong>Baseline</strong> are the platform's example values — not measured on this deployment. Supply real ones with <code>FEDERIS_ADMIN_SLO_STATUS_PATH</code>.
                  </GovNotice>
                )}
                <GovTable minWidth={460}>
                  <thead>
                    <tr>
                      <th>Objective</th>
                      <th>Target</th>
                      <th>Current</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {slos.map((slo) => (
                      <tr key={slo.id} className="gov-request-row">
                        <td>
                          <strong>{slo.service}</strong>
                          <div className="gov-meta" style={{ margin: 0 }}>{slo.objective}</div>
                        </td>
                        <td className="gov-mono">{slo.target}</td>
                        <td className="gov-mono">{slo.current}</td>
                        <td>
                          {slo.source === "baseline" ? <GovPill tone="warning">Baseline</GovPill> : <GovPill tone={slo.status === "HEALTHY" ? "success" : slo.status === "WARNING" ? "warning" : "danger"}>{slo.status}</GovPill>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </GovTable>
              </>
            )}
          </div>
        </GovCard>

        <GovCard>
          <GovSectionHead
            title={
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                Audit Vault
                <Tooltip text="Where the tamper-evident audit chain is kept, and how it is protected: append-only storage, signed anchors and a mirror copy." />
              </span>
            }
            description="How the tamper-evident audit chain is stored and protected."
          />
          {vault ? (
            <GovStatGrid
              minWidth={140}
              items={[
                { label: "Storage", value: vault.mode, sub: vault.durable ? "durable" : "not durable", tone: good(vault.durable) },
                { label: "Append-only", value: yesNo(vault.appendOnly), tone: good(vault.appendOnly) },
                { label: "Signed anchors", value: yesNo(vault.signed), tone: good(vault.signed) },
                { label: "Mirrored", value: yesNo(vault.mirrored), tone: good(vault.mirrored) },
                { label: "Anchors", value: vault.anchorCount.toLocaleString(), sub: vault.anchorType },
                { label: "Last anchor", value: vault.lastAnchorAt ? formatDateTime(vault.lastAnchorAt) : "None yet", isText: true }
              ]}
            />
          ) : (
            <GovEmpty>Audit vault posture is unavailable.</GovEmpty>
          )}
        </GovCard>
      </div>

      <GovCard style={{ marginTop: 14 }}>
        <GovSectionHead title="Sovereign Workloads" description="Governed AI requests per model over the last 30 days, from the audit trail. Cost is GPU time × the department's rate (Departments)." />
        <GovStatGrid
          minWidth={200}
          items={[
            { label: "Requests (30 days)", value: usage ? usage.totals.requests.toLocaleString() : "—", sub: "Governed AI requests" },
            {
              label: "Cost (30 days)",
              value: usage ? `₹${workloadCost.toLocaleString("en-IN", { maximumFractionDigits: 2 })}` : "—",
              sub: usage ? `${usage.cost.ratedRequests} priced, ${usage.cost.unratedRequests} without a department rate` : ""
            },
            { label: "Refusal rate", value: figures ? `${figures.refusalRatePercent}%` : "—", sub: "Refused or denied, since the API started" },
            { label: "Private routing", value: figures ? `${figures.sovereignPercentage}%` : "—", sub: "From the deployment's private-network posture" }
          ]}
        />
        <div style={{ marginTop: 14 }}>
          <GovTable minWidth={820}>
            <thead>
              <tr>
                <th>Model</th>
                <th>Runtime</th>
                <th>Requests</th>
                <th>Policy denials</th>
                <th>Guardrail interventions</th>
                <th>Avg latency</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {usageError ? (
                <tr>
                  <td colSpan={7}>Usage could not be loaded: {usageError}</td>
                </tr>
              ) : !usage ? (
                <TableSkeleton rows={4} columns={7} label="Loading governed AI usage" />
              ) : workloads.length === 0 ? (
                <tr>
                  <td colSpan={7}>No governed AI requests in the last 30 days.</td>
                </tr>
              ) : (
                workloads.map((model) => (
                  <tr key={model.modelId} className="gov-request-row">
                    <td>
                      <strong>{model.displayName}</strong>
                      <div className="gov-meta gov-mono" style={{ margin: 0 }}>{model.modelId}</div>
                    </td>
                    <td>{model.runtimeTarget}</td>
                    <td className="gov-mono">{model.requests.toLocaleString()}</td>
                    <td><GovPill tone={model.policyViolations > 0 ? "warning" : "success"}>{model.policyViolations}</GovPill></td>
                    <td><GovPill tone={model.guardrailInterventions > 0 ? "warning" : "success"}>{model.guardrailInterventions}</GovPill></td>
                    <td className="gov-mono">{model.avgLatencyMs > 0 ? msLabel(model.avgLatencyMs) : "—"}</td>
                    <td className="gov-mono">{model.costINR > 0 ? `₹${model.costINR.toLocaleString("en-IN", { maximumFractionDigits: 2 })}` : "—"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </GovTable>
        </div>
      </GovCard>

      <div className="gov-two-col" style={{ marginTop: 14 }}>
        <GovCard>
          <GovSectionHead
            title={
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                Network Trust & Segmentation
                <Tooltip text="The platform's integration components and whether service-to-service traffic between them is mutually authenticated (mTLS) with workload identity." />
              </span>
            }
            description="Platform components and whether traffic between them is mutually authenticated."
          />
          <GovStatGrid
            minWidth={120}
            items={[
              { label: "Mesh status", value: network?.status ?? "—", isText: true, tone: good(network?.status === "VERIFIED") },
              { label: "Service mTLS", value: trust?.serviceMtlsMode ?? "—", isText: true, tone: good(trust?.serviceMtlsMode === "strict") },
              { label: "Workload identity", value: trust?.workloadIdentityMode ?? "—", isText: true, tone: good(trust?.workloadIdentityMode === "spiffe") }
            ]}
          />
          <div style={{ marginTop: 14 }}>
            {!network || network.zones.length === 0 ? (
              <GovEmpty>No platform components reported.</GovEmpty>
            ) : (
              <div className="gov-zones">
                {network.zones.map((zone) => (
                  <div key={zone.id} className="gov-zone">
                    <div className="gov-zone__head">
                      <strong>{zone.name}</strong>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                        <GovPill tone={zone.status === "PLANNED" ? "warning" : "info"} title="Whether the deployment manifests for this component are in the platform's GitOps path">
                          {zone.status === "READY" ? "Manifests present" : zone.status === "PARTIAL" ? "Partially configured" : "Planned"}
                        </GovPill>
                        <GovPill tone={["Connected", "Verified"].includes(zone.runtimeStatus) ? "success" : ["Degraded", "Unavailable"].includes(zone.runtimeStatus) ? "danger" : "neutral"}>Runtime: {zone.runtimeStatus}</GovPill>
                        <GovPill tone={zone.mtls === "STRICT" ? "success" : "warning"}>mTLS {zone.mtls === "STRICT" ? "strict" : "not verified"}</GovPill>
                      </div>
                    </div>
                    {zone.notes.length > 0 && (
                      <ul className="gov-list" style={{ marginBottom: 0 }}>
                        {zone.notes.map((note) => (
                          <li key={note}>{note}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </GovCard>

        <GovCard>
          <GovSectionHead
            title={
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                Disaster Recovery
                <Tooltip text="Recovery objectives from the drills the platform has run, its latest backup, and targeted failover drills you can run now. RBI's IT framework expects recovery to be tested, not assumed." />
              </span>
            }
            description="Recovery objectives, backups and targeted failover drills."
          />
          {recovery?.baseline && (
            <GovNotice tone="warning">
              Records marked <strong>Baseline</strong> are the platform's example backups and drills — not run on this deployment. Drills you run below are recorded as real evidence.
            </GovNotice>
          )}
          <GovStatGrid
            minWidth={140}
            items={[
              { label: "Strategy", value: recovery?.strategy ?? "—", isText: true },
              { label: "RPO", value: recovery?.rpo ?? "—", isText: true },
              { label: "RTO", value: recovery?.rto ?? "—", isText: true },
              { label: "Last backup", value: recovery ? `${recovery.lastBackup}${recovery.latestBackupBaseline ? " · baseline" : ""}` : "—", isText: true },
              { label: "Last restore drill", value: recovery ? `${recovery.lastRestoreDrill}${recovery.latestDrillBaseline ? " · baseline" : ""}` : "—", isText: true }
            ]}
          />
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, margin: "14px 0 12px" }}>
            {DRILL_TARGETS.map(({ target, label, Icon }) => (
              <GovButton key={target} icon={<Icon size={14} aria-hidden="true" />} disabled={drillRunning} onClick={() => void runDrill(target)}>
                {label}
              </GovButton>
            ))}
          </div>
          <div className="terminal" style={{ height: 140, minHeight: 140, marginBottom: 14 }}>
            {drillLog.length > 0 ? (
              drillLog.map((line, index) => (
                <div key={index} className="terminal__line">
                  {line}
                </div>
              ))
            ) : (
              <div className="gov-meta" style={{ textAlign: "center", padding: 40 }}>Run a drill above to see its progress here.</div>
            )}
          </div>
          <div className="gov-evidence-block__label">Drill history</div>
          {!recovery || recovery.drills.length === 0 ? (
            <GovEmpty>No DR drills have been reported yet.</GovEmpty>
          ) : (
            <GovTable minWidth={420}>
              <thead>
                <tr>
                  <th>Target</th>
                  <th>Status</th>
                  <th>Completed</th>
                  <th>RTO target</th>
                </tr>
              </thead>
              <tbody>
                {recovery.drills.map((drill) => (
                  <tr key={drill.id} className="gov-request-row">
                    <td>
                      <strong>{drill.target}</strong>
                      {drill.baseline && <> <GovPill tone="warning">Baseline</GovPill></>}
                    </td>
                    <td><GovPill tone={drill.status === "PASSED" ? "success" : drill.status === "ATTENTION" ? "warning" : "danger"}>{drill.status}</GovPill></td>
                    <td className="gov-meta" style={{ margin: 0 }}>{formatDateTime(drill.completedAt)}</td>
                    <td className="gov-mono">{drill.rtoTargetMinutes} min</td>
                  </tr>
                ))}
              </tbody>
            </GovTable>
          )}
        </GovCard>
      </div>

      {selectedControl && <ControlDetailModal control={selectedControl} onClose={() => setSelectedControl(null)} showToast={showToast} />}
    </>
  );
}
