import { ScrollText } from "lucide-react";
import { useState } from "react";

import { AuditLedgerSection } from "../components/audit/AuditLedgerSection.js";
import { SovereigntyFailoverConsole } from "../components/audit/SovereigntyFailoverConsole.js";
import { GovPageHeader, GovScope, GovTabs } from "../components/governance-ui.js";
import { useToasts } from "../components/useToasts.js";

// The audit log: the cryptographic ledger of every platform decision, and the
// sovereignty and failover evidence beside it. The Sovereignty & Failover
// menu entry opens the second section on its own.

type Tab = "ledger" | "sovereignty";
const TABS = [
  { id: "ledger", label: "Cryptographic Audit Ledger" },
  { id: "sovereignty", label: "Sovereignty & Failover Controls" }
] as const;

export function AuditLogPage({ view, activeTenant, activeWorkspace }: { view: "audit-ledger" | "cio-console"; activeTenant: string; activeWorkspace: string }) {
  const { showToast, toastHost } = useToasts();
  const [tab, setTab] = useState<Tab>("ledger");
  const section: Tab = view === "audit-ledger" ? tab : "sovereignty";

  return (
    <GovScope className="gov-flat">
      <GovPageHeader icon={<ScrollText size={22} />} title="Audit Log" subtitle="Immutable cryptographic event trail" />
      {view === "audit-ledger" && <GovTabs tabs={TABS} active={tab} onChange={setTab} label="Audit log sections" />}
      {section === "ledger" ? (
        <AuditLedgerSection activeTenant={activeTenant} showToast={showToast} />
      ) : (
        <SovereigntyFailoverConsole activeTenant={activeTenant} activeWorkspace={activeWorkspace} showToast={showToast} />
      )}
      {toastHost}
    </GovScope>
  );
}

export default AuditLogPage;
