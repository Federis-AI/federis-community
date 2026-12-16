import { policySwitches, controlsLabel, controlsTone } from "../../lib/sovereignty.js";
import type { SovereigntyOverview } from "../../lib/api.js";
import { DefinitionList } from "../DefinitionList.js";
import { GovButton, GovCard, GovNotice, GovPill, GovSectionHead } from "../governance-ui.js";

// What is enforced right now: the sovereign policy configuration, the regions
// the published Data Sovereignty policy permits, and the RBI residency mode.

export function EnforcementPanel({ enforcement, canOpen, onOpen }: { enforcement: SovereigntyOverview["enforcement"]; canOpen: (tabId: string) => boolean; onOpen: (tabId: string) => void }) {
  const allowed = enforcement.publishedAllowedRegions;
  return (
    <GovCard as="section" aria-label="What is enforced" style={{ margin: 0 }}>
      <GovSectionHead
        title="What is enforced"
        description="Read from the policy engine's own configuration."
        actions={canOpen("policies") ? <GovButton onClick={() => onOpen("policies")}>Change in Policies</GovButton> : undefined}
      />
      {enforcement.sovereignControls === "DISABLED" && <GovNotice tone="danger">Global sovereign policy controls are disabled: role, region, clearance and model-access rules are bypassed.</GovNotice>}
      <DefinitionList
        label="Enforcement"
        rows={[
          { label: "Sovereign controls", value: <GovPill tone={controlsTone(enforcement.sovereignControls)} dot>{controlsLabel[enforcement.sovereignControls]}</GovPill> },
          { label: "Default region", value: enforcement.defaultRegion ?? "Not configured", mono: true, muted: !enforcement.defaultRegion },
          { label: "Clearance ceiling", value: enforcement.clearanceCeiling ?? "Not configured", mono: true, muted: !enforcement.clearanceCeiling },
          { label: "Permitted regions", value: allowed ? (allowed.length ? allowed.join(", ") : "None") : "No Data Sovereignty policy is published, so no region list is enforced", mono: Boolean(allowed), muted: !allowed },
          { label: "RBI data residency", value: enforcement.rbiResidency === "enforce" ? "Enforced: requests outside India are denied" : "Advisory: shown as a constraint, not denied" },
          { label: "Policy engine", value: enforcement.policyEngineMode, mono: true },
          ...policySwitches(enforcement).map((row) => ({ label: row.label, value: row.on === null ? "Not configured" : <GovPill tone={row.on ? "success" : "warning"}>{row.on ? "On" : "Off"}</GovPill>, muted: row.on === null }))
        ]}
      />
    </GovCard>
  );
}
