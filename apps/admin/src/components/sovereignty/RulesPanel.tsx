import { ENTERPRISE_FEATURES } from "../../lib/enterprise-features.js";
import { GovButton, GovCard, GovNotice, GovSectionHead } from "../governance-ui.js";

// The rules behind the region boundary. Which regions requests may target is
// enforced here from the published Data Sovereignty policy; authoring,
// approving and publishing those policies is Policy Lifecycle, an Enterprise
// Edition page, so the Community Edition shows where that lives.
export function RulesPanel({ permitted, canOpen, onOpen }: { permitted: string[] | null; canOpen: (tabId: string) => boolean; onOpen: (tabId: string) => void }) {
  return (
    <GovCard as="section" aria-label="Geofence rules" style={{ margin: 0 }}>
      <GovSectionHead
        title="Geofence rules"
        description="The region boundary is a published Data Sovereignty policy."
        actions={canOpen("policy-lifecycle") ? <GovButton onClick={() => onOpen("policy-lifecycle")}>Open Policy Lifecycle</GovButton> : undefined}
      />
      {permitted ? (
        <GovNotice tone="success">Enforced now: requests may target {permitted.length ? permitted.join(", ") : "no region"} only.</GovNotice>
      ) : (
        <GovNotice tone="warning">No Data Sovereignty policy is published, so no region list is enforced.</GovNotice>
      )}
      <GovNotice tone="info">
        Geofence rules are created, approved and published in {ENTERPRISE_FEATURES["policy-lifecycle"]!.name}, part of the Federis AI
        Enterprise Edition. It is commercially licensed and not included in the Community Edition.
      </GovNotice>
    </GovCard>
  );
}
