import { ENTERPRISE_FEATURES } from "../../lib/enterprise-features.js";
import { GovButton, GovCard, GovNotice, GovSectionHead } from "../governance-ui.js";

// How the platform stands against the Indian regulations that govern where data
// may live (RBI payment data, the DPDP Act, the IT Act). The status and its
// evidence are recorded in Compliance Controls, an Enterprise Edition page, so
// the Community Edition shows where that lives instead of the register.
export function RegulatoryPanel({ canOpen, onOpen }: { canOpen: (tabId: string) => boolean; onOpen: (tabId: string) => void }) {
  return (
    <GovCard as="section" aria-label="Indian regulatory compliance" style={{ margin: 0 }}>
      <GovSectionHead
        title="Indian regulatory compliance"
        description="RBI payment data localisation, the DPDP Act 2023 and the IT Act."
        actions={canOpen("compliance-controls") ? <GovButton onClick={() => onOpen("compliance-controls")}>Open Compliance Controls</GovButton> : undefined}
      />
      <GovNotice tone="info">
        Control status and evidence for these regulations are recorded in {ENTERPRISE_FEATURES["compliance-controls"]!.name}, part of
        the Federis AI Enterprise Edition. It is commercially licensed and not included in the Community Edition.
      </GovNotice>
    </GovCard>
  );
}
