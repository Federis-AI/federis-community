import { Server } from "lucide-react";
import { useState } from "react";

import { GpuSchedulingPanel } from "../components/GpuSchedulingPanel.js";
import { GovNotice, GovPageHeader, GovScope, GovTabs } from "../components/governance-ui.js";
import { LlmProvidersPanel } from "../components/llm-providers/LlmProvidersPanel.js";
import { useToasts } from "../components/useToasts.js";

// Inference providers: the runtimes models are served from, and how GPUs are
// shared between them.

type Tab = "providers" | "gpu-scheduling";
const TABS = [
  { id: "providers", label: "Providers" },
  { id: "gpu-scheduling", label: "GPU Scheduling" }
] as const;

export function LlmProvidersPage({ actorId, onNavigate }: { actorId?: string | undefined; onNavigate?: ((tabId: string) => void) | undefined }) {
  // Falls back only when the session has no identity at all (normally a real login's user id).
  const currentActorId = actorId ?? "platform_admin";
  const { showToast, toastHost } = useToasts();
  const [tab, setTab] = useState<Tab>("providers");
  const [error, setError] = useState<string | null>(null);

  return (
    <GovScope>
      <GovPageHeader icon={<Server size={22} />} title="Inference Providers" subtitle="The runtimes models are served from, and how GPUs are shared between them" />
      <GovTabs tabs={TABS} active={tab} onChange={setTab} label="Inference provider sections" />
      {error && <GovNotice tone="danger">{error}</GovNotice>}
      {tab === "providers" ? (
        <LlmProvidersPanel currentActorId={currentActorId} showToast={showToast} setError={setError} onNavigate={onNavigate} />
      ) : (
        <GpuSchedulingPanel />
      )}
      {toastHost}
    </GovScope>
  );
}

export default LlmProvidersPage;
