import type { AdminOverview, GuardrailConfig, ModelRoleAssignment } from "@federis/contracts";
import { Plus } from "lucide-react";
import { useEffect, useState } from "react";

import { deleteGuardrail, fetchGuardModels, fetchModelRoleAssignment, mutateGuardrail, updateModelRoleAssignment } from "../../lib/api.js";
import { GovButton, GovCard, GovEmpty, GovPill, GovSectionHead, GovTable } from "../governance-ui.js";
import { TableSkeleton } from "../LoadingSkeleton.js";
import { Tooltip } from "../Tooltip.js";
import { GuardrailFilterModal } from "./GuardrailFilterModal.js";

// Input and output safety guardrails: the guard model that judges bias, and
// the filters applied before and after inference.

type CatalogModel = AdminOverview["modelCatalog"]["models"][number];

export function GuardrailsSection({
  guardrails,
  catalogModels,
  loading,
  currentActorId,
  showToast,
  onChanged
}: {
  guardrails: GuardrailConfig[];
  catalogModels: CatalogModel[];
  loading: boolean;
  currentActorId: string;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
  onChanged: () => Promise<void>;
}) {
  const [showModal, setShowModal] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  // The "guard" role: a guard model for BIAS rules. With none chosen, each
  // answer is judged by the model that wrote it. The Model Registry is off by
  // default (FEDERIS_MODEL_REGISTRY_ENABLED): a 503 leaves the role unassigned.
  const [assignment, setAssignment] = useState<ModelRoleAssignment | null>(null);
  const [pendingGuardModelId, setPendingGuardModelId] = useState("");
  const [guardModelIds, setGuardModelIds] = useState<string[] | null>(null);
  const [savingGuardModel, setSavingGuardModel] = useState(false);

  useEffect(() => {
    let live = true;
    fetchGuardModels()
      .then((ids) => live && setGuardModelIds(ids))
      .catch(() => live && setGuardModelIds([]));
    fetchModelRoleAssignment()
      .catch(() => null)
      .then((current) => {
        if (!live) return;
        setAssignment(current);
        setPendingGuardModelId(current?.guardModelId ?? "");
      });
    return () => {
      live = false;
    };
  }, []);

  const saved = assignment?.guardModelId;
  const guardModels = (guardModelIds ?? []).map((id) => catalogModels.find((model) => model.id === id)).filter((model): model is CatalogModel => Boolean(model));

  const handleSaveGuardModel = async () => {
    setSavingGuardModel(true);
    try {
      const next = await updateModelRoleAssignment({ guardModelId: pendingGuardModelId || null });
      setAssignment(next);
      showToast(
        next.guardModelId ? "Guard model saved — it now checks answers for bias." : "Guard model cleared — each answer is judged by the model that wrote it.",
        "success"
      );
    } catch (error) {
      showToast(error instanceof Error ? error.message : "Failed to save the guard model.", "error");
    } finally {
      setSavingGuardModel(false);
    }
  };

  const handleToggle = async (id: string, status: "ENABLED" | "DISABLED") => {
    setBusyId(id);
    try {
      await mutateGuardrail(id, {
        action: "toggle_status",
        status: status === "ENABLED" ? "DISABLED" : "ENABLED",
        actorId: currentActorId,
        reason: "Admin toggled guardrail status"
      });
      showToast("Guardrail status toggled successfully.", "success");
      await onChanged();
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to toggle status.", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: string) => {
    setBusyId(id);
    try {
      await deleteGuardrail(id);
      showToast("Guardrail deleted successfully.", "success");
      await onChanged();
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to delete guardrail.", "error");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <GovCard>
        <GovSectionHead
          title={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Input &amp; Output Safety Guardrails
              <Tooltip text="Real-time content filters applied to every query (input) and response (output). Guardrails run before and after model inference." />
            </span>
          }
          description="Configure pre-execution prompt analysis and post-execution output leakage detectors."
          actions={
            <GovButton tone="info" variant="primary" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setShowModal(true)}>
              Add Safety Filter
            </GovButton>
          }
        />
      </GovCard>

      <GovCard style={{ marginTop: 14 }}>
        <GovSectionHead
          title={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Guard Model
              <Tooltip text="The model that bias guardrail rules (ML classifier · Bias) ask whether an answer shows social bias. Mentioning, quoting or prohibiting discrimination isn't bias; endorsing or applying a stereotype is. With no guard model, the model that wrote each answer judges it." />
            </span>
          }
          description="Bias rules ask the model that wrote each answer to judge it. Choose a dedicated guard model (such as IBM Granite Guardian) to check every answer instead."
        />
        <div className="gov-form-grid" style={{ alignItems: "end", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), auto))" }}>
          <label className="gov-field" style={{ marginBottom: 0 }}>
            Guard model
            {guardModelIds === null ? (
              <select className="form-select" value="" disabled>
                <option value="">Checking deployed models…</option>
              </select>
            ) : guardModels.length === 0 && !saved ? (
              <select className="form-select" value="" disabled>
                <option value="">No guard models deployed</option>
              </select>
            ) : (
              <select className="form-select" value={pendingGuardModelId} onChange={(event) => setPendingGuardModelId(event.target.value)}>
                <option value="">— None (answering model judges) —</option>
                {saved && !guardModels.some((model) => model.id === saved) && <option value={saved}>{saved}</option>}
                {guardModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.displayName}
                  </option>
                ))}
              </select>
            )}
          </label>
          <GovButton tone="info" variant="primary" disabled={savingGuardModel || (pendingGuardModelId || "") === (saved ?? "")} onClick={() => void handleSaveGuardModel()}>
            {savingGuardModel ? "Saving…" : "Save Guard Model"}
          </GovButton>
        </div>
        <p className="gov-meta" style={{ marginTop: 10 }}>
          {saved ? `Current: ${saved} checks every answer for bias.` : "Current: none — each answer is judged by the model that wrote it."} Only guard models (recognised from their chat template) are
          listed. Toxicity rules use the toxicity classifier service; data-leak rules detect secret values directly.
        </p>
      </GovCard>

      <GovCard style={{ marginTop: 14 }}>
        <GovSectionHead
          title={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Active Safety Guardrail Filters
              <Tooltip text="Currently enforced guardrail rules. Each rule inspects content and can BLOCK, REFUSE, REVIEW, ALLOW, or MASK sensitive data based on the configured policy." />
            </span>
          }
        />
        {!loading && guardrails.length === 0 ? (
          <GovEmpty>No guardrail filters currently configured.</GovEmpty>
        ) : (
          <GovTable minWidth={760}>
            <thead>
              <tr>
                <th>Guardrail Filter Name</th>
                <th>Execution Stage</th>
                <th>Filter Type Identifier</th>
                <th>Status</th>
                <th style={{ textAlign: "right" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <TableSkeleton rows={3} columns={5} label="Loading guardrail filters" />
              ) : (
                guardrails.map((guardrail) => (
                  <tr key={guardrail.id}>
                    <td>
                      <strong>{guardrail.name}</strong>
                      <div className="gov-meta" style={{ margin: 0 }}>
                        ID: {guardrail.id} · Created: {new Date(guardrail.createdAt).toLocaleDateString()}
                      </div>
                    </td>
                    <td>
                      <GovPill tone={guardrail.stage === "PRE" ? "success" : "warning"}>{guardrail.stage === "PRE" ? "PRE (Input)" : "POST (Output)"}</GovPill>
                    </td>
                    <td>
                      <code className="gov-mono">{guardrail.type}</code>
                    </td>
                    <td>
                      <GovPill tone={guardrail.status === "ENABLED" ? "success" : "neutral"}>{guardrail.status}</GovPill>
                    </td>
                    <td>
                      <div className="gov-row-actions">
                        <GovButton
                          tone={guardrail.status === "ENABLED" ? "neutral" : "info"}
                          variant={guardrail.status === "ENABLED" ? undefined : "primary"}
                          disabled={busyId === guardrail.id}
                          onClick={() => void handleToggle(guardrail.id, guardrail.status)}
                        >
                          {guardrail.status === "ENABLED" ? "Disable" : "Enable"}
                        </GovButton>
                        <GovButton tone="danger" disabled={busyId === guardrail.id} onClick={() => void handleDelete(guardrail.id)}>
                          Delete
                        </GovButton>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </GovTable>
        )}
      </GovCard>

      {showModal && <GuardrailFilterModal currentActorId={currentActorId} showToast={showToast} onClose={() => setShowModal(false)} onCreated={onChanged} />}
    </>
  );
}
