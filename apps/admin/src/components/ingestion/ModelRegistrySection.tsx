import { useEffect, useState } from "react";

import type { ModelRoleAssignment } from "@federis/contracts";
import { writesText } from "@federis/contracts";

import { fetchModelRoleAssignment, updateModelRoleAssignment } from "../../lib/api.js";
import { RUNTIME_TARGET_LABELS } from "../../lib/runtime-targets.js";
import { GovButton, GovCard, GovEmpty, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { Tooltip } from "../Tooltip.js";
import type { IngestionContext } from "./context.js";

// The models deployed in the governed catalog, and which of them does each
// retrieval role: embeddings, search and re-ranking, and (with the Agent
// Studio module on) the model its agents and Copilot use.

type RoleModel = { id: string; displayName: string };

function RoleSelect({
  label,
  models,
  value,
  onChange,
  noneDeployed
}: {
  label: string;
  models: RoleModel[];
  value: string;
  onChange: (value: string) => void;
  noneDeployed: string;
}) {
  return (
    <div className="form-group">
      <label className="form-label">{label}</label>
      {models.length === 0 ? (
        <select className="form-select" value="" disabled>
          <option value="">{noneDeployed}</option>
        </select>
      ) : (
        <select className="form-select" value={value} onChange={(event) => onChange(event.target.value)}>
          <option value="">— Not assigned —</option>
          {models.map((model) => (
            <option key={model.id} value={model.id}>
              {model.displayName}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

export function ModelRegistrySection({ ctx, revision, onSaved }: { ctx: IngestionContext; revision?: number; onSaved?: () => void }) {
  const { showToast, catalogModels } = ctx;
  const [modelRoleAssignment, setModelRoleAssignment] = useState<ModelRoleAssignment | null>(null);
  const [isSavingRoleAssignment, setIsSavingRoleAssignment] = useState(false);
  const [pendingEmbeddingModelId, setPendingEmbeddingModelId] = useState("");
  const [pendingSearchModelId, setPendingSearchModelId] = useState("");

  // The model registry is off by default (FEDERIS_MODEL_REGISTRY_ENABLED): a 503 leaves the roles unassigned and the rest of the page unaffected.
  useEffect(() => {
    let live = true;
    fetchModelRoleAssignment()
      .catch(() => null)
      .then((assignment) => {
        if (!live) return;
        setModelRoleAssignment(assignment);
        setPendingEmbeddingModelId(assignment?.embeddingModelId ?? "");
        setPendingSearchModelId(assignment?.searchModelId ?? "");
      });
    return () => {
      live = false;
    };
  }, [revision]);

  const handleSaveModelRoleAssignment = async () => {
    setIsSavingRoleAssignment(true);
    try {
      const assignment = await updateModelRoleAssignment({
        // Intent is classified by each conversation's own model; clear any assignment saved before that.
        intentClassificationModelId: null,
        embeddingModelId: pendingEmbeddingModelId || null,
        searchModelId: pendingSearchModelId || null
      });
      setModelRoleAssignment(assignment);
      showToast("Model role assignment saved.", "success");
      onSaved?.();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Failed to save model role assignment.", "error");
    } finally {
      setIsSavingRoleAssignment(false);
    }
  };

  const deployedModels = (catalogModels ?? []).filter((model) => model.status === "APPROVED" && model.mrmf?.lifecycleState === "ACTIVE");
  // Search and re-ranking need a chat (text-generation) model; embeddings need a pooling model. They are
  // mutually exclusive vLLM engine modes (ApprovedModelTaskSchema), so a model deployed for one cannot serve the other.
  const chatModels = deployedModels.filter((model) => writesText(model));
  const embeddingModels = deployedModels.filter((model) => model.task === "embed");

  return (
    <GovCard style={{ marginTop: 14 }}>
      <GovSectionHead
        title={
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            Model registry
            <Tooltip text="The models actually deployed in the governed model catalog (status Approved and lifecycle Active, the same gate that decides whether a model can serve live inference), and one deployed model per retrieval role: embeddings generation and search or re-ranking." />
          </span>
        }
        description="Read-only: sourced from the deployed model catalog. Manage the models themselves from Model Catalog and Model Factory."
      />

      {deployedModels.length === 0 ? (
        <GovEmpty>No models are deployed (Approved and Active) in the model catalog.</GovEmpty>
      ) : (
        <GovTable minWidth={560}>
          <thead>
            <tr>
              <th>Model ID</th>
              <th>Display name</th>
              <th>Deployed on</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {deployedModels.map((model) => (
              <tr key={model.id}>
                <td className="gov-mono">{model.id}</td>
                <td>{model.displayName}</td>
                <td>{RUNTIME_TARGET_LABELS[model.runtimeTarget] ?? model.runtimeTarget}</td>
                <td>
                  <GovPill tone="success">Deployed</GovPill>
                </td>
              </tr>
            ))}
          </tbody>
        </GovTable>
      )}

      <div className="gov-subsection">
        <h3 className="gov-subsection__title">Model role assignment</h3>
        <p className="gov-meta">Embeddings and search or re-ranking are only active once a deployed model is assigned here. Intent is classified by the model each conversation uses.</p>
        <div className="gov-form-grid">
          <RoleSelect label="Embeddings generation" models={embeddingModels} value={pendingEmbeddingModelId} onChange={setPendingEmbeddingModelId} noneDeployed="No embedding models deployed" />
          <RoleSelect label="Search / re-ranking" models={chatModels} value={pendingSearchModelId} onChange={setPendingSearchModelId} noneDeployed="No models deployed" />
        </div>
        <div className="gov-subsection__actions">
          <GovButton tone="info" variant="primary" disabled={isSavingRoleAssignment} onClick={() => void handleSaveModelRoleAssignment()}>
            {isSavingRoleAssignment ? "Saving…" : "Save assignment"}
          </GovButton>
          {modelRoleAssignment?.updatedAt ? <span className="gov-meta" style={{ margin: 0 }}>Last updated {new Date(modelRoleAssignment.updatedAt).toLocaleString()}</span> : null}
        </div>
      </div>
    </GovCard>
  );
}
