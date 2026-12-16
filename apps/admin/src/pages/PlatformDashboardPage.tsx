import { Activity } from "lucide-react";

import type { ControlCenterSnapshot } from "@federis/contracts";

import { GovButton, GovCard, GovEmpty, GovNotice, GovPageHeader, GovPill, GovScope, GovSectionHead, GovStatGrid, GovTable, type GovTone } from "../components/governance-ui.js";
import { Skeleton, TableSkeleton } from "../components/LoadingSkeleton.js";

// The live platform dashboard: request and audit totals, the operational
// posture and the registered providers, all from the authenticated
// control-center API. Nothing is shown until that API answers.

type Props = {
  snapshot: ControlCenterSnapshot | null;
  error: string | null;
  /** Whether the signed-in role may read the control center at all. */
  canRead: boolean;
  onOpenAssistant: () => void;
};

const healthTone = (status: string): GovTone => {
  const value = status.toUpperCase();
  return value === "HEALTHY" ? "success" : value === "DEGRADED" || value === "WARNING" ? "warning" : value === "UNKNOWN" ? "neutral" : "danger";
};

// The gateway lane's circuit breaker, in words: CLOSED is the healthy state.
const CIRCUIT_RANK: Record<string, number> = { OPEN: 3, HALF_OPEN: 2, CLOSED: 1, UNKNOWN: 0 };
const GATEWAY: Record<string, { label: string; tone: GovTone }> = {
  OPEN: { label: "Degraded (circuit open)", tone: "danger" },
  HALF_OPEN: { label: "Recovering", tone: "warning" },
  CLOSED: { label: "Healthy", tone: "success" },
  UNKNOWN: { label: "No traffic yet", tone: "neutral" }
};

const STAT_LABELS = ["Requests", "Answered", "Denied", "Refused", "Audit events", "Providers"];
const POSTURE_LABELS = ["Overall status", "Secure bootstrap", "Retrieval", "Audit integrity", "Inference gateway"];

function Header() {
  return <GovPageHeader icon={<Activity size={22} />} title="Platform Operations" subtitle="Live control plane: values on this page are returned by the authenticated control-center API" />;
}

export function PlatformDashboardPage({ snapshot, error, canRead, onOpenAssistant }: Props) {
  if (!canRead) {
    return (
      <GovScope>
        <GovCard style={{ maxWidth: 760, margin: "36px auto" }}>
          <GovSectionHead
            title="Your Federis workspace is ready"
            description="Platform-wide operations telemetry is restricted to authorized operators. You can use the governed AI Assistant with the permissions and data access assigned to your account."
          />
          <GovButton tone="info" variant="primary" onClick={onOpenAssistant}>
            Open AI Assistant
          </GovButton>
        </GovCard>
      </GovScope>
    );
  }

  // First load: the dashboard's own layout, values still to come.
  if (!snapshot && !error) {
    return (
      <GovScope>
        <div aria-busy="true" aria-label="Loading platform operations">
          <Header />
          <GovStatGrid items={STAT_LABELS.map((label) => ({ label, value: <Skeleton width="2.2em" /> }))} minWidth={170} />
          <GovCard>
            <GovSectionHead title="Operational posture" />
            <div className="gov-posture">
              {POSTURE_LABELS.map((label) => (
                <div key={label} className="gov-posture__item">
                  <span className="gov-posture__label">{label}</span>
                  <Skeleton width="5em" />
                </div>
              ))}
            </div>
          </GovCard>
          <GovCard>
            <GovSectionHead title="Registered providers" />
            <GovTable minWidth={520}>
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Type</th>
                  <th>Models</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                <TableSkeleton rows={3} columns={4} />
              </tbody>
            </GovTable>
          </GovCard>
        </div>
      </GovScope>
    );
  }

  if (!snapshot) {
    return (
      <GovScope>
        <GovCard style={{ maxWidth: 760, margin: "36px auto" }}>
          <GovSectionHead title="Live control-plane snapshot unavailable" description="No dashboard metrics are shown until the authenticated control-center API returns a snapshot." />
        </GovCard>
      </GovScope>
    );
  }

  const { operations, posture, registeredProviders } = snapshot;
  const gatewayCircuit = snapshot.providers.reduce<string>((worst, provider) => ((CIRCUIT_RANK[provider.state] ?? 0) > (CIRCUIT_RANK[worst] ?? 0) ? provider.state : worst), "UNKNOWN");
  const gateway = GATEWAY[gatewayCircuit] ?? { label: gatewayCircuit.toLowerCase(), tone: "neutral" as const };
  const yes = (ok: boolean, good: string, bad: string): { label: string; tone: GovTone } => (ok ? { label: good, tone: "success" } : { label: bad, tone: "danger" });
  const postureItems: Array<[string, { label: string; tone: GovTone }]> = [
    ["Overall status", { label: posture.overallStatus.charAt(0) + posture.overallStatus.slice(1).toLowerCase(), tone: healthTone(posture.overallStatus) }],
    ["Secure bootstrap", yes(posture.secureBootstrap, "Ready", "Not ready")],
    ["Retrieval", yes(posture.retrievalReady, "Ready", "Not ready")],
    ["Audit integrity", yes(posture.auditIntegrityVerified, "Verified", "Not verified")],
    ["Inference gateway", gateway]
  ];

  return (
    <GovScope>
      <Header />
      {error && <GovNotice tone="warning">{error}</GovNotice>}
      <GovStatGrid
        minWidth={170}
        items={[
          { label: "Requests", value: operations.requestsTotal.toLocaleString() },
          { label: "Answered", value: operations.answeredTotal.toLocaleString(), tone: "success" },
          { label: "Denied", value: operations.deniedTotal.toLocaleString(), ...(operations.deniedTotal > 0 ? { tone: "warning" as const } : {}) },
          { label: "Refused", value: operations.refusedTotal.toLocaleString() },
          { label: "Audit events", value: operations.auditEventsTotal.toLocaleString() },
          { label: "Providers", value: registeredProviders.length.toLocaleString() }
        ]}
      />
      <GovCard>
        <GovSectionHead title="Operational posture" />
        <div className="gov-posture">
          {postureItems.map(([label, value]) => (
            <div key={label} className="gov-posture__item">
              <span className="gov-posture__label">{label}</span>
              <GovPill tone={value.tone} dot>
                {value.label}
              </GovPill>
            </div>
          ))}
        </div>
      </GovCard>
      <GovCard>
        <GovSectionHead title="Registered providers" description="The inference runtimes the platform routes to. Manage them under Inference Providers." />
        {registeredProviders.length === 0 ? (
          <GovEmpty>No inference providers are registered yet. Register one under Inference Providers.</GovEmpty>
        ) : (
          <GovTable minWidth={520}>
            <thead>
              <tr>
                <th>Provider</th>
                <th>Type</th>
                <th>Models</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {registeredProviders.map((provider) => (
                <tr key={provider.id}>
                  <td>
                    <strong>{provider.label}</strong>
                  </td>
                  <td>{provider.type}</td>
                  <td>{provider.modelCount}</td>
                  <td>
                    <GovPill tone={healthTone(provider.status === "CONFIGURED" || provider.status === "VERIFIED" ? "HEALTHY" : provider.status === "DEGRADED" ? "DEGRADED" : "DOWN")}>{provider.status}</GovPill>
                  </td>
                </tr>
              ))}
            </tbody>
          </GovTable>
        )}
      </GovCard>
    </GovScope>
  );
}

export default PlatformDashboardPage;
