import { Pencil, RefreshCw, Server, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import type { ApprovedModelRecord, LlmProviderListResponse, LlmProviderProfile } from "@federis/contracts";
import { licensePolicyFor } from "@federis/contracts";

import { fetchLlmProviders, fetchModelCatalog, getConfiguredApiBaseUrl } from "../../lib/api.js";
import { engineHealth, LICENSE_POLICY_LABEL } from "../../lib/llm-provider-labels.js";
import { GovButton, GovCard, GovEmpty, GovNotice, GovPill, GovSectionHead, type GovTone } from "../governance-ui.js";
import { Tooltip } from "../Tooltip.js";
import { EditProviderModal, RegisterProviderModal, RemoveProviderModal } from "./ProviderModals.js";
import { useProviderForm } from "./useProviderForm.js";

// The inference runtimes registered with the platform: the engines the
// platform runs itself (one provider per engine, listing its models and their
// measured health) and any endpoint an admin registered.

type Props = {
  currentActorId: string;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
  setError: (message: string | null) => void;
  onNavigate?: ((tabId: string) => void) | undefined;
};

const statusTone = (status: string): GovTone => (status === "DEGRADED" ? "warning" : status === "DISABLED" ? "danger" : "success");
const text = (value: unknown): string => (typeof value === "string" ? value : "");

export function LlmProvidersPanel({ currentActorId, showToast, setError, onNavigate }: Props) {
  const form = useProviderForm();
  const { setEditingProvider, setDeletingProviderId, setShowProviderModal } = form;
  const [providers, setProviders] = useState<LlmProviderProfile[] | null>(null);
  const [engineModelHealth, setEngineModelHealth] = useState<NonNullable<LlmProviderListResponse["modelHealth"]>>({});
  const [models, setModels] = useState<ApprovedModelRecord[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [list, catalog] = await Promise.all([fetchLlmProviders(), fetchModelCatalog().catch(() => null)]);
    setProviders(list.providers);
    setEngineModelHealth(list.modelHealth ?? {});
    if (catalog) setModels(catalog.catalog.models);
  }, []);

  useEffect(() => {
    load().catch((failure: unknown) => setLoadError(failure instanceof Error ? failure.message : "Failed to load the inference providers."));
  }, [load]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await load();
      setLoadError(null);
    } catch (failure) {
      showToast(failure instanceof Error ? failure.message : "Failed to refresh inference providers", "error");
    } finally {
      setRefreshing(false);
    }
  };

  const startEditing = (provider: LlmProviderProfile) => {
    setEditingProvider({ ...provider });
    form.setProviderLabel(provider.label);
    form.setProviderUrl(provider.baseUrl);
    form.setProviderModels(provider.modelIds.join(", "));
    form.setProviderCred(provider.credentialMode);
    form.setProviderApiKey(provider.apiKey ?? "");
    form.setProviderSecretName(provider.secretName ?? "");
    form.setProviderMinClearance(provider.defaultMinClearance ?? "SECRET");
    form.setProviderAutoRegister(provider.autoRegisterModels ?? true);
    form.setProviderSov(provider.sovereigntyMode);
    form.setProviderType(provider.providerType);
    form.setProviderLicense(provider.licensePolicy);
    form.setProviderStatus(provider.status);
    form.setProviderOriginalStatus(provider.status);
  };

  const unhealthy = (providers ?? []).filter((provider) => provider.status === "DEGRADED" || provider.status === "DISABLED");
  const gatewayUrl = `${getConfiguredApiBaseUrl() || (typeof window !== "undefined" ? window.location.origin : "")}/v1/chat/completions`;
  const modalContext = { showToast, currentActorId, setError, reload: load, engineModelHealth };

  return (
    <>
      <GovCard>
        <GovSectionHead
          title={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Inference providers
              <Tooltip text="Register and manage connected inference runtimes. Each provider is a separately deployable engine (vLLM, Triton, Ollama) or an external API the governance layer can route to." />
            </span>
          }
          description="Register and monitor connected inference runtimes: vLLM, Triton, Ollama and external APIs."
          actions={
            <>
              <GovButton icon={<RefreshCw size={13} aria-hidden="true" />} disabled={refreshing} title="Refresh registered inference providers" onClick={() => void refresh()}>
                {refreshing ? "Refreshing…" : "Refresh"}
              </GovButton>
              <GovButton
                tone="info"
                variant="primary"
                icon={<Server size={13} aria-hidden="true" />}
                title="Add a vLLM, Triton, NVIDIA NIM or OpenAI-compatible inference endpoint to the platform"
                onClick={() => setShowProviderModal(true)}
              >
                Register inference engine
              </GovButton>
            </>
          }
        />
        {loadError && <GovNotice tone="danger">{loadError}</GovNotice>}
        {unhealthy.length > 0 && (
          <GovNotice
            tone="danger"
            action={
              <GovButton tone="danger" onClick={() => onNavigate?.("opa-bundle-sync")}>
                Open policy debugger
              </GovButton>
            }
          >
            <strong>Gateway warning:</strong> {unhealthy.length} inference provider(s) reported degraded or disabled. Traffic that would route to {unhealthy.length === 1 ? "it" : "them"} follows the fallback policy.
          </GovNotice>
        )}
      </GovCard>

      <GovCard style={{ marginTop: 14 }}>
        <GovSectionHead
          title={
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Registered profiles
              <Tooltip text="Active inference providers connected to the platform and available for policy-based routing." />
            </span>
          }
          description="Currently configured providers and system adapters."
        />
        {providers === null && !loadError ? (
          <GovEmpty>Loading providers…</GovEmpty>
        ) : (providers ?? []).length === 0 ? (
          <GovEmpty>
            No inference engines registered. Register a local vLLM or Triton GPU instance to start routing governed inference.
            <div style={{ marginTop: 10 }}>
              <GovButton tone="info" variant="primary" onClick={() => setShowProviderModal(true)}>
                Register inference engine
              </GovButton>
            </div>
          </GovEmpty>
        ) : (
          <div className="gov-provider-grid">
            {(providers ?? []).map((provider) => (
              <article key={provider.id} className="gov-provider">
                <header className="gov-provider__head">
                  <h3 className="gov-provider__name">{provider.label}</h3>
                  <div className="gov-row-actions">
                    <GovPill tone={statusTone(provider.status)} dot>
                      {provider.status}
                    </GovPill>
                    <GovButton aria-label={`Edit ${provider.label}`} title="Edit provider" icon={<Pencil size={13} aria-hidden="true" />} onClick={() => startEditing(provider)} />
                    {!provider.runtimeEngine && (
                      <GovButton tone="danger" aria-label={`Remove ${provider.label}`} title="Remove provider" icon={<Trash2 size={13} aria-hidden="true" />} onClick={() => setDeletingProviderId(provider.id)} />
                    )}
                  </div>
                </header>
                {provider.runtimeEngine ? (
                  // Clients reach every model through the one gateway endpoint (the model is chosen by id,
                  // like Azure Foundry); each model's own server address is internal.
                  <div className="gov-provider__body">
                    <div className="gov-provider__label">Endpoint (one for every model)</div>
                    <div className="gov-provider__mono">{gatewayUrl}</div>
                    <div className="gov-meta" style={{ margin: 0 }}>
                      Select a model with <code>"model": "&lt;model id&gt;"</code> or <code>"auto"</code>
                    </div>
                    <div className="gov-provider__label" style={{ marginTop: 8 }}>
                      Models ({provider.modelIds.length})
                    </div>
                    {provider.modelIds.map((modelId) => {
                      const catalogModel = models.find((model) => model.id === modelId);
                      const health = engineModelHealth[modelId];
                      const state = engineHealth(health?.state);
                      const capabilities = [
                        ...(catalogModel?.inputModalities?.includes("image") ? ["vision"] : []),
                        ...(catalogModel?.tritonBackend === "pytorch_diffusion" ? ["image generation"] : ["text"])
                      ].join(" · ");
                      return (
                        <div key={modelId} className="gov-provider__model">
                          <div className="gov-provider__model-head">
                            <strong>{modelId}</strong>
                            <span title={health?.detail ?? (health ? `Checked ${health.checkedAt}` : undefined)}>
                              <GovPill tone={state.tone}>{state.label}</GovPill>
                            </span>
                          </div>
                          <div className="gov-meta" style={{ margin: 0 }}>
                            {capabilities} · License: {catalogModel?.license ?? "unknown"} ({LICENSE_POLICY_LABEL[licensePolicyFor(catalogModel?.license)]})
                          </div>
                          {catalogModel?.endpointUrl && (
                            <details className="gov-provider__details">
                              <summary>Internal serving address</summary>
                              <div className="gov-provider__mono">{catalogModel.endpointUrl}</div>
                            </details>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="gov-provider__body">
                    <div className="gov-provider__mono">{provider.baseUrl}</div>
                    <div className="gov-meta" style={{ margin: 0 }}>Models: {provider.modelIds.join(", ")}</div>
                  </div>
                )}
                <footer className="gov-provider__foot">
                  {provider.runtimeEngine
                    ? `License policy: ${LICENSE_POLICY_LABEL[provider.licensePolicy]} (strictest of its models)`
                    : `License: ${text(provider.licensePolicy)}`}
                </footer>
              </article>
            ))}
          </div>
        )}
      </GovCard>

      {form.showProviderModal && <RegisterProviderModal form={form} ctx={modalContext} />}
      {form.editingProvider && <EditProviderModal form={form} ctx={modalContext} />}
      {form.deletingProviderId && <RemoveProviderModal form={form} ctx={modalContext} />}
    </>
  );
}
