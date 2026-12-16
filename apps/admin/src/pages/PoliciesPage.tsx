import { ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { AdmissionRulesSection } from "../components/policies/AdmissionRulesSection.js";
import { GuardrailsSection } from "../components/policies/GuardrailsSection.js";
import { GovNotice, GovPageHeader, GovScope, GovTabs } from "../components/governance-ui.js";
import { useToasts } from "../components/useToasts.js";
import { fetchAdminOverview } from "../lib/api.js";
import type { AdminOverview } from "@federis/contracts";

// Access and safety policies: the sovereign admission rules the policy engine
// enforces, and the safety guardrail filters on every query and response. The
// Guardrails menu entry opens the second section on its own.

type Tab = "policies" | "guardrails";
const TABS = [
  { id: "policies", label: "Sovereign Admission Rules" },
  { id: "guardrails", label: "Safety Guardrails" }
] as const;

export function PoliciesPage({
  view,
  activeTenant,
  actorId,
  onNavigate
}: {
  view: Tab;
  activeTenant: string;
  actorId?: string | undefined;
  onNavigate?: ((tabId: string) => void) | undefined;
}) {
  // Falls back only when the session has no identity at all (normally a real login's user id).
  const currentActorId = actorId ?? "platform_admin";
  const { showToast, toastHost } = useToasts();
  const [tab, setTab] = useState<Tab>(view);
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      setOverview(await fetchAdminOverview());
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load policies and guardrails.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const section = view === "policies" ? tab : "guardrails";

  return (
    <GovScope className="gov-flat">
      <GovPageHeader
        icon={<ShieldCheck size={22} />}
        title={view === "policies" ? "Policies" : "Guardrails"}
        subtitle={view === "policies" ? "Access & safety policies" : "Safety rules, DLP & content filters"}
      />
      {view === "policies" && <GovTabs tabs={TABS} active={tab} onChange={setTab} label="Policy sections" />}
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      {section === "policies" ? (
        <AdmissionRulesSection
          policy={overview?.operations.policies?.[0]}
          activeTenant={activeTenant}
          currentActorId={currentActorId}
          showToast={showToast}
          onSaved={load}
          onNavigate={onNavigate}
        />
      ) : (
        <GuardrailsSection
          guardrails={overview?.operations.guardrails ?? []}
          catalogModels={overview?.modelCatalog.models ?? []}
          loading={loading && !overview}
          currentActorId={currentActorId}
          showToast={showToast}
          onChanged={load}
        />
      )}
      {toastHost}
    </GovScope>
  );
}

export default PoliciesPage;
