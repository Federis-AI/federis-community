import { Library } from "lucide-react";
import { useState } from "react";

import { ConfigPages } from "../components/ConfigPages.js";
import { ModelLedgerPanel } from "../components/ModelLedgerPanel.js";
import { ClearanceMatrix } from "../components/model-catalog/ClearanceMatrix.js";
import { GovPageHeader, GovScope, GovTabs } from "../components/governance-ui.js";

// The governed model inventory (one card per model, with its lifecycle actions), the models the platform
// may route queries to and the clearance each needs (the matrix), and, beside them, where a model is
// deployed to a vLLM or Triton cluster or pulled from Hugging Face or Ollama.

type Tab = "inventory" | "matrix" | "deploy";

export function ModelCatalogPage({ activeTenant, activeWorkspace, actorId, onNavigate }: { activeTenant: string; activeWorkspace: string; actorId: string | undefined; onNavigate: (tabId: string) => void }) {
  const [tab, setTab] = useState<Tab>("inventory");
  return (
    <GovScope className="gov-flat">
      <GovPageHeader icon={<Library size={22} />} title="Model Catalog & Deploy" subtitle="The governed models, the clearance each needs and where each stands in model risk review, with DevOps model deployment and pull beside them." />
      <div style={{ margin: "0 0 14px" }}>
        <GovTabs tabs={[{ id: "inventory", label: "Model inventory" }, { id: "matrix", label: "Model clearance matrix" }, { id: "deploy", label: "DevOps deployment and model pull (HF / Ollama)" }]} active={tab} onChange={setTab} label="Model catalog sections" />
      </div>
      {tab === "inventory" && <ModelLedgerPanel />}
      {tab === "matrix" && <ClearanceMatrix />}
      {tab === "deploy" && <ConfigPages view="model-deploy" activeTenant={activeTenant} activeWorkspace={activeWorkspace} actorId={actorId} onNavigate={onNavigate} />}
    </GovScope>
  );
}

export default ModelCatalogPage;
