import type { Classification, LlmProviderProfileCreateRequest, LlmProviderStatus } from "@federis/contracts";
import { createLlmProviderProfile, deleteLlmProviderProfile, getConfiguredApiBaseUrl, updateLlmProviderProfile } from "../../lib/api.js";
import { engineHealth, LICENSE_POLICY_LABEL } from "../../lib/llm-provider-labels.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { LabelWithHelp } from "../Tooltip.js";
import type { ProviderForm } from "./useProviderForm.js";

export type ProviderModalsContext = {
  showToast: (text: string, type?: "success" | "error" | "info") => void;
  currentActorId: string;
  setError: (message: string | null) => void;
  /** Re-reads the provider list after a change. */
  reload: () => Promise<void>;
  /** Each model's measured state on a runtime-engine provider. */
  engineModelHealth: Record<string, { state?: "READY" | "STARTING" | "SCALED_DOWN" | "DOWN" | undefined; detail?: string | undefined; checkedAt?: string | undefined } | undefined>;
};

export function RegisterProviderModal({ form, ctx }: { form: ProviderForm; ctx: ProviderModalsContext }) {
  const { providerLabel, setProviderLabel, providerType, setProviderType, providerUrl, setProviderUrl, providerModels, setProviderModels, providerCred, setProviderCred, providerApiKey, setProviderApiKey, providerSecretName, setProviderSecretName, providerMinClearance, setProviderMinClearance, providerAutoRegister, setProviderAutoRegister, providerLicense, setProviderLicense, providerSov, setProviderSov, setShowProviderModal, providerActionBusy, setProviderActionBusy } = form;
  const { showToast, currentActorId, setError, reload } = ctx;

  const handleCreateProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!providerLabel || !providerUrl) {
      showToast("Please fill in LLM Provider Label and Endpoint URL.", "error");
      return false;
    }

    setProviderActionBusy(true);

    try {
      setError(null);
      const result = await createLlmProviderProfile({
        actorId: currentActorId,
        reason: "Register new LLM Provider via admin configuration console",
        label: providerLabel,
        providerType,
        status: "CONFIGURED",
        baseUrl: providerUrl,
        modelIds: providerModels.split(",").map(id => id.trim()).filter(Boolean),
        credentialMode: providerCred,
        apiKey: providerApiKey || undefined,
        secretName: providerSecretName || undefined,
        defaultMinClearance: providerMinClearance,
        autoRegisterModels: providerAutoRegister,
        licensePolicy: providerLicense,
        sovereigntyMode: providerSov,
        notes: [`Registered via admin configurations console.`]
      });
      // As with the model catalog save — this provider record is persisted,
      // but the inference gateway only learns about it via this sync. If it
      // failed, none of this provider's models are actually routable yet.
      if (result.gatewaySync && !result.gatewaySync.synced && result.gatewaySync.reason !== "not_configured") {
        showToast(
          `LLM Provider Profile created, but the inference gateway could not be updated (${result.gatewaySync.detail ?? result.gatewaySync.reason}). Its models will not be usable until the sync succeeds.`,
          "error"
        );
      } else {
        showToast("LLM Provider Profile created & models registered into catalog!", "success");
      }
      setProviderLabel("");
      setProviderUrl("");
      setProviderModels("");
      setProviderApiKey("");
      setProviderSecretName("");
      setProviderMinClearance("SECRET");
      setProviderAutoRegister(true);
      await reload();
      return true;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to create LLM provider.");
      return false;
    } finally {
      setProviderActionBusy(false);
    }
  };

  return (
    <GovernanceModal wide title="Register LLM Inference Engine" onClose={() => setShowProviderModal(false)}>
          <p className="panel__subtitle">Connect separately deployable runtimes to the Federis governance control plane.</p>

          <form onSubmit={async (e) => {
            const success = await handleCreateProvider(e);
            if (success) setShowProviderModal(false);
          }}>
            <div className="form-section">
              <h3 className="form-section-title">Connection Settings</h3>
              <div className="form-section-fields">
                <div className="form-group">
                  <LabelWithHelp label="Provider Name / Label" tooltip="Human-readable display name for this inference provider shown in routing decisions and audit logs." />
                  <input
                    type="text"
                    className="form-input"
                    placeholder="e.g. Local vLLM H100 Cluster or Azure OpenAI"
                    value={providerLabel}
                    onChange={(e) => setProviderLabel(e.target.value)}
                    required
                  />
                </div>

                <div className="form-group">
                  <LabelWithHelp label="Endpoint URL" tooltip="The base URL of the inference API endpoint. Must be accessible from the Federis API server." />
                  <input
                    type="text"
                    className="form-input"
                    placeholder="http://vllm-service:8000/v1 or https://<azure-instance>.openai.azure.com/"
                    value={providerUrl}
                    onChange={(e) => setProviderUrl(e.target.value)}
                    required
                  />
                </div>

                <div className="form-group">
                  <LabelWithHelp label="Supported Model IDs (comma separated)" tooltip="Comma-separated list of model identifiers this provider serves (e.g. 'llama-3.1-70b-instruct, gpt-4o')." />
                  <input
                    type="text"
                    className="form-input"
                    placeholder="llama-3.3-70b-instruct, mistral-large-latest"
                    value={providerModels}
                    onChange={(e) => setProviderModels(e.target.value)}
                    required
                  />
                </div>
              </div>
            </div>

            <div className="form-section">
              <h3 className="form-section-title">Security & Auth</h3>
              <div className="form-section-fields">
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <LabelWithHelp label="Credential Target Mode" tooltip="How credentials are supplied to this provider: none = open access; mounted_secret = Kubernetes Secret; platform_api_key = API bearer key." />
                    <select
                      className="form-select"
                      value={providerCred}
                      onChange={(e) => setProviderCred(e.target.value as LlmProviderProfileCreateRequest["credentialMode"])}
                    >
                      <option value="none">No authentication (Local Intranet)</option>
                      <option value="mounted_secret">Kubernetes Mounted Secret</option>
                      <option value="platform_api_key">Platform Admin API Key</option>
                    </select>
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <LabelWithHelp label="Sovereignty Isolation" tooltip="Data residency classification: private_network = hosted inside your sovereign boundary; external_api = external provider like Azure/OpenAI; demo = sandbox testing only." />
                    <select
                      className="form-select"
                      value={providerSov}
                      onChange={(e) => setProviderSov(e.target.value as LlmProviderProfileCreateRequest["sovereigntyMode"])}
                    >
                      <option value="private_network">Private Isolated Intranet (Airgapped)</option>
                      <option value="external_api">Secured Egress Proxy Tunnel</option>
                      <option value="demo">Validation Sandbox</option>
                    </select>
                  </div>
                </div>

                {providerCred === "platform_api_key" && (
                  <div className="form-group" style={{ marginTop: "12px", marginBottom: 0 }}>
                    <LabelWithHelp label="API Key / Bearer Token" tooltip="Authentication token used by Federis to authorize inference requests against this provider." />
                    <input
                      type="password"
                      className="form-input"
                      placeholder="sk-... or api key token"
                      value={providerApiKey}
                      onChange={(e) => setProviderApiKey(e.target.value)}
                      autoComplete="new-password"
                    />
                  </div>
                )}

                {providerCred === "mounted_secret" && (
                  <div className="form-group" style={{ marginTop: "12px", marginBottom: 0 }}>
                    <LabelWithHelp label="Kubernetes Secret Name" tooltip="Name of the Kubernetes Secret in the inference-services namespace containing auth credentials." />
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. federis-llm-auth-secret"
                      value={providerSecretName}
                      onChange={(e) => setProviderSecretName(e.target.value)}
                    />
                  </div>
                )}
              </div>
            </div>

            <div className="form-section">
              <h3 className="form-section-title">Compliance & Governance</h3>
              <div className="form-section-fields">
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">Provider Runtime Type</label>
                    <select
                      className="form-select"
                      value={providerType}
                      onChange={(e) => setProviderType(e.target.value as LlmProviderProfileCreateRequest["providerType"])}
                    >
                      <option value="open_weight_gpu">Open-weight GPU Cluster (vLLM/Triton)</option>
                      <option value="openai_compatible_api">OpenAI-Compatible API Proxy</option>
                      <option value="mock">Controlled Validation Environment</option>
                    </select>
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <LabelWithHelp label="Default Security Clearance" tooltip="Default minimum security clearance required for users to query models registered under this provider." />
                    <select
                      className="form-select"
                      value={providerMinClearance}
                      onChange={(e) => setProviderMinClearance(e.target.value as Classification)}
                    >
                      <option value="PUBLIC">PUBLIC</option>
                      <option value="INTERNAL">INTERNAL</option>
                      <option value="CONFIDENTIAL">CONFIDENTIAL</option>
                      <option value="SECRET">SECRET</option>
                      <option value="TOP_SECRET">TOP_SECRET</option>
                    </select>
                  </div>
                </div>

                <div className="form-group" style={{ marginTop: "12px", marginBottom: 0 }}>
                  <LabelWithHelp label="OSS License Policy" tooltip="License restriction: ALLOWED = unrestricted use; EXTERNAL_ONLY = can only route to external providers; REVIEW_REQUIRED = requires manual sign-off before use." />
                  <select
                    className="form-select"
                    value={providerLicense}
                    onChange={(e) => setProviderLicense(e.target.value as LlmProviderProfileCreateRequest["licensePolicy"])}
                  >
                    <option value="ALLOWED">Allowed (Apache-2.0 / MIT / BSD)</option>
                    <option value="EXTERNAL_ONLY">External Only (AGPL / SSPL Integration)</option>
                    <option value="REVIEW_REQUIRED">Review Required (GPL / SSPL Embedded)</option>
                  </select>
                </div>

                <label className="gov-option" htmlFor="autoRegisterModelsCheckbox" style={{ marginTop: 14 }}>
                  <input type="checkbox" id="autoRegisterModelsCheckbox" checked={providerAutoRegister} onChange={(e) => setProviderAutoRegister(e.target.checked)} />
                  <span>Automatically register and approve these models in the Model Catalog &amp; Clearance Matrix</span>
                </label>
              </div>
            </div>

            <button type="submit" className="btn btn--primary gov-submit" disabled={providerActionBusy}>
              {providerActionBusy ? "Registering & Syncing Models..." : "Register Inference Engine"}
            </button>
          </form>
    </GovernanceModal>
  );
}

export function EditProviderModal({ form, ctx }: { form: ProviderForm; ctx: ProviderModalsContext }) {
  const { providerLabel, setProviderLabel, providerType, setProviderType, providerUrl, setProviderUrl, providerModels, setProviderModels, providerCred, setProviderCred, providerApiKey, setProviderApiKey, providerSecretName, setProviderSecretName, providerMinClearance, setProviderMinClearance, providerAutoRegister, setProviderAutoRegister, providerLicense, setProviderLicense, providerSov, setProviderSov, providerStatus, setProviderStatus, providerOriginalStatus, editingProvider, setEditingProvider, providerActionBusy, setProviderActionBusy } = form;
  const { showToast, currentActorId, setError, reload, engineModelHealth } = ctx;
  if (!editingProvider) return null;

  return (
    <GovernanceModal wide title="Edit Inference Provider" onClose={() => !providerActionBusy && setEditingProvider(null)}>
          <p className="panel__subtitle">Update the configuration of this inference runtime.</p>
          <form onSubmit={async (e) => {
            e.preventDefault();
            setProviderActionBusy(true);
            if (editingProvider.runtimeEngine) {
              // Engine providers: name, license policy and enable/disable
              // only — models, endpoint and status are managed.
              try {
                const disable = providerStatus === "DISABLED";
                const wasDisabled = providerOriginalStatus === "DISABLED";
                await updateLlmProviderProfile(editingProvider.id, {
                  actorId: currentActorId,
                  reason: "Runtime engine provider updated via admin console.",
                  action: disable && !wasDisabled ? "disable" : !disable && wasDisabled ? "reconfigure" : "edit",
                  label: providerLabel
                });
                showToast("Runtime engine provider updated.", "success");
                await reload();
                setEditingProvider(null);
              } catch (err) {
                setError(err instanceof Error ? err.message : "Failed to update provider.");
              } finally {
                setProviderActionBusy(false);
              }
              return;
            }
            try {
              // Only send a status-changing action when the admin actually
              // touched the Status dropdown — otherwise "edit" leaves
              // status exactly as it was (see applyLlmProviderMutation).
              const statusAction =
                providerStatus === providerOriginalStatus
                  ? "edit"
                  : providerStatus === "VERIFIED"
                    ? "verify"
                    : providerStatus === "DISABLED"
                      ? "disable"
                      : providerStatus === "DEGRADED"
                        ? "mark_degraded"
                        : "reconfigure";
              const result = await updateLlmProviderProfile(editingProvider.id, {
                actorId: currentActorId,
                reason: "Provider configuration updated via admin console.",
                action: statusAction,
                label: providerLabel,
                baseUrl: providerUrl,
                modelIds: providerModels.split(",").map(id => id.trim()).filter(Boolean),
                credentialMode: providerCred,
                apiKey: providerApiKey || undefined,
                secretName: providerSecretName || undefined,
                defaultMinClearance: providerMinClearance,
                autoRegisterModels: providerAutoRegister,
                sovereigntyMode: providerSov,
                providerType: providerType,
                licensePolicy: providerLicense
              });
              // A provider edit (baseUrl, modelIds, verify/degrade status)
              // changes model routing just like a catalog edit does — same
              // "saved but the gateway never learned about it" risk.
              if (result.gatewaySync && !result.gatewaySync.synced && result.gatewaySync.reason !== "not_configured") {
                showToast(
                  `Provider saved, but the inference gateway could not be updated (${result.gatewaySync.detail ?? result.gatewaySync.reason}). Its models will not be usable until the sync succeeds.`,
                  "error"
                );
              } else {
                showToast("LLM Provider updated & models synced.", "success");
              }
              await reload();
              setEditingProvider(null);
            } catch (err) {
              setError(err instanceof Error ? err.message : "Failed to update provider.");
            } finally {
              setProviderActionBusy(false);
            }
          }}>
            {editingProvider.runtimeEngine ? (
              <div className="form-section">
                <div className="form-section-fields">
                  <div className="form-group">
                    <LabelWithHelp label="Provider Name / Label" tooltip="Human-readable display name." />
                    <input type="text" className="form-input" value={providerLabel} onChange={(e) => setProviderLabel(e.target.value)} required />
                  </div>
                  <div className="form-group">
                    <LabelWithHelp label="Endpoint" tooltip="Clients reach every model on this engine through the Federis gateway, choosing the model by id. Each model's own server address is internal." />
                    <div className="form-input" style={{ fontFamily: "var(--font-family-mono)", background: "var(--bg-secondary, transparent)", wordBreak: "break-all" }}>
                      {`${getConfiguredApiBaseUrl() || window.location.origin}/v1/chat/completions`}
                    </div>
                  </div>
                  <div className="form-group">
                    <LabelWithHelp label="Models" tooltip="Managed automatically: a model joins when it's deployed on this engine and leaves when it's retired or purged." />
                    <div style={{ display: "grid", gap: "4px", fontSize: "0.85rem" }}>
                      {(editingProvider.modelIds as string[]).map((modelId) => (
                        <div key={modelId}>
                          <strong>{modelId}</strong>{" "}
                          <span style={{ color: "var(--text-muted)", fontSize: "0.78rem" }}>{engineHealth(engineModelHealth[modelId]?.state).label}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="form-group">
                    <LabelWithHelp label="Status" tooltip="Measured from each model's health check every minute: VERIFIED when every model that should run is ready, DEGRADED when one is down. It can't be set by hand — only disabled." />
                    <div style={{ fontSize: "0.9rem", marginBottom: "6px" }}>
                      <strong>{providerOriginalStatus}</strong> <span style={{ color: "var(--text-muted)", fontSize: "0.8rem" }}>(measured)</span>
                    </div>
                    <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "0.85rem" }}>
                      <input
                        type="checkbox"
                        checked={providerStatus === "DISABLED"}
                        onChange={(e) => setProviderStatus(e.target.checked ? "DISABLED" : providerOriginalStatus === "DISABLED" ? "CONFIGURED" : providerOriginalStatus)}
                      />
                      Disable this engine
                    </label>
                  </div>
                  <div className="form-group">
                    <LabelWithHelp label="License Policy" tooltip="Derived from each model's own license (its model card, else what was declared at deploy): Apache-2.0 / MIT / BSD are allowed, AGPL / SSPL external only, anything else needs review. The engine takes its strictest model's policy." />
                    <div style={{ fontSize: "0.9rem" }}>
                      <strong>{LICENSE_POLICY_LABEL[editingProvider.licensePolicy as keyof typeof LICENSE_POLICY_LABEL]}</strong>{" "}
                      <span style={{ color: "var(--text-muted)", fontSize: "0.8rem" }}>(from its models' licenses)</span>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
            <div className="form-section">
              <div className="form-section-fields">
                <div className="form-group">
                  <LabelWithHelp label="Provider Name / Label" tooltip="Human-readable display name." />
                  <input type="text" className="form-input" value={providerLabel} onChange={(e) => setProviderLabel(e.target.value)} required />
                </div>
                <div className="form-group">
                  <LabelWithHelp label="Endpoint URL" tooltip="Base URL of the inference API endpoint." />
                  <input type="text" className="form-input" value={providerUrl} onChange={(e) => setProviderUrl(e.target.value)} required />
                </div>
                <div className="form-group">
                  <LabelWithHelp label="Supported Model IDs (comma separated)" tooltip="Model identifiers this provider serves." />
                  <input type="text" className="form-input" value={providerModels} onChange={(e) => setProviderModels(e.target.value)} required />
                </div>
                <div className="form-group">
                  <LabelWithHelp
                    label="Status"
                    tooltip="VERIFIED/CONFIGURED providers are eligible for live model routing. DEGRADED and DISABLED are excluded — use this to take a provider out of rotation without deleting it."
                  />
                  <select
                    className="form-select"
                    value={providerStatus}
                    onChange={(e) => setProviderStatus(e.target.value as LlmProviderStatus)}
                  >
                    <option value="CONFIGURED">CONFIGURED (eligible, not yet verified)</option>
                    <option value="VERIFIED">VERIFIED (eligible, connectivity confirmed)</option>
                    <option value="DEGRADED">DEGRADED (excluded from routing)</option>
                    <option value="DISABLED">DISABLED (excluded from routing)</option>
                  </select>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">Credential Mode</label>
                    <select className="form-select" value={providerCred} onChange={(e) => setProviderCred(e.target.value as LlmProviderProfileCreateRequest["credentialMode"])}>
                      <option value="none">No authentication</option>
                      <option value="mounted_secret">Kubernetes Mounted Secret</option>
                      <option value="platform_api_key">Platform Admin API Key</option>
                    </select>
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">Sovereignty Mode</label>
                    <select className="form-select" value={providerSov} onChange={(e) => setProviderSov(e.target.value as LlmProviderProfileCreateRequest["sovereigntyMode"])}>
                      <option value="private_network">Private Isolated Intranet</option>
                      <option value="external_api">Secured Egress Proxy</option>
                      <option value="demo">Validation Sandbox</option>
                    </select>
                  </div>
                </div>

                {providerCred === "platform_api_key" && (
                  <div className="form-group" style={{ marginTop: "12px", marginBottom: 0 }}>
                    <LabelWithHelp label="API Key / Bearer Token" tooltip="Authentication token used by Federis to authorize requests against this provider." />
                    <input
                      type="password"
                      className="form-input"
                      placeholder="sk-... or api key token"
                      value={providerApiKey}
                      onChange={(e) => setProviderApiKey(e.target.value)}
                      autoComplete="new-password"
                    />
                  </div>
                )}

                {providerCred === "mounted_secret" && (
                  <div className="form-group" style={{ marginTop: "12px", marginBottom: 0 }}>
                    <LabelWithHelp label="Kubernetes Secret Name" tooltip="Name of the Kubernetes Secret in the inference-services namespace containing auth credentials." />
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. federis-llm-auth-secret"
                      value={providerSecretName}
                      onChange={(e) => setProviderSecretName(e.target.value)}
                    />
                  </div>
                )}

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px", marginTop: "12px" }}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">Runtime Type</label>
                    <select className="form-select" value={providerType} onChange={(e) => setProviderType(e.target.value as LlmProviderProfileCreateRequest["providerType"])}>
                      <option value="open_weight_gpu">Open-weight GPU Cluster</option>
                      <option value="openai_compatible_api">OpenAI-Compatible API</option>
                      <option value="mock">Validation Environment</option>
                    </select>
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">Default Clearance</label>
                    <select
                      className="form-select"
                      value={providerMinClearance}
                      onChange={(e) => setProviderMinClearance(e.target.value as Classification)}
                    >
                      <option value="PUBLIC">PUBLIC</option>
                      <option value="INTERNAL">INTERNAL</option>
                      <option value="CONFIDENTIAL">CONFIDENTIAL</option>
                      <option value="SECRET">SECRET</option>
                      <option value="TOP_SECRET">TOP_SECRET</option>
                    </select>
                  </div>
                </div>

                <div className="form-group" style={{ marginTop: "12px", marginBottom: 0 }}>
                  <label className="form-label">License Policy</label>
                  <select className="form-select" value={providerLicense} onChange={(e) => setProviderLicense(e.target.value as LlmProviderProfileCreateRequest["licensePolicy"])}>
                    <option value="ALLOWED">Allowed (Apache / MIT / BSD)</option>
                    <option value="EXTERNAL_ONLY">External Only (AGPL / SSPL)</option>
                    <option value="REVIEW_REQUIRED">Review Required</option>
                  </select>
                </div>

                <label className="gov-option" htmlFor="autoRegisterModelsCheckboxEdit" style={{ marginTop: 14 }}>
                  <input type="checkbox" id="autoRegisterModelsCheckboxEdit" checked={providerAutoRegister} onChange={(e) => setProviderAutoRegister(e.target.checked)} />
                  <span>Automatically register and approve these models in the Model Catalog &amp; Clearance Matrix</span>
                </label>
              </div>
            </div>
            )}
            <div className="gov-modal-actions">
              <button type="button" className="btn btn--secondary" onClick={() => setEditingProvider(null)} disabled={providerActionBusy}>
                Cancel
              </button>
              <button type="submit" className="btn btn--primary" disabled={providerActionBusy}>
                {providerActionBusy ? "Saving…" : "Save Changes"}
              </button>
            </div>
          </form>
    </GovernanceModal>
  );
}

export function RemoveProviderModal({ form, ctx }: { form: ProviderForm; ctx: ProviderModalsContext }) {
  const { deletingProviderId, setDeletingProviderId, providerActionBusy, setProviderActionBusy } = form;
  const { currentActorId, setError, reload } = ctx;
  if (!deletingProviderId) return null;

  return (
    <GovernanceModal title="Remove Inference Provider" onClose={() => !providerActionBusy && setDeletingProviderId(null)}>
          <p className="panel__subtitle">
            This will deregister the provider from the Federis routing layer. Any models exclusively served
            by this provider will become unavailable. This action is logged in the audit trail.
          </p>
          <div className="gov-modal-actions">
            <button type="button" className="btn btn--secondary" onClick={() => setDeletingProviderId(null)} disabled={providerActionBusy}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--danger"
              disabled={providerActionBusy}
              onClick={async () => {
                setProviderActionBusy(true);
                try {
                  await deleteLlmProviderProfile(
                    deletingProviderId,
                    currentActorId,
                    "Provider removed via admin console."
                  );
                  await reload();
                  setDeletingProviderId(null);
                } catch (err) {
                  setError(err instanceof Error ? err.message : "Failed to remove provider.");
                } finally {
                  setProviderActionBusy(false);
                }
              }}
            >
              {providerActionBusy ? "Removing…" : "Remove Provider"}
            </button>
          </div>
    </GovernanceModal>
  );
}

