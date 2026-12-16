/* eslint-disable */
import { createPortal } from "react-dom";
import { useState, useEffect, useMemo, useRef, Fragment, type CSSProperties } from "react";
import type { AdminOverview, ModelCatalogMutation, ApprovedModelStatus, Classification, ControlCenterSnapshot, GuardrailConfig, SovereignPolicyConfig, AgentWorkflow, DataConnector, DataConnectorCreateRequest, DataConnectorApprovalRequest, RegisteredModel } from "@federis/contracts";
import { normalizeCatalogModelId } from "@federis/contracts";
import { fetchAdminOverview, fetchLiveGovernedUsers, fetchControlCenter, upsertModelCatalogEntry, createPlatformApiKey, updatePlatformApiKey, fetchWorkflows, saveWorkflow, promoteWorkflow, executeWorkflow, fetchWorkflowTraces, fetchDataConnectors, fetchModelBuildRequests, fetchModelCatalog, deployModelBuildRequest, pullAndDeployModel, discoverCapabilities, type ModelBuildOperation, fetchGpuNodes, type GpuNodeInfo } from "../lib/api.js";
import { HF_MODEL_PRESETS } from "../lib/hf-model-presets.js";
import { LabelWithHelp, SectionHelp, Tooltip } from "./Tooltip.js";

import { CapabilityDiscoverySummary } from "./CapabilityDiscoverySummary.js";
import type { DiscoverCapabilitiesResult } from "../lib/api.js";


import { TableSkeleton } from "./LoadingSkeleton.js";
import { useRealtime } from "@federis/realtime-client";
import { consoleRealtime } from "../lib/realtime.js";
import { GovernanceModal } from "./GovernanceModal.js";
import { ChevronDown, ChevronRight } from "lucide-react";
import { GovButton, GovPill, GovTable } from "./governance-ui.js";

/** The model catalog re-reads this often only while the realtime socket is down. */
const CATALOG_FALLBACK_POLL_MS = 60_000;

const clampCanvasPercent = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));


// The "Quantization" dropdown's option values are human-readable labels
// ("AWQ (4-bit)", "GPTQ (4-bit)") for display, but the backend passes the
// value straight through to vLLM's `--quantization` CLI flag, which only
// accepts its own lowercase method names (awq, gptq, fp8, ...) — passing
// the label caused every quantization choice, including "None", to fail
// server-side with `error: argument --quantization/-q: invalid choice`.
// This maps each label to the real vLLM value, with "None" mapping to
// undefined so the flag is omitted entirely (full FP16/BF16, vLLM's
// default when --quantization isn't passed).
const DEVOPS_QUANTIZATION_VLLM_VALUE: Record<string, string | undefined> = {
  "None (FP16/BF16)": undefined,
  "AWQ (4-bit)": "awq",
  "GPTQ (4-bit)": "gptq",
  FP8: "fp8"
};

type ConfigPagesProps = {
  view: "model-deploy" | "sovereignty-hub" | "api-keys" | "audit-ledger" | "promptops" | "agent-studio" | "cio-console" | "release-management";
  activeTenant?: string;
  activeWorkspace?: string;
  // The signed-in admin's real id (authSession.userId in App.tsx, decoded
  // from the Keycloak JWT — or the local-sandbox fallback identity when
  // Keycloak isn't configured). Used to attribute actions this component
  // performs (approvals, mutations, registrations) to who actually did
  // them, instead of a fixed placeholder string.
  actorId?: string | undefined;
  // Called after a workspace/data-domain membership assignment or removal
  // succeeds, so the header's "Tenant: … / Workspace: …" chip (which only
  // ever reflected whatever was true at the last login/role change) picks
  // up a change made to the signed-in admin's own membership without
  // needing a full page reload.
  onNavigate?: (tabId: string) => void;
};


// Pull & Deploy: engines that pull and serve the model here, and hosted
// endpoints registered as they are (model-builds.ts ENDPOINT_RUNTIMES + Bedrock).
type HostedRuntimeTarget = "external_openai" | "external_anthropic" | "nvidia_nim" | "ray_serve" | "bedrock";
type DevopsRuntimeTarget = "vllm" | "triton" | "ollama" | HostedRuntimeTarget;
const HOSTED_RUNTIMES: Array<{ value: HostedRuntimeTarget; label: string; model: string; endpoint?: string; apiKey: boolean }> = [
  { value: "external_openai", label: "OpenAI-compatible API (Azure OpenAI / AI Foundry / OpenAI)", model: "e.g. gpt-5-mini", endpoint: "https://<resource>.openai.azure.com/openai/deployments/<deployment>/chat/completions?api-version=2025-01-01-preview", apiKey: true },
  { value: "external_anthropic", label: "Anthropic Messages API (Claude)", model: "e.g. claude-sonnet-4-5", endpoint: "https://<resource>.services.ai.azure.com/anthropic/v1/messages", apiKey: true },
  { value: "nvidia_nim", label: "NVIDIA NIM (running endpoint)", model: "e.g. meta/llama-3.1-8b-instruct", endpoint: "http://<nim-service>.inference-services.svc.cluster.local:8000/v1", apiKey: true },
  { value: "ray_serve", label: "Ray Serve (running endpoint)", model: "e.g. llama-3-8b", endpoint: "http://<ray-serve>.svc.cluster.local:8000/<route>", apiKey: false },
  { value: "bedrock", label: "Amazon Bedrock", model: "e.g. anthropic.claude-3-5-sonnet-20240620-v1:0", apiKey: false }
];
const hostedRuntime = (value: string) => HOSTED_RUNTIMES.find((runtime) => runtime.value === value);

export const ConfigPages = ({ view, activeTenant = "BharatGov", activeWorkspace = "Production Sovereign", actorId, onNavigate }: ConfigPagesProps) => {
  // Falls back only when the app genuinely has no identity for this session
  // (e.g. prop omitted) — normally authSession.userId is always populated,
  // either from a real Keycloak login or the local-sandbox fallback.
  const currentActorId = actorId ?? "platform_admin";
  const [adminOverview, setAdminOverview] = useState<AdminOverview | null>(null);
  const [controlCenter, setControlCenter] = useState<ControlCenterSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Forms states
  const [pvcStorage, setPvcStorage] = useState("");
  const [modelLoadingProgress, setModelLoadingProgress] = useState(0);
  const [modelLoadingStep, setModelLoadingStep] = useState("");
  const [modelId, setModelId] = useState("");
  const [modelName, setModelName] = useState("");
  const [modelStatus, setModelStatus] = useState<ApprovedModelStatus>("CANDIDATE");
  const [modelTarget, setModelTarget] = useState<ModelCatalogMutation["runtimeTarget"]>("vllm");
  // A third, separate instance of the same real bug the DevOps deploy
  // forms had (see devopsModelTask's comment): this direct catalog-
  // registration form never had a task field at all for vllm/
  // external_openai — task went through as undefined, which every
  // downstream consumer (fairness/hallucination gating,
  // resolveChatModalitySupport, etc.) treats identically to "generate".
  // An embedding model registered here had no way to ever be correctly
  // tagged. Required, unselected by default, same as the other two forms.
  const [modelTask, setModelTask] = useState<"generate" | "embed" | "detect" | "transcribe" | "">("");
  const [modelProviderId, setModelProviderId] = useState("");
  // Dynamic routing: when set, the inference gateway calls this URL directly
  // for this model (pushed live via syncModelCatalogToInferenceGateway) — no
  // ConfigMap edit or gateway redeploy needed to make a new model routable.
  // Leave blank for models served through the shared default upstream.
  const [modelEndpointUrl, setModelEndpointUrl] = useState("");
  // Credential for modelEndpointUrl (e.g. an Azure AI Foundry `api-key`) —
  // only meaningful when the endpoint actually requires one. Left blank on
  // an edit of an existing model to keep whatever key is already stored
  // (see handleUpsertModel), so this field never round-trips the real
  // secret back into the browser.
  const [modelApiKey, setModelApiKey] = useState("");
  // This model's own actual upstream quota (e.g. an Azure AI Foundry
  // deployment's real RPM/TPM cap) — paces post-deploy automated
  // fairness/hallucination validation to this model specifically instead
  // of one shared global guess every model used to get regardless of its
  // real limit. Blank means "use the platform-wide default".
  const [modelRateLimitRpm, setModelRateLimitRpm] = useState("");
  const [modelRateLimitTpm, setModelRateLimitTpm] = useState("");
  const [modelTensorSize, setModelTensorSize] = useState(1);
  const [modelMinClearance, setModelMinClearance] = useState<Classification>("CONFIDENTIAL");
  // RESTRICTED (default): today's only behavior — an admin manually grants
  // this model to specific users. PUBLIC: granted to every user in the
  // tenant the moment this model is APPROVED, and to every user who joins
  // afterward (see grantModelToAllTenantUsers in admin-registry.ts).
  const [modelAccessScope, setModelAccessScope] = useState<"RESTRICTED" | "PUBLIC">("RESTRICTED");
  // Editing an existing model (vs. registering a new one) — set when the
  // modal is opened from a catalog row's "Edit" action.
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  // MRMF (Model Risk Management Framework) fields. Required for every NEW
  // model — the backend rejects a creation request with no mrmf ("No Record,
  // No Deployment"). A model with no governance record here can never be
  // marked ACTIVE and will be refused at serving time regardless of `status`.
  const [modelLifecycleState, setModelLifecycleState] = useState<NonNullable<ModelCatalogMutation["mrmf"]>["lifecycleState"]>("UNDER_DEVELOPMENT");
  const [modelRiskTier, setModelRiskTier] = useState<NonNullable<ModelCatalogMutation["mrmf"]>["riskTier"]>("MEDIUM");
  const [modelMateriality, setModelMateriality] = useState<NonNullable<ModelCatalogMutation["mrmf"]>["materiality"]>("MEDIUM");
  const [modelComplexity, setModelComplexity] = useState<NonNullable<ModelCatalogMutation["mrmf"]>["complexity"]>("MEDIUM");
  const [modelAutonomy, setModelAutonomy] = useState<NonNullable<ModelCatalogMutation["mrmf"]>["autonomy"]>("LOW");
  const [modelBusinessOwner, setModelBusinessOwner] = useState("");
  const [modelOrigin, setModelOrigin] = useState<NonNullable<ModelCatalogMutation["mrmf"]>["origin"]>("INTERNAL");
  // Whether a working kill switch is configured for this model. The Model
  // Risk Register only shows the Suspend control when this is true — it is
  // set explicitly here, not inferred from suspend/reactivate ever being used.
  const [modelKillSwitchEnabled, setModelKillSwitchEnabled] = useState(false);
  const [modelImageInput, setModelImageInput] = useState(false);
  const [modelVideoInput, setModelVideoInput] = useState(false);
  const [modelImageOutput, setModelImageOutput] = useState(false);
  const [modelVideoOutput, setModelVideoOutput] = useState(false);

  // Ingestion Source Form

  // Directory listing — which directories' document lists are expanded,
  // and the edit-directory / edit-document modals.

  // Modal visibility states
  const [showModelModal, setShowModelModal] = useState(false);
  // Toast state
  type ToastMessage = {
    id: string;
    type: "success" | "error" | "info";
    text: string;
  };
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const showToast = (text: string, type: "success" | "error" | "info" = "success") => {
    const id = Math.random().toString();
    setToasts(prev => [...prev, { id, type, text }]);
    setTimeout(() => {
      setToasts(prev => prev.filter(t => t.id !== id));
    }, 4000);
  };

  const [apiKeyLabel, setApiKeyLabel] = useState("");
  const [apiKeyOwner, setApiKeyOwner] = useState("");
  // The user the key acts as on the OpenAI-compatible API; "" = the admin creating it.
  const [apiKeyActingUserId, setApiKeyActingUserId] = useState("");
  const [apiKeyLimit, setApiKeyLimit] = useState(60000);
  const [showKeyModal, setShowKeyModal] = useState(false);
  const [provisionedKeyResult, setProvisionedKeyResult] = useState<{ rawKey: string; keyId: string } | null>(null);
  const [apiKeyAppId, setApiKeyAppId] = useState("");
  const [apiKeyScopes, setApiKeyScopes] = useState<string[]>(["query:run"]);
  const [customScopeInput, setCustomScopeInput] = useState("");

  // Model Catalog & DevOps Deployment Hub states
  // Inference Providers sub-tabs: registered runtimes, and GPU scheduling.
  // Requested/approved/deployed + MRMF/RBI compliance detail, expanded
  // inline per model row rather than a separate page — the underlying
  // lifecycle-proof endpoint already computes all of this per model (see
  // apps/api/src/routes/admin.ts's GET .../lifecycle-proof), this just
  // surfaces it where DevOps and Platform Admin both actually look.
  const [devopsBuildRequests, setDevopsBuildRequests] = useState<ModelBuildOperation[]>([]);
  const [devopsBuildLoading, setDevopsBuildLoading] = useState(false);
  const [devopsQueueRefreshing, setDevopsQueueRefreshing] = useState(false);
  const [expandedQueueOpId, setExpandedQueueOpId] = useState<string | null>(null);
  const [devopsPullSource, setDevopsPullSource] = useState<"huggingface" | "ollama" | "custom">("huggingface");
  const [devopsSourceModelId, setDevopsSourceModelId] = useState("");
  const [devopsTargetModelId, setDevopsTargetModelId] = useState("");
  const [devopsRequestedVersion, setDevopsRequestedVersion] = useState("1.0.0");
  const [devopsLicenseId, setDevopsLicenseId] = useState("Apache-2.0");
  // Typed by the admin: discovery (the license an Ollama model ships with) no longer replaces it.
  const [devopsLicenseTouched, setDevopsLicenseTouched] = useState(false);
  const [devopsRuntimeTarget, setDevopsRuntimeTarget] = useState<DevopsRuntimeTarget>("vllm");
  // A hosted endpoint's credential (Pull & Deploy → Hosted Endpoint).
  const [devopsEndpointApiKey, setDevopsEndpointApiKey] = useState("");
  // Meaningful for runtimeTarget "vllm" — vLLM's own `--task` flag
  // (model-deployment-provider.ts). "embed" launches an encoder/pooling
  // model (BGE, e5, gte, ...) instead of a chat model, and disables LoRA
  // attachment for that deploy (meaningless for an embedding model).
  //
  // Deliberately starts unselected ("") rather than defaulting to
  // "generate" — a real embedding model was deployed with task silently
  // left at the "generate" default (confirmed live: an Azure-endpoint
  // embedding model registered with the wrong task, then failed every
  // fairness/hallucination probe against it since that endpoint doesn't
  // serve chat completions), so a silent default here is a real,
  // consequential mistake to make easy. Requiring an explicit choice (see
  // the submit handler's validation) makes that mistake structurally
  // harder, not just less likely.
  const [devopsModelTask, setDevopsModelTask] = useState<"generate" | "embed" | "detect" | "transcribe" | "">("");
  // Real, live pre-deploy discovery result for this form — see
  // discoverCapabilities (api.ts) / POST /api/admin/models/discover-capabilities.
  // Triggered on blur of the Source Model ID field, not on every keystroke.
  // Never overwrites a task the admin already picked by hand (see
  // runDevopsDiscovery below) — pre-fills only when the field is still
  // unselected, same fail-closed posture as everything else this session.
  const [devopsDiscoveryState, setDevopsDiscoveryState] = useState<{
    loading: boolean;
    evidenceSummary: string[];
    ambiguous: boolean | null;
    result?: DiscoverCapabilitiesResult;
  }>({ loading: false, evidenceSummary: [], ambiguous: null });
  // Image input for a vision model (vLLM, or Triton's vllm backend) —
  // pre-ticked from discovery until the admin changes it; sent as the
  // deploy's inputModalities, which the runtime needs to load the model's
  // image processor (without it a vision model deploys text-only).
  const [devopsImageInput, setDevopsImageInput] = useState(false);
  const [devopsImageInputTouched, setDevopsImageInputTouched] = useState(false);
  const [devopsTritonBackendTouched, setDevopsTritonBackendTouched] = useState(false);
  // The Task selector itself stays hidden until there's a real reason to
  // show it: discovery actually ran (resolved OR came back ambiguous), the
  // source isn't one discovery can even run against (Ollama), or the admin
  // tried to submit without one (the safety net for "typed + pasted the ID
  // then hit deploy without ever blurring the field", which would otherwise
  // block submission with no visible way to fix it).
  const [devopsTaskFieldForceVisible, setDevopsTaskFieldForceVisible] = useState(false);
  const devopsTaskFieldVisible =
    devopsDiscoveryState.ambiguous !== null || devopsPullSource !== "huggingface" || devopsTaskFieldForceVisible;

  // Discovery depends on the engine (Triton also picks a backend from it),
  // so switching engines after entering the model id re-runs it.
  useEffect(() => {
    if (devopsSourceModelId.trim()) void runDevopsDiscovery();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [devopsRuntimeTarget]);
  const runDevopsDiscovery = async (sourceModelIdOverride?: string) => {
    // Hugging Face models for vLLM/Triton; Ollama models from Ollama itself
    // (pulled) or its registry (not yet pulled).
    const ollama = devopsRuntimeTarget === "ollama";
    if (!ollama && devopsRuntimeTarget !== "vllm" && devopsRuntimeTarget !== "triton") return;
    const sourceModelId = (sourceModelIdOverride ?? devopsSourceModelId).trim();
    if (!sourceModelId || (!ollama && devopsPullSource !== "huggingface")) return;
    setDevopsDiscoveryState({ loading: true, evidenceSummary: [], ambiguous: null });
    setDevopsContextMax(null);
    try {
      const result = await discoverCapabilities({ runtimeTarget: devopsRuntimeTarget, sourceModelId });
      setDevopsDiscoveryState({ loading: false, evidenceSummary: result.evidenceSummary, ambiguous: result.ambiguous, result });
      // Ollama's own report is what the deploy records anyway, so it replaces an earlier choice.
      if (!result.ambiguous && result.resolvedTask && (ollama || !devopsModelTask)) {
        setDevopsModelTask(result.resolvedTask);
      }
      if (result.license && !devopsLicenseTouched) setDevopsLicenseId(result.license);
      if (result.contextLength) {
        setDevopsContextMax(result.contextLength);
        setDevopsContextLength((current) => Math.min(current, result.contextLength!));
      }
      if (!devopsImageInputTouched) setDevopsImageInput(result.inputModalities.includes("image"));
      // An image/video generator can only run on Triton's diffusion backend.
      if (devopsRuntimeTarget === "triton" && !devopsTritonBackendTouched) {
        const generatesMedia = result.outputModalities.includes("image") || result.outputModalities.includes("video");
        setDevopsTritonBackend(generatesMedia && !result.outputModalities.includes("text") ? "pytorch_diffusion" : "vllm");
      }
    } catch {
      // Discovery failing must never block the form — same fail-open
      // posture the backend's own discovery calls already use for network
      // errors. The Task field just stays required/manual, as it already
      // was before this feature existed.
      setDevopsDiscoveryState({ loading: false, evidenceSummary: [], ambiguous: null });
    }
  };
  // Only meaningful for runtimeTarget "triton" — which real Triton backend
  // (triton-deployment-provider.ts, in the Triton serving image) this
  // deploy uses. Required by the API (superRefine) whenever Triton is
  // selected with no explicit endpoint override.
  const [devopsTritonBackend, setDevopsTritonBackend] = useState<"vllm" | "pytorch" | "pytorch_diffusion" | "owlv2" | "whisper">("vllm");
  const [devopsGpuConfig, setDevopsGpuConfig] = useState("");
  const [gpuInventory, setGpuInventory] = useState<GpuNodeInfo[]>([]);
  // Whether the live GPU inventory has answered yet, and whether it could.
  const [gpuInventoryStatus, setGpuInventoryStatus] = useState<"loading" | "loaded" | "unavailable">("loading");
  const [devopsTensorParallel, setDevopsTensorParallel] = useState(1);
  const [devopsContextLength, setDevopsContextLength] = useState(8192);
  // The model's trained context length, when discovery read it — the most the deploy can use.
  const [devopsContextMax, setDevopsContextMax] = useState<number | null>(null);
  const [devopsQuantization, setDevopsQuantization] = useState("None (FP16/BF16)");
  const [devopsMinClearance, setDevopsMinClearance] = useState<Classification>("SECRET");
  const [devopsAccessScope, setDevopsAccessScope] = useState<"RESTRICTED" | "PUBLIC">("RESTRICTED");
  const [devopsEndpointOverride, setDevopsEndpointOverride] = useState("");
  const [devopsPullingBusy, setDevopsPullingBusy] = useState(false);
  const [devopsDeploySuccessMessage, setDevopsDeploySuccessMessage] = useState<string | null>(null);
  const [devopsDeployError, setDevopsDeployError] = useState<string | null>(null);

  // Pull & deploy queue-tracking modal — mirrors the post-deploy
  // auto-validation modal below exactly (same choice/watching/done shape):
  // the server now queues a DEPLOYING operation and returns immediately
  // (see model-builds.ts's pull-and-deploy route), since a real HF pull +
  // cluster readiness wait can take minutes, longer than any HTTP gateway
  // timeout should cover. This modal just tracks that operation's status
  // as devopsBuildRequests updates live via the same SSE-triggered
  // refreshCatalogAndBuildRequests() the auto-validation modal already
  // relies on — no separate polling loop.
  const [devopsDeployOperationId, setDevopsDeployOperationId] = useState<string | null>(null);
  const [devopsDeployModalMode, setDevopsDeployModalMode] = useState<"choice" | "watching" | "done" | null>(null);

  // Deploy-modal state — for finalizing an ALREADY-approved queue item
  // (below), distinct from devopsRuntimeTarget/devopsEndpointOverride/etc.
  // above which drive the separate "pull fresh weights from HF/Ollama"
  // form; kept as its own state (not shared) specifically because this
  // one needs to allow "external_openai" as a target and that one
  // shouldn't (pulling raw model weights for something that's actually
  // just a wrapped external API call makes no sense).
  const [devopsDeployModalOp, setDevopsDeployModalOp] = useState<ModelBuildOperation | null>(null);
  const [devopsModalRuntimeTarget, setDevopsModalRuntimeTarget] = useState<"vllm" | "triton" | "ollama" | "external_openai" | "external_anthropic">("vllm");
  // Meaningful for devopsModalRuntimeTarget "vllm" AND "external_openai"
  // (an Azure/OpenAI-compatible external endpoint can genuinely be either
  // a chat or an embeddings deployment — unlike external_anthropic, which
  // has no embeddings API at all) — see devopsModelTask's matching comment
  // on the direct Pull & Deploy form for why this starts unselected rather
  // than defaulting to "generate", and is now required before submit.
  const [devopsModalTask, setDevopsModalTask] = useState<"generate" | "embed" | "detect" | "transcribe" | "">("");
  // Same real discovery as devopsDiscoveryState above, for this modal.
  // sourceModelId here is already fixed (the approved request's own
  // op.sourceModelId, not admin-editable), so this runs automatically
  // whenever the runtime target is (re)set to "vllm" — no blur needed.
  const [devopsModalDiscoveryState, setDevopsModalDiscoveryState] = useState<{
    loading: boolean;
    evidenceSummary: string[];
    ambiguous: boolean | null;
    result?: DiscoverCapabilitiesResult;
  }>({ loading: false, evidenceSummary: [], ambiguous: null });
  // Same hidden-until-there's-a-reason-to-show-it posture as the direct
  // Pull & Deploy form's devopsTaskFieldVisible. "external_openai" has no
  // discovery wired up in this modal at all (see runDevopsModalDiscovery —
  // only ever called for "vllm"), so for that target there's never a
  // result to reveal it on; treat "can't be discovered" the same as
  // "discovery failed" and always show it.
  const [devopsModalTaskFieldForceVisible, setDevopsModalTaskFieldForceVisible] = useState(false);
  const devopsModalTaskFieldVisible =
    (devopsModalRuntimeTarget === "vllm" && devopsModalDiscoveryState.ambiguous !== null) ||
    devopsModalRuntimeTarget === "external_openai" ||
    devopsModalTaskFieldForceVisible;

  const runDevopsModalDiscovery = async (sourceModelId: string, currentTask: "generate" | "embed" | "detect" | "transcribe" | "") => {
    if (!sourceModelId) return;
    setDevopsModalDiscoveryState({ loading: true, evidenceSummary: [], ambiguous: null });
    try {
      const result = await discoverCapabilities({ runtimeTarget: "vllm", sourceModelId });
      setDevopsModalDiscoveryState({ loading: false, evidenceSummary: result.evidenceSummary, ambiguous: result.ambiguous, result });
      if (!result.ambiguous && result.resolvedTask && !currentTask) {
        setDevopsModalTask(result.resolvedTask);
      }
    } catch {
      setDevopsModalDiscoveryState({ loading: false, evidenceSummary: [], ambiguous: null });
    }
  };
  // Only meaningful for devopsModalRuntimeTarget "triton" — see
  // devopsTritonBackend's matching comment on the direct Pull & Deploy form.
  const [devopsModalTritonBackend, setDevopsModalTritonBackend] = useState<"vllm" | "pytorch" | "pytorch_diffusion" | "owlv2" | "whisper">("vllm");
  const [devopsModalGpuConfig, setDevopsModalGpuConfig] = useState("");
  const [devopsModalTensorParallel, setDevopsModalTensorParallel] = useState(1);
  const [devopsModalContextLength, setDevopsModalContextLength] = useState(8192);
  // See devopsQuantization's matching comment on the direct Pull & Deploy
  // form (DEVOPS_QUANTIZATION_VLLM_VALUE) — same label->CLI-value mapping,
  // reused here so this modal has real quantization parity with that form
  // instead of silently inheriting whatever the original 1st-line request
  // declared (only ever meaningful for a QUANTIZE-type request).
  const [devopsModalQuantization, setDevopsModalQuantization] = useState("None (FP16/BF16)");
  const [devopsModalMinClearance, setDevopsModalMinClearance] = useState<Classification>("SECRET");
  const [devopsModalAccessScope, setDevopsModalAccessScope] = useState<"RESTRICTED" | "PUBLIC">("RESTRICTED");
  const [devopsModalEndpointUrl, setDevopsModalEndpointUrl] = useState("");
  // external_openai only — the provider-side model id to send in the
  // request body (an Azure Foundry deployment name, etc.). Falls back to
  // the queued request's own sourceModelId when left blank.
  const [devopsModalProviderModelId, setDevopsModalProviderModelId] = useState("");
  // external_openai only — credential for devopsModalEndpointUrl (e.g. an
  // Azure AI Foundry `api-key`). Left blank on a re-deploy of an
  // already-deployed model to keep whatever key is already stored.
  const [devopsModalApiKey, setDevopsModalApiKey] = useState("");
  const [devopsModalBusy, setDevopsModalBusy] = useState(false);

  // After a deploy the API assesses the model itself with the organisation's
  // default dataset; this only tells the person where the result appears.
  const [postDeployAssessmentModelId, setPostDeployAssessmentModelId] = useState<string | null>(null);

  // Targeted refresh for the deploy flow — loadData() (used everywhere
  // else on this page) refetches all nine fields of AdminOverview
  // (modelCatalog, ingestionJobs, documentSources, integrations,
  // aiFactoryStack, backupTargets, drDrills, sloStatus, operations) plus
  // several more independent endpoints, none of which a deploy or a
  // post-deploy validation run actually changes except the model catalog
  // itself (and, right after deploy specifically, the build-request
  // queue). Calling the full loadData() here was adding several real
  // sequential server-side queries — /api/admin/overview alone does nine
  // un-parallelized registry reads — purely to re-render two things that
  // did change, and was the direct cause of the multi-second delay before
  // the post-deploy validation loader modal could even appear (it was
  // gated behind `await loadData()` finishing). This does only the two
  // fetches that are actually relevant.
  const refreshCatalogAndBuildRequests = async () => {
    const [catalog, buildRequestsData] = await Promise.all([
      fetchModelCatalog(),
      fetchModelBuildRequests().catch(() => ({ operations: [] }))
    ]);
    setAdminOverview((prev) => (prev ? { ...prev, modelCatalog: catalog.catalog } : prev));
    if (buildRequestsData && "operations" in buildRequestsData && Array.isArray(buildRequestsData.operations)) {
      setDevopsBuildRequests(buildRequestsData.operations);
    }
  };

  // The model listing's "Assessing…" badges and the watch-mode modal below
  // update live: a Model Factory or catalog change (deploy, auto-validation
  // start/complete …) arrives as a realtime signal (lib/realtime.ts), and the
  // listing is re-read then — polling only while the socket is down.
  useRealtime(consoleRealtime(), ["model-builds", "catalog"], () => void refreshCatalogAndBuildRequests(), {
    fallbackPollMs: CATALOG_FALLBACK_POLL_MS
  });

  // Same live-tracking pattern as the auto-validation effect above, for
  // the pull & deploy queue instead of the fairness/hallucination flags —
  // transitions "watching" -> "done" once the tracked operation leaves
  // DEPLOYING/QUEUED/RUNNING, capturing the real errorMessage on failure
  // rather than a generic one. Runs regardless of modal visibility so the
  // "continue in background" choice still lets a later success chain into
  // the post-deploy assessment notice.
  useEffect(() => {
    if (!devopsDeployOperationId) return;
    const op = devopsBuildRequests.find((o) => o.id === devopsDeployOperationId);
    if (!op || (op.status !== "SUCCEEDED" && op.status !== "DEPLOYED" && op.status !== "FAILED")) return;
    if (devopsDeployModalMode === "watching") {
      // Stay on-screen showing the resolved state (checkmark + endpoint,
      // or the real error) — the "Done" button below clears operationId
      // and, on success, chains into the post-deploy assessment notice
      // itself, so the user sees the outcome before anything else
      // pops up over it.
      setDevopsDeployModalMode("done");
      if (op.status === "FAILED") setDevopsDeployError(op.errorMessage ?? "Pull & deploy failed for an unknown reason.");
      return;
    }
    // "Continue in background" was chosen (or the modal was never opened
    // for this operation) — nothing on-screen to keep updated, so resolve
    // immediately: surface the real error via the page-level banner, or
    // chain straight into auto-validation on success.
    setDevopsDeployOperationId(null);
    if (op.status === "FAILED") {
      setDevopsDeployError(op.errorMessage ?? "Pull & deploy failed for an unknown reason.");
    } else {
      // Real bug this fixes: unlike the synchronous "Approved Requests
      // Queue" deploy path (which already awaits refreshCatalogAndBuildRequests()
      // before calling notePostDeployAssessment), this effect fired
      // the notice off of devopsBuildRequests changing status, with no
      // guarantee adminOverview.modelCatalog (a separate, SSE-refreshed
      // piece of state) had caught up to include the just-deployed model
      // yet. notePostDeployAssessment's task==="embed"/vision guard
      // looks up the model in that stale catalog snapshot — when the
      // lookup came back undefined, the guard silently evaluated false and
      // let the assessment notice open for an embedding model anyway
      // (confirmed live: federis-text-embedding-small). Awaiting a fresh
      // refresh first closes that race for every model, not just embed.
      void refreshCatalogAndBuildRequests().then(() => notePostDeployAssessment(op.targetModelId));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [devopsBuildRequests, devopsDeployOperationId]);

  // Fairness/hallucination assessment is scoped to text generation models:
  // an embedding model produces vectors and a vision model is out of scope,
  // so the API assesses neither and there is nothing to announce.
  const notePostDeployAssessment = (modelId: string) => {
    const model = adminOverview?.modelCatalog.models.find((m) => m.id === modelId);
    if (model?.task === "embed") return;
    if (model?.inputModalities?.some((m) => m === "image" || m === "video")) return;
    setPostDeployAssessmentModelId(modelId);
  };

  // Action loading states for smooth button animations without blank page reloads
  const [isCreatingApiKey, setIsCreatingApiKey] = useState(false);
  const [togglingKeyId, setTogglingKeyId] = useState<string | null>(null);
  const [rotatingKeyId, setRotatingKeyId] = useState<string | null>(null);
  const [deletingKeyId, setDeletingKeyId] = useState<string | null>(null);

  // India AI Mission Sovereignty Hub states
  const [tokenVolume, setTokenVolume] = useState(250); // Millions of tokens per month
  const [publicApiCost, setPublicApiCost] = useState(1.50); // USD per 1K tokens
  const [federisCost, setFederisCost] = useState(0.18); // India sovereign cost


  useEffect(() => {
    fetchGpuNodes()
      .then((res) => {
        if (res.success && Array.isArray(res.data)) {
          setGpuInventory(res.data as GpuNodeInfo[]);
          setGpuInventoryStatus("loaded");
        } else {
          setGpuInventoryStatus("unavailable");
        }
      })
      .catch(() => setGpuInventoryStatus("unavailable"));
  }, []);

  // Real GPU nodes become real options (product, memory, live free/total
  // count, which node); MIG-capable nodes get their own entries, and CPU is
  // always offered. Only hardware the cluster reports is ever listed.
  const gpuProfileOptions = useMemo(() => {
    const realGpuNodes = gpuInventory.filter((n) => n.gpu_count > 0);
    const realOptions = realGpuNodes.map((n) => {
      const memGb = n.gpu_memory_mb > 0 ? Math.round(n.gpu_memory_mb / 1024) : null;
      // Leading "Nx " is load-bearing, not decoration: apps/api's
      // parseGpuCountFromConfig (model-builds.ts) parses this exact prefix
      // to decide the real nvidia.com/gpu resource request — it's the only
      // structured GPU count this UI ever sends the server.
      return {
        value: `${n.gpu_count}x ${n.gpu_product}@${n.node_name}`,
        // A time-sliced GPU is shared by up to gpu_slots model pods; each
        // deploy takes one slot of one card (never "all slots").
        label:
          n.gpu_slots && n.gpu_slots > n.gpu_count
            ? `${n.gpu_count}x ${n.gpu_product}${memGb ? ` (${memGb}GB)` : ""} — shared, ${n.gpu_slots} model slots on ${n.node_name}`
            : `${n.gpu_count}x ${n.gpu_product}${memGb ? ` (${memGb}GB)` : ""} — ${n.gpu_allocatable}/${n.gpu_count} free on ${n.node_name}`
      };
    });
    const migOptions = realGpuNodes
      .filter((n) => n.mig_strategy)
      .map((n) => ({
        value: `1x MIG (${n.mig_strategy})@${n.node_name}`,
        label: `MIG ${n.mig_strategy} — ${n.gpu_product} on ${n.node_name}`
      }));
    return [...realOptions, ...migOptions, { value: "CPU Fallback (llama.cpp)", label: "CPU Node" }];
  }, [gpuInventory]);

  // Once the inventory answers, a selection that isn't one of its options
  // (still empty, or a GPU that's gone) snaps to the first real option, so
  // the form never submits hardware that isn't there.
  useEffect(() => {
    if (gpuInventoryStatus === "loading") return;
    if (!gpuProfileOptions.some((opt) => opt.value === devopsGpuConfig)) {
      setDevopsGpuConfig(gpuProfileOptions[0]!.value);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpuInventory, gpuInventoryStatus]);

  // Same self-correction as above, for the Approved Requests Queue's Deploy
  // modal — it reuses the same gpuProfileOptions dropdown now, so it needs
  // the same guard against submitting a fictional/stale GPU profile once
  // real inventory loads.
  useEffect(() => {
    if (gpuInventoryStatus === "loading") return;
    if (!gpuProfileOptions.some((opt) => opt.value === devopsModalGpuConfig)) {
      setDevopsModalGpuConfig(gpuProfileOptions[0]!.value);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpuInventory, gpuInventoryStatus]);

  const [agentNodes, setAgentNodes] = useState<any[]>([
    { id: "a1", title: "Workflow Planner", type: "agent", status: "healthy", x: 6, y: 18, description: "Coordinates task plans", temperature: 0.2, maxTokens: 2048 },
    { id: "t1", title: "Geospatial Tool", type: "tool", status: "healthy", x: 32, y: 8, description: "Reads terrain layers", endpoint: "https://geospatial.example.internal/api", cacheTtl: 300 },
    { id: "m1", title: "Secure Memory", type: "memory", status: "warning", x: 32, y: 38, description: "Classified context vault", storageLimit: "5GB", autoPurge: true },
    { id: "r1", title: "RAG Connector", type: "rag", status: "healthy", x: 58, y: 20, description: "Queries sovereign corpus", indexName: "enterprise-sovereign-vector", topK: 5 },
    { id: "g1", title: "Guardrail", type: "guardrail", status: "healthy", x: 78, y: 8, description: "DLP and policy gate", checkPii: true, failClosed: true },
    { id: "p1", title: "Approval", type: "approval", status: "pending", x: 78, y: 42, description: "Human release checkpoint", approverRole: "Sovereignty Officer" }
  ]);
  const [agentConnections, setAgentConnections] = useState<any[]>([
    { from: "a1", to: "t1" },
    { from: "a1", to: "m1" },
    { from: "t1", to: "r1" },
    { from: "m1", to: "r1" },
    { from: "r1", to: "g1" },
    { from: "r1", to: "p1" }
  ]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const canvasSurfaceRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<{
    nodeId: string;
    startClientX: number;
    startClientY: number;
    startX: number;
    startY: number;
    hasMoved: boolean;
  } | null>(null);
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [connectionDraftFrom, setConnectionDraftFrom] = useState<string | null>(null);

  // Undo/Redo history for canvas operations
  const historyStackRef = useRef<Array<{ nodes: any[]; connections: any[] }>>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  // Snapshot captured at drag-start so pointerup can push it to history
  const preDragSnapshotRef = useRef<{ nodes: any[]; connections: any[] } | null>(null);
  // Stable refs so handlers inside closed-over useEffect([]) can call current functions
  const pushHistoryRef = useRef<((nodes: any[], connections: any[]) => void) | null>(null);
  const handleUndoRef = useRef<(() => void) | null>(null);
  const handleRedoRef = useRef<(() => void) | null>(null);

  // Node creation states
  const [showAddNodeModal, setShowAddNodeModal] = useState(false);
  const [newNodeType, setNewNodeType] = useState<string>("agent");
  const [newNodeTitle, setNewNodeTitle] = useState<string>("Custom Agent");
  const [newNodeDesc, setNewNodeDesc] = useState<string>("Custom agent node added to workspace.");
  const [newNodeX, setNewNodeX] = useState<number>(45);
  const [newNodeY, setNewNodeY] = useState<number>(30);
  const [incomingConnections, setIncomingConnections] = useState<string[]>([]);
  const [outgoingConnections, setOutgoingConnections] = useState<string[]>([]);

  // Agent Workflow Simulation
  const [workflowRunning, setWorkflowRunning] = useState(false);
  const [activeWorkflowStep, setActiveWorkflowStep] = useState(0);
  const [workflowLogs, setWorkflowLogs] = useState<string[]>([]);
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);

  // PromptOps states — persisted to localStorage
  const defaultPrompts = [
    { id: "p-1", name: "Operations Brief v14", winRate: 78, tokens: 1840, stage: "Canary", content: "Analyze regional data and summarize core operational briefs for executive review.", category: "Briefing", tags: "operations, brief", owner: "policy_admin" },
    { id: "p-2", name: "Operations Brief v15", winRate: 84, tokens: 1712, stage: "Approved", content: "Generate structured sovereign compliance briefs according to enterprise security templates and DPDP compliance limits.", category: "Briefing", tags: "residency, dpdp", owner: "audit_officer" },
    { id: "p-3", name: "Ops Summary v7", winRate: 72, tokens: 1330, stage: "Peer review", content: "Compress cluster node telemetry logs to highlight memory leaks or pipeline blockages.", category: "Telemetry", tags: "ops, logs", owner: "devops_engineer" }
  ];
  const [prompts, setPrompts] = useState<any[]>(() => {
    try {
      const stored = localStorage.getItem("federis.admin.mock.promptTemplates");
      return stored ? JSON.parse(stored) : defaultPrompts;
    } catch { return defaultPrompts; }
  });
  useEffect(() => {
    localStorage.setItem("federis.admin.mock.promptTemplates", JSON.stringify(prompts));
  }, [prompts]);
  const [selectedPromptId, setSelectedPromptId] = useState<string | null>(null);
  const [showAddPromptModal, setShowAddPromptModal] = useState(false);
  const [newPromptName, setNewPromptName] = useState("");
  const [newPromptContent, setNewPromptContent] = useState("");
  const [newPromptCategory, setNewPromptCategory] = useState("Briefing");
  const [newPromptStage, setNewPromptStage] = useState("Draft");
  const [newPromptTags, setNewPromptTags] = useState("");

  // Governed Workflows & Data Connectors hooks
  const [workflowsList, setWorkflowsList] = useState<AgentWorkflow[]>([]);
  const [agentWorkflowName, setAgentWorkflowName] = useState<string>("UPI Fraud Triage Workflow");
  const [dataConnectorsList, setDataConnectorsList] = useState<DataConnector[]>([]);

  const [testQueryText, setTestQueryText] = useState("Run visual test on active compliance guidelines.");
  const [activeWorkflowTraceId, setActiveWorkflowTraceId] = useState<string | null>(null);
  const [activeWorkflowRequestId, setActiveWorkflowRequestId] = useState<string | null>(null);
  const [workflowExecutionResult, setWorkflowExecutionResult] = useState<any | null>(null);
  
  // No monetary FinOps metering provider is configured, so the anomaly panel below never has live figures.
  const costAccounting = { meteringConfigured: false };
  const [strictBoundingEnabled, setStrictBoundingEnabled] = useState(true);
  const [escalateToSecOps, setEscalateToSecOps] = useState(true);
  const [confidenceThreshold, setConfidenceThreshold] = useState(95);
  const [fallbackRoute, setFallbackRoute] = useState("escalate");
  const [guardrailPanelCollapsed, setGuardrailPanelCollapsed] = useState(false);
  const [guardrailLogs, setGuardrailLogs] = useState<string[]>([]);
  
  // Module 2: Sovereign FinOps & Compute Command Center
  const [idleBurn, setIdleBurn] = useState(22);
  const [gpuUtilization, setGpuUtilization] = useState(78);
  const [finopsAnomalyActive, setFinopsAnomalyActive] = useState(true);
  const [scalingRuntimesActive, setScalingRuntimesActive] = useState(false);
  const [finopsLogs, setFinopsLogs] = useState<string[]>([]);

  // Real per-connector health, driven by the actual /health check (see
  // connector-connectivity.ts) — replaces the old fake, random per-render
  // "Sync Delay"/"Secured"/"Egress Risk" state that never reflected anything real.
  const handleTraceDeterministicBreach = () => {
    const traceId = `trace-${Math.random().toString(36).substr(2, 9)}`;
    const newLogs = [
      `[${new Date().toLocaleTimeString()}] 🔍 Initiating Deterministic Breach Trace...`,
      `[${new Date().toLocaleTimeString()}] 🛡️ Policy Mirror Deviation detected: Reasoning pattern diverged on node [a1]`,
      `[${new Date().toLocaleTimeString()}] 📊 Token confidence: 91% (Configured threshold: ${confidenceThreshold}%)`,
      `[${new Date().toLocaleTimeString()}] ⚠️ Action: ${strictBoundingEnabled ? "HALTING AGENT RUNTIME" : "LOGGING ONLY (PERMISSIVE)"}`,
      `[${new Date().toLocaleTimeString()}] 🔒 SecOps alert triggered: ${escalateToSecOps ? "ACTIVE" : "DISABLED"}`,
      `[${new Date().toLocaleTimeString()}] 📦 Fallback routing target: ${fallbackRoute === "escalate" ? "SecOps Supervisor Dashboard" : "Safety Sandbox Isolation"}`,
      `[${new Date().toLocaleTimeString()}] ✅ Immutable audit hash generated: sha256:dgb-${traceId.substr(0, 6)}`
    ];
    setGuardrailLogs(newLogs);
    showToast("Deterministic breach trace completed.", "info");
  };

  // Handler for FinOps scale down simulation
  const handleScaleDownIdleRuntimes = () => {
    setScalingRuntimesActive(true);
    const steps = [
      "Identifying unallocated vLLM deployment targets...",
      "Safely evicting zero-load model replicas...",
      "Suspending provider-reported standby runtimes...",
      "Restructuring compute allocation baseline...",
      "Optimization complete: Cordoned idle resources."
    ];
    let stepIdx = 0;
    const interval = setInterval(() => {
      if (stepIdx < steps.length) {
        setFinopsLogs(prev => [...prev, `[SRE-OPS] ${steps[stepIdx]}`]);
        stepIdx++;
      } else {
        clearInterval(interval);
        setIdleBurn(6);
        setGpuUtilization(68);
        setFinopsAnomalyActive(false);
        setScalingRuntimesActive(false);
        showToast("Idle runtimes scaled down. Budget baseline restored.", "success");
      }
    }, 400);
  };

  // Handler for Data Lineage Sync
  const activeScenarioTenantId =
    activeTenant === "DefenseForce"
      ? "tenant_federis_internal"
      : activeTenant === "BankHQ"
        ? "tenant_bankhq_demo"
        : activeTenant === "HomeMinistry"
          ? "tenant_home_ministry_demo"
          : activeTenant;

  const activeScenarioWorkspaceId =
    activeTenant === "DefenseForce"
      ? "workspace_mission_ops"
      : activeTenant === "BankHQ"
        ? "workspace_banking_supervision"
        : activeTenant === "HomeMinistry"
          ? "workspace_crisis_response"
          : activeWorkspace;

  const scopedWorkflowsList = workflowsList.filter((workflow) =>
    workflow.tenant === activeScenarioTenantId ||
    workflow.workspace === activeScenarioWorkspaceId ||
    workflow.workspace === activeWorkspace
  );
  const displayedWorkflows = scopedWorkflowsList.length > 0 ? scopedWorkflowsList : workflowsList;
  const scopedDataConnectorsList = dataConnectorsList.filter((connector) =>
    connector.tenant === activeScenarioTenantId ||
    connector.workspace === activeScenarioWorkspaceId ||
    connector.workspace === activeWorkspace
  );
  const displayedDataConnectors = scopedDataConnectorsList.length > 0 ? scopedDataConnectorsList : dataConnectorsList;

  // Measures the real position of every connector row and the Retrieval
  // Index node inside the topology map, then builds a rounded elbow SVG
  // path (right → bend → down/up → bend → right) from each row straight
  // into the index node. Re-runs on container resize / list changes so the
  // bends always track the actual layout instead of a fixed illustration.
  const activeWorkflow = displayedWorkflows.find(w => w.name === agentWorkflowName) || displayedWorkflows[0];
  const normalizeWorkflowKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/gu, "");
  const activeWorkflowConnector = activeWorkflow
    ? displayedDataConnectors.find((connector) =>
        [connector.id, connector.name, connector.type, connector.dataDomain ?? ""]
          .map(normalizeWorkflowKey)
          .some((key) => key === normalizeWorkflowKey(activeWorkflow.connector))
      ) ?? displayedDataConnectors.find((connector) =>
        [connector.id, connector.name, connector.type, connector.dataDomain ?? ""]
          .map(normalizeWorkflowKey)
          .some((key) => key.includes(normalizeWorkflowKey(activeWorkflow.connector)) || normalizeWorkflowKey(activeWorkflow.connector).includes(key))
      )
    : undefined;
  const workflowReadiness = activeWorkflow ? [
    {
      label: "Saved blueprint",
      status: agentNodes.length > 0 && agentConnections.length > 0 ? "pass" : "warn",
      detail: `${agentNodes.length} nodes, ${agentConnections.length} connections`
    },
    {
      label: "Lifecycle gate",
      status: activeWorkflow.lifecycleStatus === "DEPLOYED" ? "pass" : activeWorkflow.lifecycleStatus === "APPROVED" ? "warn" : "fail",
      detail: activeWorkflow.lifecycleStatus
    },
    {
      label: "Connector approval",
      status: activeWorkflowConnector?.approvalStatus === "APPROVED" ? "pass" : "fail",
      detail: activeWorkflowConnector ? `${activeWorkflowConnector.name} / ${activeWorkflowConnector.approvalStatus}` : "No connector match"
    },
    {
      label: "Tenant scope",
      status: activeWorkflowConnector && activeWorkflowConnector.tenant === activeWorkflow.tenant && activeWorkflowConnector.workspace === activeWorkflow.workspace ? "pass" : "fail",
      detail: `${activeWorkflow.tenant}/${activeWorkflow.workspace}`
    },
    {
      label: "Executable path",
      status: activeWorkflow.nodes.some(node => node.type === "rag" || node.type === "agent") ? "pass" : "fail",
      detail: activeWorkflow.nodes.some(node => node.type === "rag" || node.type === "agent") ? "Governed query node present" : "Add RAG or agent node"
    }
  ] : [];
  const workflowCanExecute = workflowReadiness.length > 0 && workflowReadiness.every(item => item.status === "pass");

  // Filters computed based on activeTenant
  // First load: views render their layout with placeholders for the data.
  const overviewPending = loading && !adminOverview && !controlCenter;
  // The governed users, for the "acts as" choice on an API key.
  const usersList = adminOverview?.operations.users ?? [];
  const displayedApiKeys = (adminOverview?.operations.apiKeys || []).filter(k => {
    if (activeTenant === "BharatGov" && !k.label.toLowerCase().includes("production") && !k.owner.toLowerCase().includes("admin") && !k.owner.toLowerCase().includes("india")) return false;
    if (activeTenant === "DefenseForce" && !k.label.toLowerCase().includes("defense") && !k.label.toLowerCase().includes("tactical") && !k.owner.toLowerCase().includes("officer") && !k.owner.toLowerCase().includes("ops")) return false;
    if (activeTenant === "BankHQ" && !k.label.toLowerCase().includes("bank") && !k.label.toLowerCase().includes("vault")) return false;
    if (activeTenant === "FinanceMinistry" && !k.label.toLowerCase().includes("finance") && !k.label.toLowerCase().includes("treasury")) return false;

    if (activeWorkspace === "Production Sovereign" && k.status !== "ACTIVE") return false;
    if (activeWorkspace === "Classified Intelligence" && !k.scopes.includes("query:run")) return false;
    return true;
  });


  // Canvas history helpers — call BEFORE the state mutation you want to make undoable
  const pushHistory = (nodes: any[], connections: any[]) => {
    const stack = historyStackRef.current;
    // Trim any redo entries beyond current index
    const newStack = stack.slice(0, historyIndex + 1);
    newStack.push({ nodes: nodes.map(n => ({ ...n })), connections: connections.map(c => ({ ...c })) });
    if (newStack.length > 50) newStack.shift();
    historyStackRef.current = newStack;
    setHistoryIndex(newStack.length - 1);
  };
  const handleUndo = () => {
    const stack = historyStackRef.current;
    if (historyIndex <= 0) return;
    const newIndex = historyIndex - 1;
    const snapshot = stack[newIndex];
    if (!snapshot) return;
    setAgentNodes(snapshot.nodes.map(n => ({ ...n })));
    setAgentConnections(snapshot.connections.map(c => ({ ...c })));
    setHistoryIndex(newIndex);
  };

  const handleRedo = () => {
    const stack = historyStackRef.current;
    if (historyIndex >= stack.length - 1) return;
    const newIndex = historyIndex + 1;
    const snapshot = stack[newIndex];
    if (!snapshot) return;
    setAgentNodes(snapshot.nodes.map(n => ({ ...n })));
    setAgentConnections(snapshot.connections.map(c => ({ ...c })));
    setHistoryIndex(newIndex);
  };

  // Keep refs in sync so handlers inside closed-over useEffect([]) can call current functions
  pushHistoryRef.current = pushHistory;
  handleUndoRef.current = handleUndo;
  handleRedoRef.current = handleRedo;

  const submitAddNode = () => {
    if (!newNodeTitle.trim()) {
      showToast("Node title is required.", "error");
      return;
    }

    const type = newNodeType;
    const id = `${type[0]}${Math.floor(Math.random() * 1000)}`;

    const newNode = {
      id,
      title: newNodeTitle,
      type,
      status: "healthy" as const,
      x: newNodeX,
      y: newNodeY,
      description: newNodeDesc,
      ...(type === "agent" ? { temperature: 0.7, maxTokens: 1024 } : {}),
      ...(type === "tool" ? { endpoint: "https://api.federis.local/custom", cacheTtl: 60 } : {}),
      ...(type === "memory" ? { storageLimit: "1GB", autoPurge: false } : {}),
      ...(type === "rag" ? { indexName: "custom-vectordb", topK: 3 } : {}),
      ...(type === "guardrail" ? { checkPii: true, failClosed: true } : {}),
      ...(type === "approval" ? { approverRole: "Security Admin" } : {})
    };

    // Snapshot before add
    pushHistory(agentNodes, agentConnections);

    setAgentNodes(prev => [...prev, newNode]);

    // Create incoming connections
    const newConns = [...agentConnections];
    incomingConnections.forEach(fromId => {
      newConns.push({ from: fromId, to: id });
    });

    // Create outgoing connections
    outgoingConnections.forEach(toId => {
      newConns.push({ from: id, to: toId });
    });

    setAgentConnections(newConns);

    showToast(`Added new ${type} node: ${newNode.title}`, "success");
    setSelectedNodeId(id);
    setShowAddNodeModal(false);

    // Reset forms
    setNewNodeType("agent");
    setNewNodeTitle("Custom Agent");
    setNewNodeDesc("Custom agent node added to workspace.");
    setNewNodeX(Math.min(80, 10 + Math.floor(Math.random() * 70)));
    setNewNodeY(Math.min(80, 10 + Math.floor(Math.random() * 70)));
    setIncomingConnections([]);
    setOutgoingConnections([]);
  };

  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      const dragState = dragStateRef.current;
      const canvas = canvasSurfaceRef.current;
      if (!dragState || !canvas) return;

      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const nextX = dragState.startX + ((event.clientX - dragState.startClientX) / rect.width) * 100;
      const nextY = dragState.startY + ((event.clientY - dragState.startClientY) / rect.height) * 100;

      dragState.hasMoved = true;

      setAgentNodes(prev =>
        prev.map(node =>
          node.id === dragState.nodeId
            ? {
                ...node,
                x: clampCanvasPercent(nextX, 2, 86),
                y: clampCanvasPercent(nextY, 2, 78)
              }
            : node
        )
      );
    };

    const handlePointerUp = () => {
      if (!dragStateRef.current) return;
      // Push pre-drag snapshot to history if the node actually moved
      if (preDragSnapshotRef.current && dragStateRef.current.hasMoved) {
        pushHistoryRef.current?.(preDragSnapshotRef.current.nodes, preDragSnapshotRef.current.connections);
      }
      preDragSnapshotRef.current = null;
      dragStateRef.current = null;
      setDraggingNodeId(null);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);

    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, []);

  // Keyboard shortcuts for undo (Ctrl+Z) and redo (Ctrl+Y / Ctrl+Shift+Z)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      const tag = (e.target as HTMLElement)?.tagName;
      // Skip when focus is in a text input
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndoRef.current?.();
      } else if (e.key === "y" || (e.key === "z" && e.shiftKey)) {
        e.preventDefault();
        handleRedoRef.current?.();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const handleNodePointerDown = (event: React.PointerEvent<HTMLDivElement>, nodeId: string) => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-connection-handle='true'], button, input, select, textarea, label")) {
      return;
    }

    const node = agentNodes.find(n => n.id === nodeId);
    if (!node || !canvasSurfaceRef.current) return;

    event.preventDefault();
    event.stopPropagation();

    // Capture snapshot before drag so we can push to history on drop
    preDragSnapshotRef.current = { nodes: agentNodes.map(n => ({ ...n })), connections: agentConnections.map(c => ({ ...c })) };

    dragStateRef.current = {
      nodeId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: node.x,
      startY: node.y,
      hasMoved: false
    };
    setSelectedNodeId(nodeId);
    setDraggingNodeId(nodeId);
    setConnectionDraftFrom(null);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handleConnectionHandleClick = (nodeId: string, direction: "input" | "output") => {
    const node = agentNodes.find(n => n.id === nodeId);
    if (!node) return;

    if (direction === "output") {
      if (connectionDraftFrom === nodeId) {
        setConnectionDraftFrom(null);
        showToast("Connection selection cancelled.", "info");
        return;
      }
      setConnectionDraftFrom(nodeId);
      setSelectedNodeId(nodeId);
      showToast(`Select an input handle to connect from ${node.title}.`, "info");
      return;
    }

    if (!connectionDraftFrom) {
      showToast("Select a node output handle first.", "info");
      return;
    }

    if (connectionDraftFrom === nodeId) {
      setConnectionDraftFrom(null);
      showToast("A node cannot connect to itself.", "error");
      return;
    }

    const exists = agentConnections.some(conn => conn.from === connectionDraftFrom && conn.to === nodeId);
    const fromNode = agentNodes.find(n => n.id === connectionDraftFrom);
    // Snapshot before edge add/remove
    pushHistory(agentNodes, agentConnections);
    if (exists) {
      setAgentConnections(prev => prev.filter(conn => !(conn.from === connectionDraftFrom && conn.to === nodeId)));
      showToast(`Removed connection to ${node.title}.`, "info");
    } else {
      setAgentConnections(prev => [...prev, { from: connectionDraftFrom, to: nodeId }]);
      showToast(`Connected ${fromNode?.title ?? connectionDraftFrom} to ${node.title}.`, "success");
    }
    setSelectedNodeId(nodeId);
    setConnectionDraftFrom(null);
  };

  const runAgentWorkflow = () => {
    if (workflowRunning) return;
    if (agentNodes.length === 0) {
      showToast("No nodes on canvas to run.", "error");
      return;
    }
    
    // Find start nodes (nodes with type === 'agent' or nodes with no incoming connections)
    const incomingCount: Record<string, number> = {};
    agentNodes.forEach(n => { incomingCount[n.id] = 0; });
    agentConnections.forEach(conn => {
      if (incomingCount[conn.to] !== undefined) {
        incomingCount[conn.to] = (incomingCount[conn.to] || 0) + 1;
      }
    });
    
    let startNodes = agentNodes.filter(n => incomingCount[n.id] === 0);
    if (startNodes.length === 0) {
      startNodes = agentNodes.filter(n => n.type === "agent");
      if (startNodes.length === 0) {
        startNodes = [agentNodes[0]];
      }
    }
    
    setWorkflowRunning(true);
    setActiveWorkflowStep(1);
    
    const layers: string[][] = [];
    const visited = new Set<string>();
    let currentLayer = startNodes.map(n => n.id);
    
    while (currentLayer.length > 0) {
      layers.push(currentLayer);
      currentLayer.forEach(id => visited.add(id));
      
      const nextLayer: string[] = [];
      currentLayer.forEach(nodeId => {
        const targets = agentConnections.filter(c => c.from === nodeId).map(c => c.to);
        targets.forEach(targetId => {
          if (!visited.has(targetId) && !nextLayer.includes(targetId)) {
            nextLayer.push(targetId);
          }
        });
      });
      currentLayer = nextLayer;
    }
    
    let currentStep = 0;
    setWorkflowLogs([`🚀 [SYSTEM] Starting workflow simulation with ${agentNodes.length} nodes...`]);
    
    const runNextLayer = () => {
      if (currentStep >= layers.length) {
        setActiveWorkflowStep(layers.length + 1);
        setActiveNodeId(null);
        setWorkflowRunning(false);
        setWorkflowLogs(prev => [
          ...prev,
          `✅ [SUCCESS] ${new Date().toLocaleTimeString()} / Workflow execution completed successfully.`
        ]);
        showToast("Agent workflow completed successfully.", "success");
        return;
      }
      
      const nodeIds = layers[currentStep];
      if (!nodeIds) return;
      const activeNodes = agentNodes.filter(n => nodeIds.includes(n.id));
      
      setActiveWorkflowStep(currentStep + 2);
      if (activeNodes.length > 0) {
        setActiveNodeId(activeNodes[0].id);
      }
      
      const stepLogs = activeNodes.map(n => {
        const time = new Date().toLocaleTimeString();
        if (n.type === "agent") return `[AGENT] ${time} / ${n.title} running. Temp=${n.temperature || 0.7}`;
        if (n.type === "tool") return `[TOOL] ${time} / ${n.title} invoked at ${n.endpoint || "endpoint"}. TTL=${n.cacheTtl || 60}s`;
        if (n.type === "memory") return `[MEMORY] ${time} / ${n.title} context read (Limit=${n.storageLimit || "1GB"}).`;
        if (n.type === "rag") return `[RAG] ${time} / ${n.title} queried index ${n.indexName || "index"} (Top-K=${n.topK || 5}).`;
        if (n.type === "guardrail") return `[GUARDRAIL] ${time} / ${n.title} scanning payload (PII=${n.checkPii ? "ON" : "OFF"}).`;
        if (n.type === "approval") return `[APPROVAL] ${time} / ${n.title} pending approval from ${n.approverRole || "Admin"}.`;
        return `[NODE] ${time} / Processing ${n.title}...`;
      });
      
      setWorkflowLogs(prev => [...prev, ...stepLogs]);
      currentStep++;
      setTimeout(runNextLayer, 1500);
    };
    
    runNextLayer();
  };


  const handleAddPromptSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPromptName.trim() || !newPromptContent.trim()) {
      showToast("Name and content are required.", "error");
      return;
    }

    const newPrompt = {
      id: `p-${Math.floor(Math.random() * 10000)}`,
      name: newPromptName,
      content: newPromptContent,
      category: newPromptCategory,
      stage: newPromptStage,
      tags: newPromptTags,
      winRate: 50 + Math.floor(Math.random() * 40),
      tokens: 500 + Math.floor(Math.random() * 1500),
      owner: currentActorId
    };

    setPrompts(prev => [...prev, newPrompt]);
    showToast(`Created prompt template: ${newPrompt.name}`, "success");
    setSelectedPromptId(newPrompt.id);
    setShowAddPromptModal(false);

    setNewPromptName("");
    setNewPromptContent("");
    setNewPromptCategory("Briefing");
    setNewPromptStage("Draft");
    setNewPromptTags("");
  };

  const handleToggleApiKey = async (keyId: string, isActive: boolean) => {
    setTogglingKeyId(keyId);
    try {
      const action = isActive ? "revoke" : "rotate";
      await updatePlatformApiKey(keyId, {
        action,
        actorId: currentActorId,
        reason: `${action.toUpperCase()} key via console`
      });
      showToast(`API key action '${action}' executed.`, "success");
      await loadData(true);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to update API key status.", "error");
    } finally {
      setTogglingKeyId(null);
    }
  };

  const handleSetApiKeyActingUser = async (keyId: string, actingUserId: string) => {
    if (!actingUserId) return;
    try {
      await updatePlatformApiKey(keyId, {
        action: "set_acting_user",
        actingUserId,
        actorId: currentActorId,
        reason: "Set the user this API key acts as"
      });
      showToast("API key now acts as the selected user.", "success");
      await loadData(true);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to update the API key's user.", "error");
    }
  };

  const handleRotateApiKey = async (keyId: string) => {
    setRotatingKeyId(keyId);
    try {
      const res = await updatePlatformApiKey(keyId, {
        action: "rotate",
        actorId: currentActorId,
        reason: "Rotate key via platform admin console"
      });
      if (res.issuedCredential) {
        setProvisionedKeyResult(res.issuedCredential);
      }
      showToast("API key rotated successfully.", "success");
      await loadData(true);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to rotate API key.", "error");
    } finally {
      setRotatingKeyId(null);
    }
  };

  const handleDeleteApiKey = async (keyId: string) => {
    if (!window.confirm("Are you sure you want to permanently delete this API key? This action is irreversible.")) {
      return;
    }
    setDeletingKeyId(keyId);
    try {
      await updatePlatformApiKey(keyId, {
        action: "delete" as any,
        actorId: currentActorId,
        reason: "Delete key via platform admin console"
      });
      showToast("API key deleted successfully.", "success");
      await loadData(true);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to delete API key.", "error");
    } finally {
      setDeletingKeyId(null);
    }
  };

  const handleDownloadEvidence = (packName: string) => {
    const evidenceData = {
      standard: packName,
      authority: "India AI Mission Sovereign Governance Board",
      integritySignature: controlCenter?.posture.chainHeadHash || "unavailable",
      verifiedAt: new Date().toISOString(),
      nodesChecked: (controlCenter?.regionalCoverage ?? []).map((region) => ({
        region: region.region,
        documentCount: region.documentCount,
        operatorCount: region.operatorCount,
        privateNetworkOnly: controlCenter?.deployment.privateNetworkOnly ?? false,
        auditIntegrityVerified: controlCenter?.posture.auditIntegrityVerified ?? false
      })),
      opaComplianceRules: [
        {
          code: "rule-residency-in",
          description: "Require regulated banking data retrieval and inference to remain inside the configured India residency boundary",
          status: controlCenter?.deployment.privateNetworkOnly ? "ACTIVE" : "UNVERIFIED"
        },
        {
          code: "rule-pii-redaction",
          description: "Run PII redaction before retrieval and model invocation for sensitive banking identifiers",
          status: controlCenter?.posture.auditIntegrityVerified ? "ACTIVE" : "UNVERIFIED"
        },
        {
          code: "rule-data-sensitivity",
          description: "Enforce data sensitivity ceilings before opening governed indexes or models",
          status: controlCenter?.posture.retrievalReady && controlCenter?.posture.providersReady ? "ACTIVE" : "UNVERIFIED"
        }
      ]
    };

    const blob = new Blob([JSON.stringify(evidenceData, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `federis_sovereignty_${packName.toLowerCase().replace(/\s+/g, "_")}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast(`Downloaded evidence: ${packName}`, "success");
  };

  // Builds the connector config sent both to registration and to the real
  // "Test Connection" pre-check — the two must stay in sync, or a
  // successful test could register a connector with different settings.
  const loadWorkflowIntoCanvas = (wf: AgentWorkflow) => {
    const nodes = (wf.nodes || []).map((node, index) => {
      let pctX = 10 + index * 25;
      let pctY = 20 + (index % 2) * 15;
      if (node.position) {
        pctX = Math.max(5, Math.min(85, (node.position.x / 800) * 100));
        pctY = Math.max(5, Math.min(85, (node.position.y / 400) * 100));
      }
      return {
        id: node.id,
        title: node.title,
        type: node.type,
        status: node.status === "configured" ? "healthy" as const : "pending" as const,
        x: pctX,
        y: pctY,
        description: node.description || `Configured ${node.type} node`,
        ...((node as any).config || {})
      };
    });

    const connections = (wf.edges || []).map(edge => ({
      from: edge.from,
      to: edge.to
    }));

    setAgentNodes(nodes);
    setAgentConnections(connections);
    setAgentWorkflowName(wf.name);
    setWorkflowLogs([`🤖 loaded workflow: ${wf.name} (v${wf.version}) [${wf.lifecycleStatus}]`]);
    setWorkflowExecutionResult(null);
    setActiveWorkflowTraceId(null);
    setActiveWorkflowRequestId(null);
    setActiveWorkflowStep(0);
    setActiveNodeId(null);
  };

  const toWorkflowNodeConfig = (node: any) => {
    const {
      id,
      type,
      title,
      status,
      x,
      y,
      description,
      ...config
    } = node;
    return config;
  };

  const buildWorkflowFromCanvas = (baseWorkflow: AgentWorkflow): AgentWorkflow => ({
    ...baseWorkflow,
    name: agentWorkflowName,
    updatedAt: new Date().toISOString(),
    nodes: agentNodes.map(n => ({
      id: n.id,
      type: n.type as any,
      title: n.title,
      status: n.status === "healthy" ? "configured" : "pending",
      position: { x: Math.round((n.x / 100) * 800), y: Math.round((n.y / 100) * 400) },
      description: n.description,
      config: toWorkflowNodeConfig(n)
    })),
    edges: agentConnections.map(c => ({
      from: c.from,
      to: c.to
    }))
  });

  const handleCreateWorkflow = async () => {
    const now = new Date().toISOString();
    const connector = displayedDataConnectors.find(c => c.approvalStatus === "APPROVED") || displayedDataConnectors[0];
    const workflowName = `New governed workflow ${new Date().toLocaleTimeString()}`;
    const ragNodeId = `node-rag-${Date.now()}`;
    const guardrailNodeId = `node-guardrail-${Date.now()}`;
    const approvalNodeId = `node-approval-${Date.now()}`;
    const baseWorkflow: AgentWorkflow = {
      id: `wf-${Date.now()}`,
      name: workflowName,
      version: 1,
      tenant: connector?.tenant || activeScenarioTenantId,
      workspace: connector?.workspace || activeScenarioWorkspaceId,
      lifecycleStatus: "DRAFT",
      trigger: "manual_operator_run",
      dataDomains: [connector?.dataDomain || "governed_documents"],
      connector: connector?.id || connector?.name || "register-approved-connector",
      retrievalPolicy: "approved-source-grounding",
      guardrailPolicy: "pii-mask-financial-safety",
      modelRoute: "federis-strategic-review",
      approver: "AI Governance Committee",
      auditExport: "immutable-audit-ledger",
      sla: "60000ms",
      purpose: "Governed workflow execution",
      consentBasis: "approved_internal_use",
      riskTier: "HIGH",
      ownerDepartment: "AI Governance",
      retention: "7 Years",
      classification: "CONFIDENTIAL",
      mrmEvidence: [],
      nodes: [
        {
          id: ragNodeId,
          type: "rag",
          title: "Approved Source Retrieval",
          status: "configured",
          position: { x: 120, y: 160 },
          description: "Fetch governed grounding from the approved connector.",
          config: { topK: 5, indexName: connector?.dataDomain || "approved-documents" }
        },
        {
          id: guardrailNodeId,
          type: "guardrail",
          title: "Policy Guardrail",
          status: "configured",
          position: { x: 360, y: 160 },
          description: "Apply policy and PII checks before output.",
          config: { checkPii: true, failClosed: true }
        },
        {
          id: approvalNodeId,
          type: "approval",
          title: "Human Approval Gate",
          status: "configured",
          position: { x: 600, y: 160 },
          description: "Verify maker-checker approval evidence before deployment.",
          config: { approverRole: "AI Governance Committee" }
        }
      ],
      edges: [],
      approvalHistory: [],
      createdAt: now,
      updatedAt: now
    };
    baseWorkflow.edges = [
      { from: ragNodeId, to: guardrailNodeId },
      { from: guardrailNodeId, to: approvalNodeId }
    ];

    try {
      setError(null);
      const res = await saveWorkflow(baseWorkflow);
      setWorkflowsList(res);
      setAgentWorkflowName(workflowName);
      loadWorkflowIntoCanvas(baseWorkflow);
      showToast("Created a draft workflow. Validate, approve, and deploy it before execution.", "success");
      await loadData();
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to create workflow.", "error");
    }
  };

  const handleSaveWorkflow = async () => {
    const wf = displayedWorkflows.find(w => w.name === agentWorkflowName) || displayedWorkflows[0];
    if (!wf) {
      showToast("No active workflow to save.", "error");
      return;
    }

    const updatedWorkflow = buildWorkflowFromCanvas(wf);

    try {
      setError(null);
      const res = await saveWorkflow(updatedWorkflow);
      setWorkflowsList(res);
      showToast(`Workflow '${agentWorkflowName}' saved successfully!`, "success");
      await loadData();
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to save workflow.", "error");
    }
  };

  const handlePromoteWorkflow = async (action: "validate" | "approve" | "deploy" | "retire") => {
    const wf = displayedWorkflows.find(w => w.name === agentWorkflowName) || displayedWorkflows[0];
    if (!wf) {
      showToast("No active workflow to promote.", "error");
      return;
    }
    try {
      setError(null);
      const res = await promoteWorkflow(wf.id, {
        actorId: currentActorId,
        reason: `Promoted workflow via UI action: ${action}`,
        action,
        ...(action === "approve" ? { approver: currentActorId } : {})
      });
      setWorkflowsList(res);
      showToast(`Workflow successfully promoted: ${action.toUpperCase()}`, "success");
      await loadData();
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to promote workflow.", "error");
    }
  };

  const handleExecuteWorkflow = async () => {
    const wf = displayedWorkflows.find(w => w.name === agentWorkflowName) || displayedWorkflows[0];
    if (!wf) {
      showToast("No active workflow to execute.", "error");
      return;
    }
    if (!workflowCanExecute) {
      showToast("Workflow is not execution-ready. Check lifecycle, connector, tenant scope, and DAG readiness.", "error");
      return;
    }
    setWorkflowRunning(true);
    setWorkflowExecutionResult(null);
    setActiveWorkflowTraceId(null);
    setActiveWorkflowRequestId(null);
    setWorkflowLogs([`🚀 [SYSTEM] Executing deployed workflow: ${wf.name} (v${wf.version}) through governed API...`]);
    setActiveWorkflowStep(1);

    try {
      setError(null);
      const res = await executeWorkflow(wf.id, { query: testQueryText });
      const nodeResults = res.nodeResults ?? [];
      let step = 1;
      const interval = setInterval(() => {
        if (step <= Math.max(1, nodeResults.length)) {
          const nodeResult = nodeResults[step - 1];
          step += 1;
          setActiveWorkflowStep(step);
          if (nodeResult?.nodeId) setActiveNodeId(nodeResult.nodeId);
        } else {
          clearInterval(interval);
          setWorkflowLogs(res.logs);
          setWorkflowExecutionResult(res);
          setActiveWorkflowTraceId(res.traceId);
          setActiveWorkflowRequestId(res.requestId || null);
          setActiveWorkflowStep(nodeResults.length + 2);
          setActiveNodeId(null);
          setWorkflowRunning(false);
          showToast(`Workflow execution finished! Trace ID: ${res.traceId}`, "success");
        }
      }, 350);

    } catch (err: unknown) {
      setWorkflowRunning(false);
      setActiveNodeId(null);
      setWorkflowLogs(prev => [
        ...prev,
        `❌ [ERROR] ${err instanceof Error ? err.message : "Failed to execute workflow."}`
      ]);
      showToast(err instanceof Error ? err.message : "Failed to execute workflow.", "error");
    }
  };

  const handleCreateApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKeyLabel || !apiKeyOwner || !apiKeyAppId) {
      showToast("Please fill in Name, Owner, and select an Application.", "error");
      return;
    }
    setIsCreatingApiKey(true);
    try {
      const res = await createPlatformApiKey({
        label: apiKeyLabel,
        owner: apiKeyOwner,
        monthlyLimit: apiKeyLimit,
        applicationId: apiKeyAppId,
        scopes: apiKeyScopes,
        ...(apiKeyActingUserId ? { actingUserId: apiKeyActingUserId } : {}),
        actorId: currentActorId,
        reason: "Provision new platform application access key"
      });
      showToast("API Key created successfully!", "success");
      setApiKeyLabel("");
      setApiKeyOwner("");
      setApiKeyActingUserId("");
      setApiKeyLimit(60000);
      setApiKeyAppId("");
      setApiKeyScopes(["query:run"]);
      if (res.issuedCredential) {
        setProvisionedKeyResult({
          rawKey: res.issuedCredential.rawKey,
          keyId: res.issuedCredential.keyId
        });
      }
      await loadData(true);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Failed to create API key.", "error");
    } finally {
      setIsCreatingApiKey(false);
    }
  };

  const loadData = async (background = true) => {
    try {
      if (!background && !adminOverview && !controlCenter) {
        setLoading(true);
      }
      setError(null);
      const [overview, governedUsers, controlSnapshot, workflowsData, connectorsData, buildRequestsData] = await Promise.all([
        fetchAdminOverview(),
        fetchLiveGovernedUsers(),
        fetchControlCenter(),
        fetchWorkflows(),
        fetchDataConnectors(),
        fetchModelBuildRequests().catch(() => ({ operations: [] }))
      ]);
      setAdminOverview({
        ...overview,
        operations: {
          ...overview.operations,
          users: governedUsers.operations.users
        }
      });
      setControlCenter(controlSnapshot);
      setWorkflowsList(workflowsData);
      setDataConnectorsList(connectorsData);
      if (buildRequestsData && "operations" in buildRequestsData && Array.isArray(buildRequestsData.operations)) {
        setDevopsBuildRequests(buildRequestsData.operations);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load configuration states.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData(false);
  }, [view]);

  useEffect(() => {
    if (view === "agent-studio" && displayedWorkflows.length > 0) {
      const activeWf = displayedWorkflows.find(w => w.name === agentWorkflowName) || displayedWorkflows[0];
      if (activeWf) {
        loadWorkflowIntoCanvas(activeWf);
      }
    }
  }, [view, workflowsList, activeTenant, activeWorkspace]);

  const resetModelForm = () => {
    setModelId("");
    setModelName("");
    setModelTarget("vllm");
    setModelTask("");
    setModelProviderId("");
    setModelEndpointUrl("");
    setModelApiKey("");
    setModelRateLimitRpm("");
    setModelRateLimitTpm("");
    setEditingModelId(null);
    setModelLifecycleState("UNDER_DEVELOPMENT");
    setModelRiskTier("MEDIUM");
    setModelMateriality("MEDIUM");
    setModelComplexity("MEDIUM");
    setModelAutonomy("LOW");
    setModelBusinessOwner("");
    setModelOrigin("INTERNAL");
    setModelKillSwitchEnabled(false);
    setModelImageInput(false);
    setModelVideoInput(false);
    setModelImageOutput(false);
    setModelVideoOutput(false);
  };

  // Pre-fills the modal from an existing catalog entry (including its
  // current MRMF metadata) so "Edit" is a real edit, not a blank form the
  // admin has to retype from scratch.
  const handleEditModel = (model: AdminOverview["modelCatalog"]["models"][number]) => {
    setEditingModelId(model.id);
    setModelId(model.id);
    setModelName(model.displayName);
    setModelStatus(model.status);
    setModelTarget(model.runtimeTarget);
    setModelTask(model.task ?? "");
    setModelProviderId(model.providerModelId);
    setModelEndpointUrl(model.endpointUrl ?? "");
    setModelRateLimitRpm(model.rateLimitRpm != null ? String(model.rateLimitRpm) : "");
    setModelRateLimitTpm(model.rateLimitTokensPerMin != null ? String(model.rateLimitTokensPerMin) : "");
    setModelTensorSize(model.tensorParallelSize);
    setModelMinClearance(model.minClearance);
    setModelAccessScope(model.accessScope ?? "RESTRICTED");
    setModelLifecycleState(model.mrmf?.lifecycleState ?? "UNDER_DEVELOPMENT");
    setModelRiskTier(model.mrmf?.riskTier ?? "MEDIUM");
    setModelMateriality(model.mrmf?.materiality ?? "MEDIUM");
    setModelComplexity(model.mrmf?.complexity ?? "MEDIUM");
    setModelAutonomy(model.mrmf?.autonomy ?? "LOW");
    setModelBusinessOwner(model.mrmf?.businessOwner ?? "");
    setModelOrigin(model.mrmf?.origin ?? "INTERNAL");
    setModelKillSwitchEnabled(model.mrmf?.killSwitchEnabled ?? false);
    setModelImageInput(model.inputModalities?.includes("image") ?? false);
    setModelVideoInput(model.inputModalities?.includes("video") ?? false);
    setModelImageOutput(model.outputModalities?.includes("image") ?? false);
    setModelVideoOutput(model.outputModalities?.includes("video") ?? false);
    setShowModelModal(true);
  };

  const handleUpsertModel = async (e: React.FormEvent) => {
    e.preventDefault();
    const isNewModel = !editingModelId;
    if (!modelId || !modelName || !modelProviderId) {
      showToast("Please fill in Model ID, Name, and Engine ID.", "error");
      return false;
    }
    if ((modelTarget === "vllm" || modelTarget === "external_openai") && !modelTask) {
      showToast("Model Task is required — choose Text Generation or Text Embedding before registering this model.", "error");
      return false;
    }
    // MRMF governance fields are mandatory for a brand-new model — the API
    // rejects a create request with no mrmf under "No Record, No Deployment".
    // An existing model can be saved without re-entering business owner
    // (the backend merges onto whatever is already stored), but a new one
    // has nothing to merge onto, so require it here too.
    if (isNewModel && !modelBusinessOwner.trim()) {
      showToast("Business Owner is required to register a new model's MRMF governance record.", "error");
      return false;
    }
    const trimmedEndpointUrl = modelEndpointUrl.trim();
    if (trimmedEndpointUrl) {
      try {
        new URL(trimmedEndpointUrl);
      } catch {
        showToast("Endpoint URL must be a valid URL (e.g. https://your-provider.example.com/v1/chat/completions).", "error");
        return false;
      }
    }
    const parsePositiveIntField = (raw: string, fieldLabel: string): number | null | undefined => {
      const trimmed = raw.trim();
      if (!trimmed) return null; // explicitly cleared -> fall back to the platform-wide default
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        showToast(`${fieldLabel} must be a positive whole number.`, "error");
        return undefined; // sentinel: validation failed, caller returns early
      }
      return parsed;
    };
    const rateLimitRpm = parsePositiveIntField(modelRateLimitRpm, "Rate Limit (RPM)");
    if (rateLimitRpm === undefined) return false;
    const rateLimitTokensPerMin = parsePositiveIntField(modelRateLimitTpm, "Rate Limit (TPM)");
    if (rateLimitTokensPerMin === undefined) return false;
    try {
      setError(null);
      const result = await upsertModelCatalogEntry(modelId, {
        id: modelId,
        displayName: modelName,
        status: modelStatus,
        runtimeTarget: modelTarget,
        ...(modelTask ? { task: modelTask } : {}),
        providerModelId: modelProviderId,
        ...(trimmedEndpointUrl ? { endpointUrl: trimmedEndpointUrl } : {}),
        // Blank means "don't change it" (see modelApiKey's declaration) —
        // never send an empty string that would clobber a stored key.
        ...(modelApiKey.trim() ? { apiKey: modelApiKey.trim() } : {}),
        // Unlike apiKey, blank here means "explicitly clear it" (these
        // aren't secrets, so re-displaying and round-tripping them is
        // fine) — sent as null so it isn't merged onto the existing value.
        rateLimitRpm,
        rateLimitTokensPerMin,
        tensorParallelSize: modelTensorSize,
        pipelineParallelSize: 1,
        minClearance: modelMinClearance,
        accessScope: modelAccessScope,
        inputModalities: [
          "text",
          ...(modelImageInput ? ["image"] : []),
          ...(modelVideoInput ? ["video"] : [])
        ] as ("text" | "image" | "video" | "audio")[],
        outputModalities: [
          "text",
          ...(modelImageOutput ? ["image"] : []),
          ...(modelVideoOutput ? ["video"] : [])
        ] as ("text" | "image" | "video" | "audio")[],
        approvedBy: "Aarav Sharma",
        notes: [`${isNewModel ? "Registered" : "Modified"} via admin configurations console.`],
        mrmf: {
          origin: modelOrigin,
          lifecycleState: modelLifecycleState,
          riskTier: modelRiskTier,
          materiality: modelMateriality,
          complexity: modelComplexity,
          autonomy: modelAutonomy,
          businessOwner: modelBusinessOwner || "Unassigned",
          killSwitchEnabled: modelKillSwitchEnabled
        }
      });
      // The catalog write itself succeeded, but the inference gateway is a
      // separate live process that only ever picks up catalog changes via
      // this sync call — if it failed, the model is saved but NOT yet
      // routable, and every chat request against it will keep failing with
      // "not in the approved Federis AI model catalog" until this is
      // retried. Say so instead of a blanket "saved!" that hides that.
      if (result.gatewaySync && !result.gatewaySync.synced && result.gatewaySync.reason !== "not_configured") {
        showToast(
          `Model '${modelId}' saved, but the inference gateway could not be updated (${result.gatewaySync.detail ?? result.gatewaySync.reason}). It will not be usable until the sync succeeds — try saving again.`,
          "error"
        );
      } else {
        showToast(`Model catalog entry '${modelId}' saved!`, "success");
      }
      resetModelForm();
      await loadData();
      return true;
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to update model catalog.");
      return false;
    }
  };

  return (
    <div className="page-fade">
      {error && <div className="badge badge--danger" style={{ display: "block", padding: "12px", marginBottom: "20px" }}>Error: {error}</div>}

      {(view === "model-deploy" || view === "sovereignty-hub") && (
        <div>
          {view === "model-deploy" ? (
            <div className="page-fade" style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
              <p className="panel__subtitle" style={{ margin: 0 }}>
                Manage the model deployment lifecycle from Platform Admin approvals to live execution on <strong>vLLM</strong> and <strong>NVIDIA Triton</strong> inference clusters. Pull open-weight models from Hugging Face or Ollama registry.
              </p>

              {/* Status Alert Messages */}
              {devopsDeploySuccessMessage && (
                <div className="alert alert--success" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div>✓ {devopsDeploySuccessMessage}</div>
                  <button type="button" onClick={() => setDevopsDeploySuccessMessage(null)} style={{ background: "none", border: "none", color: "inherit", cursor: "pointer" }}>✕</button>
                </div>
              )}
              {devopsDeployError && (
                <div className="alert alert--danger" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div>✕ {devopsDeployError}</div>
                  <button type="button" onClick={() => setDevopsDeployError(null)} style={{ background: "none", border: "none", color: "inherit", cursor: "pointer" }}>✕</button>
                </div>
              )}

              {/* Section 1: Approved Maker-Checker Requests Queue */}
              <div className="panel panel--static">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px", flexWrap: "wrap", gap: "10px" }}>
                  <div>
                    <h3 className="panel__title" style={{ margin: 0, display: "flex", alignItems: "center", gap: "8px" }}>
                      Approved Requests Queue (Awaiting DevOps Deployment)
                    </h3>
                    <p className="panel__subtitle" style={{ margin: "4px 0 0" }}>
                      End-user model requests approved by Platform Admin ready for cluster allocation.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={devopsQueueRefreshing}
                    onClick={async () => {
                      setDevopsQueueRefreshing(true);
                      try {
                        await loadData();
                      } finally {
                        setDevopsQueueRefreshing(false);
                      }
                    }}
                    style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
                  >
                    {devopsQueueRefreshing && (
                      <span style={{ width: "12px", height: "12px", border: "2px solid var(--text-muted)", borderTopColor: "var(--accent-cyan)", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    )}
                    {devopsQueueRefreshing ? "Refreshing..." : "Refresh Queue"}
                  </button>
                </div>

                {devopsBuildRequests.filter((op) => op.status === "QUEUED" || (op as any).status === "APPROVED_BY_ADMIN").length === 0 ? (
                  <div className="empty-state" style={{ padding: "24px" }}>
                    <div className="empty-state__icon">✓</div>
                    <h3 className="empty-state__title" style={{ fontSize: "1rem" }}>No Pending Approved Deployments</h3>
                    <p className="empty-state__description" style={{ fontSize: "0.85rem" }}>
                      All Platform Admin approved model requests have been deployed. Direct pulls from Hugging Face or Ollama can be executed below.
                    </p>
                  </div>
                ) : (
                  <GovTable minWidth={880}>
                      <thead>
                        <tr>
                          <th></th>
                          <th>Target Model ID</th>
                          <th>Source Model / Repo</th>
                          <th>Requested By</th>
                          <th>Admin Approval Note</th>
                          <th>Approved At</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {devopsBuildRequests
                          .filter((op) => op.status === "QUEUED" || (op as any).status === "APPROVED_BY_ADMIN")
                          .map((op) => (
                            <Fragment key={op.id}>
                              <tr>
                                <td style={{ width: 40 }}>
                                  <GovButton
                                    className="gov-btn--icon"
                                    aria-expanded={expandedQueueOpId === op.id}
                                    aria-label={expandedQueueOpId === op.id ? "Collapse request details" : "Expand request details"}
                                    title={expandedQueueOpId === op.id ? "Collapse" : "Show request details"}
                                    onClick={() => setExpandedQueueOpId(expandedQueueOpId === op.id ? null : op.id)}
                                  >
                                    {expandedQueueOpId === op.id ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                                  </GovButton>
                                </td>
                                <td>
                                  <strong>{op.targetModelId}</strong>
                                  <span style={{ marginLeft: "8px" }}><GovPill tone="neutral">v{op.requestedVersion}</GovPill></span>
                                </td>
                                <td style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.8rem" }}>
                                  {op.sourceModelId}
                                </td>
                                <td>{op.requestedByName || op.requestedBy}</td>
                                <td style={{ color: "var(--accent-cyan)", fontSize: "0.8rem" }}>
                                  {op.approvalNote || "Admin approved for deployment"}
                                </td>
                                <td style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                                  {new Date(op.approvedAt || op.updatedAt).toLocaleDateString()}
                                </td>
                                <td>
                                  <GovButton
                                    variant="primary"
                                    onClick={() => {
                                      // Pre-fill from the request itself rather than always
                                      // resetting to the same hardcoded vLLM defaults — the
                                      // modal's own operationType-specific fields below (fine-tune
                                      // method/dataset, quantization method) read directly off
                                      // `op`, not from this state, since they're read-only context
                                      // for what was actually requested/approved.
                                      setDevopsDeployModalOp(op);
                                      setDevopsModalRuntimeTarget((op.runtimeTarget as any) || "vllm");
                                      const opConfig = op.config as
                                        | { task?: "generate" | "embed"; tensorParallelSize?: number; contextLength?: number }
                                        | undefined;
                                      // Same real bug as devopsModelTask's
                                      // own comment: previously defaulted to
                                      // "generate" here whenever the
                                      // original request's config didn't
                                      // already record a task — silently
                                      // pre-selecting the wrong task instead
                                      // of forcing the admin to actually
                                      // confirm it for this specific model.
                                      setDevopsModalTask(opConfig?.task || "");
                                      setDevopsModalTaskFieldForceVisible(false);
                                      setDevopsModalDiscoveryState({ loading: false, evidenceSummary: [], ambiguous: null });
                                      if ((op.runtimeTarget || "vllm") === "vllm") {
                                        void runDevopsModalDiscovery(op.sourceModelId, opConfig?.task || "");
                                      }
                                      setDevopsModalGpuConfig(gpuProfileOptions.some((opt) => opt.value === op.gpuConfig) ? op.gpuConfig! : gpuProfileOptions[0]!.value);
                                      setDevopsModalTensorParallel(
                                        [1, 2, 4, 8].includes(opConfig?.tensorParallelSize ?? 1) ? (opConfig?.tensorParallelSize ?? 1) : 1
                                      );
                                      setDevopsModalContextLength(
                                        [4096, 8192, 16384, 32768].includes(opConfig?.contextLength ?? 8192)
                                          ? (opConfig?.contextLength ?? 8192)
                                          : 8192
                                      );
                                      setDevopsModalQuantization(
                                        Object.entries(DEVOPS_QUANTIZATION_VLLM_VALUE).find(
                                          ([, cliValue]) => cliValue === op.quantization
                                        )?.[0] || "None (FP16/BF16)"
                                      );
                                      setDevopsModalMinClearance("SECRET");
                                      setDevopsModalAccessScope(((op as { accessScope?: "RESTRICTED" | "PUBLIC" }).accessScope) ?? "RESTRICTED");
                                      setDevopsModalEndpointUrl("");
                                      setDevopsModalProviderModelId("");
                                      setDevopsModalApiKey("");
                                      setDevopsDeployError(null);
                                    }}
                                  >
                                    Deploy
                                  </GovButton>
                                </td>
                              </tr>
                              {expandedQueueOpId === op.id && (
                                <tr>
                                  <td colSpan={7} className="gov-table__nested">
                                    <div className="gov-nested">
                                    {/* Same fields the Model Factory request form itself
                                        collects, plus the requested/approved identity chain —
                                        which operationType-specific fields show mirrors the
                                        deploy modal's own "Request Details" section above.
                                        Flexbox, not a fixed-column grid — a grid with more
                                        column tracks than items leaves the unused tracks
                                        empty instead of letting the real items stretch to
                                        fill the row, which is exactly what happened with only
                                        2-3 fields (e.g. a plain DOWNLOAD request). flex-grow
                                        lets each item actually claim the leftover width. */}
                                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "18px 40px", padding: "6px 4px 4px" }}>
                                      <div style={{ flex: "1 1 160px" }}>
                                        <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Operation Type</div>
                                        <GovPill tone="neutral">{op.operationType}</GovPill>
                                      </div>
                                      <div style={{ flex: "1 1 160px" }}>
                                        <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>License</div>
                                        <div>{op.licenseId}</div>
                                      </div>
                                      {op.sourceRevision && (
                                        <div style={{ flex: "1 1 160px" }}>
                                          <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Source Revision</div>
                                          <div style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.8rem" }}>{op.sourceRevision}</div>
                                        </div>
                                      )}
                                      {op.config && Object.keys(op.config).length > 0 && (
                                        <div style={{ flex: "2 1 240px" }}>
                                          <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Builder Config</div>
                                          <div style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.75rem", wordBreak: "break-all" }}>{JSON.stringify(op.config)}</div>
                                        </div>
                                      )}
                                      {op.operationType === "DOWNLOAD" && op.pullSource && (
                                        <div style={{ flex: "1 1 160px" }}>
                                          <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Pull Source</div>
                                          <div>{op.pullSource}</div>
                                        </div>
                                      )}
                                      {op.operationType === "FINE_TUNE" && (
                                        <>
                                          <div style={{ flex: "1 1 160px" }}>
                                            <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Fine-tune Method</div>
                                            <div>{op.fineTuneMethod || "Not specified"}</div>
                                          </div>
                                          <div style={{ flex: "2 1 240px" }}>
                                            <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Dataset</div>
                                            <div style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.8rem", wordBreak: "break-all" }}>{op.datasetRef || "Not specified"}</div>
                                          </div>
                                        </>
                                      )}
                                      {op.operationType === "QUANTIZE" && (
                                        <div style={{ flex: "1 1 160px" }}>
                                          <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Quantization Method</div>
                                          <div>{op.quantization || "Not specified"}</div>
                                        </div>
                                      )}
                                      {op.requirements && (
                                        <div style={{ flex: "3 1 320px" }}>
                                          <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Requirements</div>
                                          <div style={{ fontSize: "0.85rem" }}>{op.requirements}</div>
                                        </div>
                                      )}
                                      <div style={{ flex: "1 1 160px" }}>
                                        <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Requested By</div>
                                        <div>{op.requestedByName || op.requestedBy}</div>
                                        <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "2px" }}>{new Date(op.createdAt).toLocaleString()}</div>
                                      </div>
                                      <div style={{ flex: "1 1 160px" }}>
                                        <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Approved By</div>
                                        <div>{op.approvedBy || "Not yet approved"}</div>
                                        {op.approvedAt && <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "2px" }}>{new Date(op.approvedAt).toLocaleString()}</div>}
                                      </div>
                                      {op.deployedBy && (
                                        <div style={{ flex: "1 1 160px" }}>
                                          <div style={{ fontSize: "0.68rem", fontWeight: 600, letterSpacing: "0.06em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: "4px" }}>Deployed By</div>
                                          <div>{op.deployedBy}</div>
                                          {op.deployedAt && <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "2px" }}>{new Date(op.deployedAt).toLocaleString()}</div>}
                                        </div>
                                      )}
                                    </div>
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          ))}
                      </tbody>
                    </GovTable>
                )}
              </div>

              {/* Deploy modal — one queued request at a time, fields adapt to
                  what that specific request actually asked for
                  (DOWNLOAD/FINE_TUNE/QUANTIZE), instead of the single
                  hardcoded vLLM deploy this button used to fire instantly. */}
              {devopsDeployModalOp && (
                <div className="modal-overlay" onClick={() => setDevopsDeployModalOp(null)}>
                  <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: "600px" }}>
                    <div className="modal-header">
                      <h2 className="panel__title" style={{ margin: 0 }}>
                        Deploy — {devopsDeployModalOp.targetModelId}
                        <span className="badge badge--neutral" style={{ marginLeft: "8px" }}>
                          {devopsDeployModalOp.operationType}
                        </span>
                      </h2>
                      <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setDevopsDeployModalOp(null)}>
                        ✕
                      </button>
                    </div>
                    <p className="panel__subtitle">
                      Requested by {devopsDeployModalOp.requestedByName || devopsDeployModalOp.requestedBy}, approved by{" "}
                      {devopsDeployModalOp.approvedBy || "Platform Admin"}. Choose where this deploys and finish activation.
                    </p>

                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (
                          (devopsModalRuntimeTarget === "external_openai" || devopsModalRuntimeTarget === "external_anthropic") &&
                          !devopsModalEndpointUrl.trim()
                        ) {
                          setDevopsDeployError("Endpoint URL is required for an External API Wrapper deployment.");
                          return;
                        }
                        if ((devopsModalRuntimeTarget === "vllm" || devopsModalRuntimeTarget === "external_openai") && !devopsModalTask) {
                          setDevopsDeployError("Model Task is required — choose Text Generation or Text Embedding before deploying.");
                          setDevopsModalTaskFieldForceVisible(true);
                          return;
                        }
                        try {
                          setDevopsModalBusy(true);
                          setDevopsDeployError(null);
                          setDevopsDeploySuccessMessage(null);
                          const deployResponse = await deployModelBuildRequest(devopsDeployModalOp.id, {
                            runtimeTarget: devopsModalRuntimeTarget,
                            // Previously hardcoded to "generate" for every
                            // non-vllm target, including external_openai —
                            // meaning an Azure/OpenAI-compatible embedding
                            // deployment had no way to actually register as
                            // task=embed at all, regardless of what an
                            // admin intended. Real, confirmed-live cause of
                            // a mis-tagged embedding model failing every
                            // fairness/hallucination probe against it.
                            task: (devopsModalRuntimeTarget === "vllm" || devopsModalRuntimeTarget === "external_openai") && devopsModalTask ? devopsModalTask : "generate",
                            ...(devopsModalRuntimeTarget === "triton" ? { tritonBackend: devopsModalTritonBackend } : {}),
                            gpuConfig: devopsModalGpuConfig,
                            tensorParallelSize: devopsModalTensorParallel,
                            contextLength: devopsModalContextLength,
                            quantization: DEVOPS_QUANTIZATION_VLLM_VALUE[devopsModalQuantization],
                            minClearance: devopsModalMinClearance,
                            accessScope: devopsModalAccessScope,
                            ...(devopsModalEndpointUrl.trim() ? { endpointUrl: devopsModalEndpointUrl.trim() } : {}),
                            ...(devopsModalProviderModelId.trim() ? { providerModelId: devopsModalProviderModelId.trim() } : {}),
                            ...(devopsModalApiKey.trim() ? { apiKey: devopsModalApiKey.trim() } : {})
                          });
                          setDevopsDeploySuccessMessage(
                            `Model ${devopsDeployModalOp.targetModelId} deployed to ${devopsModalRuntimeTarget === "external_openai" || devopsModalRuntimeTarget === "external_anthropic" ? "an external API endpoint" : devopsModalRuntimeTarget.toUpperCase()} and registered in the catalog.`
                          );
                          // A "successful" deploy can still leave the model
                          // unusable if the OPA/gateway catalog push failed
                          // (e.g. gateway not ready yet right after a fresh
                          // deploy) — same reasoning as the LLM Provider
                          // Profile / model save flows' gatewaySync check
                          // above, now applied here too.
                          if (deployResponse.warnings && deployResponse.warnings.length > 0) {
                            showToast(
                              `Deployed, but not yet usable: ${deployResponse.warnings.join(" ")}`,
                              "error"
                            );
                          }
                          const deployedModelId = devopsDeployModalOp.targetModelId;
                          setDevopsDeployModalOp(null);
                          // Targeted refresh, not the full loadData() — a
                          // deploy only changes the model catalog and the
                          // build-request queue, not any of loadData's
                          // other seven data sources. See
                          // refreshCatalogAndBuildRequests's own comment;
                          // this is also what was gating the validation
                          // loader modal below from appearing promptly.
                          await refreshCatalogAndBuildRequests();
                          // The API starts the post-deploy assessment itself;
                          // this only says where its result appears.
                          notePostDeployAssessment(deployedModelId);
                        } catch (err) {
                          setDevopsDeployError(err instanceof Error ? err.message : "Failed to deploy model.");
                        } finally {
                          setDevopsModalBusy(false);
                        }
                      }}
                    >
                      {/* Read-only context — what THIS request actually asked for, per operationType */}
                      <div className="form-section">
                        <h3 className="form-section-title">Request Details</h3>
                        <div className="form-section-fields" style={{ fontSize: "0.85rem", color: "var(--text-secondary)" }}>
                          <div>
                            <strong>Source:</strong>{" "}
                            <span style={{ fontFamily: "var(--font-family-mono)" }}>{devopsDeployModalOp.sourceModelId}</span>
                            {devopsDeployModalOp.operationType === "DOWNLOAD" && devopsDeployModalOp.pullSource && (
                              <> via {devopsDeployModalOp.pullSource}</>
                            )}
                          </div>
                          <div><strong>License:</strong> {devopsDeployModalOp.licenseId}</div>
                          {devopsDeployModalOp.sourceRevision && (
                            <div><strong>Source revision:</strong> <span style={{ fontFamily: "var(--font-family-mono)" }}>{devopsDeployModalOp.sourceRevision}</span></div>
                          )}
                          {devopsDeployModalOp.operationType === "FINE_TUNE" && (
                            <>
                              <div><strong>Fine-tune method:</strong> {devopsDeployModalOp.fineTuneMethod || "Not specified"}</div>
                              <div><strong>Dataset:</strong> <span style={{ fontFamily: "var(--font-family-mono)" }}>{devopsDeployModalOp.datasetRef || "Not specified"}</span></div>
                            </>
                          )}
                          {devopsDeployModalOp.operationType === "QUANTIZE" && (
                            <div><strong>Quantization method:</strong> {devopsDeployModalOp.quantization || "Not specified"}</div>
                          )}
                          {devopsDeployModalOp.requirements && (
                            <div><strong>Requirements:</strong> {devopsDeployModalOp.requirements}</div>
                          )}
                          {devopsDeployModalOp.config && Object.keys(devopsDeployModalOp.config).length > 0 && (
                            <div><strong>Builder config:</strong> <span style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.8rem" }}>{JSON.stringify(devopsDeployModalOp.config)}</span></div>
                          )}
                        </div>
                      </div>

                      <div className="form-section">
                        <h3 className="form-section-title">Deployment Target</h3>
                        <div className="form-section-fields">
                          <div className="form-group">
                            <label className="form-label">Runtime Target</label>
                            <select
                              className="form-select"
                              value={devopsModalRuntimeTarget}
                              onChange={(e) => {
                                const nextTarget = e.target.value as typeof devopsModalRuntimeTarget;
                                setDevopsModalRuntimeTarget(nextTarget);
                                if (nextTarget === "vllm" && devopsDeployModalOp) {
                                  void runDevopsModalDiscovery(devopsDeployModalOp.sourceModelId, devopsModalTask);
                                }
                              }}
                            >
                              <option value="vllm">vLLM Inference Engine Runner</option>
                              <option value="triton">Triton Inference Server</option>
                              <option value="ollama">Ollama Runtime</option>
                              <option value="external_openai">External API Wrapper (Azure Foundry / Bedrock / GPT)</option>
                              <option value="external_anthropic">External API Wrapper (Claude — Anthropic Messages API)</option>
                            </select>
                          </div>

                          {(devopsModalRuntimeTarget === "vllm" || devopsModalRuntimeTarget === "external_openai") && devopsModalTaskFieldVisible && (
                            <div className="form-group">
                              <label className="form-label">Model Task *</label>
                              <select
                                className="form-select"
                                required
                                value={devopsModalTask}
                                onChange={(e) => setDevopsModalTask(e.target.value as "generate" | "embed" | "detect" | "transcribe" | "")}
                              >
                                <option value="" disabled>
                                  Select a task…
                                </option>
                                <option value="generate">Text Generation (Chat / Completions)</option>
                                <option value="embed">
                                  {devopsModalRuntimeTarget === "vllm" ? "Text Embedding (vLLM --task embed)" : "Text Embedding (POST /embeddings)"}
                                </option>
                              </select>
                              {!devopsModalTask && (
                                <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-danger, #f87171)" }}>
                                  Required — choosing wrong (or leaving this at a silent default) is how a real embedding model previously got deployed and governed as a chat model.
                                </div>
                              )}
                              {devopsModalRuntimeTarget === "vllm" && devopsModalDiscoveryState.loading && (
                                <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-secondary, #94a3b8)" }}>
                                  {devopsRuntimeTarget === "ollama" ? "Checking Ollama…" : "Checking Hugging Face metadata…"}
                                </div>
                              )}
                              {devopsModalRuntimeTarget === "vllm" && devopsModalDiscoveryState.result && (
                                <CapabilityDiscoverySummary result={devopsModalDiscoveryState.result} />
                              )}
                              {devopsModalRuntimeTarget === "vllm" && devopsModalDiscoveryState.ambiguous && (
                                <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-secondary, #94a3b8)" }}>
                                  {devopsRuntimeTarget === "ollama"
                            ? "Could not read this model from Ollama or its registry — please choose manually."
                            : "Could not auto-detect the task from this repo's Hugging Face metadata — please choose manually."}
                                </div>
                              )}
                            </div>
                          )}

                          {devopsModalRuntimeTarget === "external_openai" || devopsModalRuntimeTarget === "external_anthropic" ? (
                            <>
                              <div className="form-group">
                                <LabelWithHelp
                                  label="Endpoint URL"
                                  tooltip={
                                    devopsModalRuntimeTarget === "external_anthropic"
                                      ? "The Claude deployment's inference endpoint — e.g. an Azure AI Foundry serverless (MaaS) Claude deployment's URL. This is Anthropic's own Messages API wire format, not an OpenAI-compatible one — do not point this at an Azure OpenAI-style /chat/completions URL. This platform doesn't provision the deployment itself; provision it with the provider first, then paste the resulting URL here."
                                      : "The provider's real chat-completions endpoint — e.g. an Azure AI Foundry deployment's URL, or any other OpenAI-compatible proxy in front of the actual model. This platform doesn't provision the deployment itself; provision it with the provider first, then paste the resulting URL here."
                                  }
                                />
                                <input
                                  type="text"
                                  className="form-input"
                                  placeholder="e.g. https://example-ai.services.ai.azure.com/openai/deployments/phi-4/chat/completions?api-version=2024-10-21"
                                  value={devopsModalEndpointUrl}
                                  onChange={(e) => setDevopsModalEndpointUrl(e.target.value)}
                                />
                              </div>
                              <div className="form-group">
                                <label className="form-label">Provider Model ID (optional)</label>
                                <input
                                  type="text"
                                  className="form-input"
                                  placeholder={`Defaults to ${devopsDeployModalOp.sourceModelId}`}
                                  value={devopsModalProviderModelId}
                                  onChange={(e) => setDevopsModalProviderModelId(e.target.value)}
                                />
                              </div>
                              <div className="form-group">
                                <LabelWithHelp
                                  label="API Key (optional)"
                                  tooltip={
                                    devopsModalRuntimeTarget === "external_anthropic"
                                      ? "Credential sent as the endpoint's x-api-key header (Anthropic's own auth scheme, not Bearer or Azure's api-key header). Leave blank for endpoints that don't require one, or when re-deploying to keep whatever key is already stored."
                                      : "Credential sent as the endpoint's api-key header — required for Azure AI Foundry/Azure OpenAI deployments, which reject calls with no key. Leave blank for endpoints that don't require one, or when re-deploying to keep whatever key is already stored."
                                  }
                                />
                                <input
                                  type="password"
                                  autoComplete="new-password"
                                  className="form-input"
                                  placeholder="e.g. Azure AI Foundry deployment key"
                                  value={devopsModalApiKey}
                                  onChange={(e) => setDevopsModalApiKey(e.target.value)}
                                />
                              </div>
                            </>
                          ) : (
                            <>
                              <div className="form-group">
                                <label className="form-label">Endpoint URL Override (optional)</label>
                                <input
                                  type="text"
                                  className="form-input"
                                  placeholder={
                                    devopsModalRuntimeTarget === "vllm"
                                      ? "http://federis-vllm.inference-services.svc.cluster.local:8000/v1"
                                      : devopsModalRuntimeTarget === "triton"
                                      ? "http://triton-model-<slug>.inference-services.svc.cluster.local:8000/v2/models/<modelId>"
                                      : "http://localhost:11434"
                                  }
                                  value={devopsModalEndpointUrl}
                                  onChange={(e) => setDevopsModalEndpointUrl(e.target.value)}
                                />
                              </div>
                              {devopsModalRuntimeTarget === "ollama" && (
                                <div className="form-group">
                                  <LabelWithHelp
                                    label="Ollama Model Name (optional)"
                                    tooltip="The tag Ollama serves this model under, e.g. gemma4:e2b for a Hugging Face Gemma request. Pulled into Ollama if it isn't there. The requested source id stays on the record as the model's provenance."
                                  />
                                  <input
                                    type="text"
                                    className="form-input"
                                    placeholder={`Defaults to ${devopsDeployModalOp.sourceModelId}`}
                                    value={devopsModalProviderModelId}
                                    onChange={(e) => setDevopsModalProviderModelId(e.target.value)}
                                  />
                                </div>
                              )}
                              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                                <div className="form-group" style={{ marginBottom: 0 }}>
                                  <label className="form-label">GPU Hardware Profile</label>
                                  <select
                                    className="form-select"
                                    value={devopsModalGpuConfig}
                                    onChange={(e) => setDevopsModalGpuConfig(e.target.value)}
                                  >
                                    {gpuProfileOptions.length === 1 && <option value="" disabled>No GPU configured</option>}
                                    {gpuProfileOptions.map((opt) => (
                                      <option key={opt.value} value={opt.value}>
                                        {opt.label}
                                      </option>
                                    ))}
                                  </select>
                                  {gpuInventoryStatus !== "loading" && gpuProfileOptions.length === 1 && (
                    <span style={{ display: "block", fontSize: "0.72rem", color: "var(--text-muted)", marginTop: "4px" }}>
                      {gpuInventoryStatus === "unavailable" ? "No GPU configured — the GPU inventory couldn't be read. Only CPU is offered." : "No GPU configured on this cluster. Only CPU is available."}
                    </span>
                  )}
                                </div>
                                <div className="form-group" style={{ marginBottom: 0 }}>
                                  <label className="form-label">Tensor Parallelism (TP)</label>
                                  <select
                                    className="form-select"
                                    value={devopsModalTensorParallel}
                                    onChange={(e) => setDevopsModalTensorParallel(Number(e.target.value))}
                                  >
                                    <option value={1}>TP=1 (Single GPU)</option>
                                    <option value={2}>TP=2 (2 GPUs)</option>
                                    <option value={4}>TP=4 (4 GPUs)</option>
                                    <option value={8}>TP=8 (8 GPUs)</option>
                                  </select>
                                </div>
                              </div>
                              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                                <div className="form-group" style={{ marginBottom: 0 }}>
                                  <label className="form-label">Max Context Length</label>
                                  <select
                                    className="form-select"
                                    value={devopsModalContextLength}
                                    onChange={(e) => setDevopsModalContextLength(Number(e.target.value))}
                                  >
                                    <option value={4096}>4,096 tokens</option>
                                    <option value={8192}>8,192 tokens</option>
                                    <option value={16384}>16,384 tokens</option>
                                    <option value={32768}>32,768 tokens</option>
                                  </select>
                                </div>
                                <div className="form-group" style={{ marginBottom: 0 }}>
                                  <label className="form-label">Quantization</label>
                                  <select
                                    className="form-select"
                                    value={devopsModalQuantization}
                                    onChange={(e) => setDevopsModalQuantization(e.target.value)}
                                  >
                                    <option value="None (FP16/BF16)">None (Full FP16 / BF16)</option>
                                    <option value="AWQ (4-bit)">AWQ 4-Bit</option>
                                    <option value="GPTQ (4-bit)">GPTQ 4-Bit</option>
                                    <option value="FP8">FP8 Tensor Core</option>
                                  </select>
                                </div>
                              </div>
                            </>
                          )}

                          <div className="form-group" style={{ marginBottom: 0 }}>
                            <label className="form-label">Min Classification Clearance</label>
                            <select
                              className="form-select"
                              value={devopsModalMinClearance}
                              onChange={(e) => setDevopsModalMinClearance(e.target.value as Classification)}
                            >
                              <option value="PUBLIC">PUBLIC</option>
                              <option value="CONFIDENTIAL">CONFIDENTIAL</option>
                              <option value="SECRET">SECRET</option>
                              <option value="TOP_SECRET">TOP_SECRET</option>
                            </select>
                          </div>

                          <div className="form-group" style={{ marginBottom: 0 }}>
                            <LabelWithHelp label="Access Scope" tooltip="RESTRICTED (default): grant to specific users manually. PUBLIC: granted to every user in the tenant automatically, including anyone who joins later." />
                            <select
                              className="form-select"
                              value={devopsModalAccessScope}
                              onChange={(e) => setDevopsModalAccessScope(e.target.value as "RESTRICTED" | "PUBLIC")}
                            >
                              <option value="RESTRICTED">RESTRICTED — manual grant</option>
                              <option value="PUBLIC">PUBLIC — grant to all automatically</option>
                            </select>
                          </div>
                        </div>
                      </div>

                      {devopsDeployError && (
                        <div className="alert alert--danger" style={{ marginBottom: "12px" }}>✕ {devopsDeployError}</div>
                      )}

                      <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "16px" }}>
                        <button type="button" className="btn btn--secondary" onClick={() => setDevopsDeployModalOp(null)}>
                          Cancel
                        </button>
                        <button type="submit" className="btn btn--primary" disabled={devopsModalBusy}>
                          {devopsModalBusy ? "Deploying..." : "Deploy"}
                        </button>
                      </div>
                    </form>
                  </div>
                </div>
              )}

              {postDeployAssessmentModelId && (
                <GovernanceModal title="Assessment started" subtitle={postDeployAssessmentModelId} onClose={() => setPostDeployAssessmentModelId(null)}>
                  <p className="panel__subtitle">
                    Assessment started automatically with the organisation&apos;s default dataset; results appear in the model&apos;s governance history.
                  </p>
                  <p className="panel__subtitle">
                    Fairness and hallucination results are information for the organisation&apos;s decision; they block only where the approved framework says so.
                  </p>
                  <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "12px" }}>
                    <button type="button" className="btn btn--primary" onClick={() => setPostDeployAssessmentModelId(null)}>
                      OK
                    </button>
                  </div>
                </GovernanceModal>
              )}

              {/* Pull & deploy queue-tracking modal — same shape as the
                  post-deploy assessment notice above: the deploy was
                  already queued server-side by the time this shows (see
                  the form's onSubmit below), so "choice" here is only
                  whether to keep watching or step away, not whether to
                  start it. */}
              {devopsDeployOperationId && devopsDeployModalMode === "choice" && (() => {
                const op = devopsBuildRequests.find((o) => o.id === devopsDeployOperationId);
                return (
                  <div className="modal-overlay">
                    <div className="modal-content" style={{ maxWidth: "460px" }}>
                      <div className="modal-header">
                        <h2 className="panel__title" style={{ margin: 0 }}>Deploy Queued</h2>
                      </div>
                      <p className="panel__subtitle">
                        {op?.targetModelId ?? "The model"} is queued for pull &amp; deploy. A real Hugging Face pull plus cluster readiness check can take several minutes.
                      </p>
                      <div style={{ display: "flex", flexDirection: "column", gap: "10px", margin: "16px 0" }}>
                        <button type="button" className="btn btn--primary" onClick={() => setDevopsDeployModalMode("watching")}>
                          Stay and watch until it completes
                        </button>
                        <button type="button" className="btn btn--secondary" onClick={() => setDevopsDeployModalMode(null)}>
                          Continue working — notify me when it's done
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {devopsDeployOperationId && (devopsDeployModalMode === "watching" || devopsDeployModalMode === "done") && (() => {
                const op = devopsBuildRequests.find((o) => o.id === devopsDeployOperationId);
                const status = op?.status ?? "DEPLOYING";
                const inProgress = status === "DEPLOYING" || status === "QUEUED" || status === "RUNNING";
                return (
                  <div className="modal-overlay">
                    <div className="modal-content" style={{ maxWidth: "460px" }}>
                      <div className="modal-header">
                        <h2 className="panel__title" style={{ margin: 0 }}>
                          Pull &amp; Deploy — {op?.targetModelId ?? devopsDeployOperationId}
                        </h2>
                        {devopsDeployModalMode === "done" && (
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            style={{ padding: "4px 10px" }}
                            onClick={() => {
                              setDevopsDeployOperationId(null);
                              setDevopsDeployModalMode(null);
                              if (status === "SUCCEEDED" && op) notePostDeployAssessment(op.targetModelId);
                            }}
                          >
                            ✕
                          </button>
                        )}
                      </div>
                      <p className="panel__subtitle">
                        Running in the background — this updates live via the same push stream as the rest of the build-requests queue, no need to keep this open.
                      </p>

                      <div style={{ display: "flex", alignItems: "center", gap: "10px", margin: "16px 0" }}>
                        {inProgress ? (
                          <span className="spinner" style={{ width: "16px", height: "16px", flexShrink: 0 }} />
                        ) : (
                          <span style={{ fontSize: "16px", flexShrink: 0 }}>{status === "SUCCEEDED" ? "✅" : "⚠️"}</span>
                        )}
                        <div>
                          <div style={{ fontWeight: 600, fontSize: "0.9rem" }}>
                            {inProgress
                              ? "Pulling weights and waiting for the pod to become ready…"
                              : status === "SUCCEEDED"
                                ? op?.approvedBy
                                  ? "Deployed and serving."
                                  : "Deployed — usable once a Platform Admin approves it (Model Ledger → Approve for Serving)."
                                : "Failed."}
                          </div>
                          {!inProgress && op?.deploymentEndpoint && (
                            <div style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>{op.deploymentEndpoint}</div>
                          )}
                        </div>
                      </div>

                      {status === "FAILED" && (
                        <div className="alert alert--danger" style={{ marginBottom: "12px", fontSize: "0.85rem" }}>
                          {op?.errorMessage ?? "Pull & deploy failed for an unknown reason."}
                        </div>
                      )}

                      <div style={{ display: "flex", justifyContent: "space-between", gap: "10px" }}>
                        <button
                          type="button"
                          className="btn btn--secondary"
                          onClick={() => setDevopsDeployModalMode(null)}
                        >
                          Continue in background
                        </button>
                        {devopsDeployModalMode === "done" && (
                          <button
                            type="button"
                            className="btn btn--primary"
                            onClick={() => {
                              setDevopsDeployOperationId(null);
                              setDevopsDeployModalMode(null);
                              if (status === "SUCCEEDED" && op) notePostDeployAssessment(op.targetModelId);
                            }}
                          >
                            Done
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Section 2: Direct Model Pull & Deploy Form */}
              <div className="panel panel--static" style={{ border: "1px solid var(--glass-border)" }}>
                <h3 className="panel__title" style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "4px" }}>
                  Pull & Deploy Model Weights (Hugging Face / Ollama)
                </h3>
                <p className="panel__subtitle" style={{ marginBottom: "16px" }}>
                  Pull open models into vLLM, NVIDIA Triton or Ollama, or register a hosted endpoint (OpenAI-compatible, Anthropic, NVIDIA NIM, Ray Serve, Amazon Bedrock).
                </p>

                {/* Source Selection & Quick Presets */}
                <div style={{ marginBottom: "16px", padding: "12px", background: "var(--surface-nested)", borderRadius: "8px" }}>
                  <div style={{ display: "flex", gap: "10px", alignItems: "center", marginBottom: "10px" }}>
                    <span style={{ fontSize: "0.85rem", fontWeight: 700, color: "var(--text-secondary)" }}>Model Registry:</span>
                    <button
                      type="button"
                      className={`btn btn--sm ${devopsPullSource === "huggingface" ? "btn--primary" : "btn--secondary"}`}
                      onClick={() => {
                        setDevopsPullSource("huggingface");
                        // Ollama serves Ollama models only.
                        if (devopsRuntimeTarget === "ollama") setDevopsRuntimeTarget("vllm");
                      }}
                    >
                      Hugging Face Hub
                    </button>
                    <button
                      type="button"
                      className={`btn btn--sm ${devopsPullSource === "ollama" ? "btn--primary" : "btn--secondary"}`}
                      onClick={() => {
                        setDevopsPullSource("ollama");
                        setDevopsRuntimeTarget("ollama");
                      }}
                    >
                      Ollama Model Hub
                    </button>
                    <button
                      type="button"
                      className={`btn btn--sm ${devopsPullSource === "custom" ? "btn--primary" : "btn--secondary"}`}
                      onClick={() => {
                        setDevopsPullSource("custom");
                        if (!hostedRuntime(devopsRuntimeTarget)) setDevopsRuntimeTarget("external_openai");
                      }}
                    >
                      Hosted Endpoint
                    </button>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    {devopsPullSource === "custom" ? (
                      <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                        Register a model that's already served elsewhere — its endpoint is checked before it's added to the catalog.
                      </span>
                    ) : <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>Quick Presets:</span>}
                    {devopsPullSource === "custom" ? null : devopsPullSource === "huggingface" ? (
                      <>
                        {HF_MODEL_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            className="btn btn--secondary btn--sm"
                            style={{ fontSize: "0.75rem", padding: "3px 8px" }}
                            onClick={() => {
                              setDevopsSourceModelId(preset.id);
                              setDevopsTargetModelId(preset.target);
                              setDevopsLicenseId(preset.lic);
                              void runDevopsDiscovery(preset.id);
                            }}
                          >
                            + {preset.target}
                          </button>
                        ))}
                      </>
                    ) : (
                      <>
                        {[
                          { id: "llama3:8b", target: "llama3-ollama", lic: "Apache-2.0" },
                          { id: "mistral:7b", target: "mistral-ollama", lic: "Apache-2.0" },
                          { id: "qwen2.5:7b", target: "qwen-ollama", lic: "Apache-2.0" },
                          { id: "deepseek-r1:8b", target: "deepseek-ollama", lic: "MIT" },
                          { id: "nomic-embed-text", target: "nomic-embed", lic: "Apache-2.0" }
                        ].map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            className="btn btn--secondary btn--sm"
                            style={{ fontSize: "0.75rem", padding: "3px 8px" }}
                            onClick={() => {
                              setDevopsSourceModelId(preset.id);
                              setDevopsTargetModelId(preset.target);
                              setDevopsLicenseId(preset.lic);
                              setDevopsRuntimeTarget("ollama");
                              void runDevopsDiscovery(preset.id);
                            }}
                          >
                            + {preset.id}
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                </div>

                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (!devopsSourceModelId.trim() || !devopsTargetModelId.trim()) {
                      setDevopsDeployError("Source model id and target catalog id are required.");
                      return;
                    }
                    const hosted = hostedRuntime(devopsRuntimeTarget);
                    if (hosted?.endpoint && !devopsEndpointOverride.trim()) {
                      setDevopsDeployError(`Endpoint URL is required for ${hosted.label}.`);
                      return;
                    }
                    if ((devopsRuntimeTarget === "vllm" || devopsRuntimeTarget === "ollama") && !devopsModelTask) {
                      setDevopsDeployError("Model Task is required — choose Text Generation or Text Embedding before deploying.");
                      setDevopsTaskFieldForceVisible(true);
                      return;
                    }
                    try {
                      setDevopsPullingBusy(true);
                      setDevopsDeployError(null);
                      setDevopsDeploySuccessMessage(null);
                      const response = await pullAndDeployModel({
                        sourceModelId: devopsSourceModelId.trim(),
                        targetModelId: normalizeCatalogModelId(devopsTargetModelId),
                        requestedVersion: devopsRequestedVersion.trim() || "1.0.0",
                        licenseId: devopsLicenseId.trim() || "Apache-2.0",
                        pullSource: devopsPullSource,
                        runtimeTarget: devopsRuntimeTarget,
                        task: (devopsRuntimeTarget === "vllm" || devopsRuntimeTarget === "ollama") && devopsModelTask ? devopsModelTask : "generate",
                        ...(hosted?.apiKey && devopsEndpointApiKey.trim() ? { apiKey: devopsEndpointApiKey.trim() } : {}),
                        ...(devopsRuntimeTarget === "triton" ? { tritonBackend: devopsTritonBackend } : {}),
                        ...(devopsImageInput &&
                        (devopsRuntimeTarget === "vllm" || devopsRuntimeTarget === "ollama" || Boolean(hosted) || (devopsRuntimeTarget === "triton" && devopsTritonBackend === "vllm"))
                          ? { inputModalities: ["text", "image"] as Array<"text" | "image"> }
                          : {}),
                        ...(hosted
                          ? {}
                          : {
                              gpuConfig: devopsGpuConfig,
                              tensorParallelSize: devopsTensorParallel,
                              quantization: DEVOPS_QUANTIZATION_VLLM_VALUE[devopsQuantization]
                            }),
                        contextLength: devopsContextLength,
                        minClearance: devopsMinClearance,
                        accessScope: devopsAccessScope,
                        ...(devopsEndpointOverride.trim() ? { endpointUrl: devopsEndpointOverride.trim() } : {})
                      });
                      // The server now queues this (real HF pulls + cluster
                      // readiness waits can take minutes) and returns
                      // immediately with a DEPLOYING operation — this
                      // isn't "deployed" yet, just accepted. Offer a
                      // stay-and-watch/continue-in-background choice, tracked via the
                      // devopsBuildRequests effect above rather than
                      // awaiting completion here.
                      setDevopsSourceModelId("");
                      setDevopsTargetModelId("");
                      setDevopsEndpointOverride("");
                      setDevopsEndpointApiKey("");
                      setDevopsImageInput(false);
                      setDevopsImageInputTouched(false);
                      setDevopsTritonBackendTouched(false);
                      setDevopsLicenseTouched(false);
                      setDevopsContextMax(null);
                      setDevopsDiscoveryState({ loading: false, evidenceSummary: [], ambiguous: null });
                      await refreshCatalogAndBuildRequests();
                      if (response.operation) {
                        setDevopsDeployOperationId(response.operation.id);
                        setDevopsDeployModalMode("choice");
                      }
                    } catch (err) {
                      setDevopsDeployError(err instanceof Error ? err.message : "Failed to queue pull and deploy.");
                    } finally {
                      setDevopsPullingBusy(false);
                    }
                  }}
                  style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "14px" }}
                >
                  <div className="form-group">
                    <label className="form-label">{devopsPullSource === "custom" ? "Model Name at the Provider" : "Source Model Repository / ID"}</label>
                    <input
                      type="text"
                      className="form-input"
                      required
                      value={devopsSourceModelId}
                      onChange={(e) => setDevopsSourceModelId(e.target.value)}
                      onBlur={() => { if (devopsPullSource !== "custom") void runDevopsDiscovery(); }}
                      autoComplete="off"
                      placeholder={devopsPullSource === "custom" ? hostedRuntime(devopsRuntimeTarget)?.model ?? "" : devopsPullSource === "huggingface" ? "e.g. meta-llama/Meta-Llama-3-8B-Instruct" : "e.g. llama3:8b"}
                    />
                    {devopsDiscoveryState.loading && (
                      <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-secondary, #94a3b8)" }}>
                        Checking Hugging Face metadata…
                      </div>
                    )}
                    {!devopsDiscoveryState.loading && devopsDiscoveryState.result && (
                      <CapabilityDiscoverySummary
                        result={devopsDiscoveryState.result}
                        sourceLabel={devopsRuntimeTarget === "ollama" ? "Ollama" : "Hugging Face"}
                      />
                    )}
                  </div>

                  <div className="form-group">
                    <label className="form-label">Target Catalog Model ID</label>
                    <input
                      type="text"
                      className="form-input"
                      required
                      value={devopsTargetModelId}
                      onChange={(e) => setDevopsTargetModelId(normalizeCatalogModelId(e.target.value, { typing: true }))}
                      onBlur={() => setDevopsTargetModelId((id) => normalizeCatalogModelId(id))}
                      placeholder="e.g. federis-llama-3b-finance"
                      title="Letters, digits and hyphens — other symbols become hyphens."
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">Requested Version</label>
                    <input
                      type="text"
                      className="form-input"
                      value={devopsRequestedVersion}
                      onChange={(e) => setDevopsRequestedVersion(e.target.value)}
                      placeholder="1.0.0"
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">{devopsPullSource === "custom" ? "License" : "Open-Weight License"}</label>
                    <input
                      type="text"
                      className="form-input"
                      value={devopsLicenseId}
                      onChange={(e) => {
                        setDevopsLicenseTouched(true);
                        setDevopsLicenseId(e.target.value);
                      }}
                      placeholder="Apache-2.0 / MIT / Llama-3"
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">Runtime Engine</label>
                    <select
                      className="form-select"
                      value={devopsRuntimeTarget}
                      onChange={(e) => {
                        const engine = e.target.value as DevopsRuntimeTarget;
                        setDevopsRuntimeTarget(engine);
                        // An Ollama model runs on Ollama; vLLM and Triton pull from
                        // Hugging Face; a hosted endpoint is registered as it is.
                        setDevopsPullSource(hostedRuntime(engine) ? "custom" : engine === "ollama" ? "ollama" : "huggingface");
                      }}
                    >
                      {devopsPullSource === "custom" ? (
                        HOSTED_RUNTIMES.map((runtime) => <option key={runtime.value} value={runtime.value}>{runtime.label}</option>)
                      ) : (
                        <>
                          <option value="vllm">vLLM Inference Engine (PagedAttention)</option>
                          <option value="triton">NVIDIA Triton Inference Server</option>
                          <option value="ollama">Ollama Engine</option>
                        </>
                      )}
                    </select>
                  </div>

                  {(devopsRuntimeTarget === "vllm" || devopsRuntimeTarget === "ollama") && devopsTaskFieldVisible && (
                    <div className="form-group">
                      <label className="form-label">Model Task *</label>
                      <select
                        className="form-select"
                        required
                        value={devopsModelTask}
                        onChange={(e) => setDevopsModelTask(e.target.value as "generate" | "embed" | "detect" | "transcribe" | "")}
                      >
                        <option value="" disabled>
                          Select a task…
                        </option>
                        <option value="generate">Text Generation (Chat / Completions)</option>
                        <option value="embed">Text Embedding (vLLM --task embed)</option>
                      </select>
                      {!devopsModelTask && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-danger, #f87171)" }}>
                          Required — choosing wrong (or leaving this at a silent default) is how a real embedding model previously got deployed and governed as a chat model.
                        </div>
                      )}
                      {devopsDiscoveryState.ambiguous && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-secondary, #94a3b8)" }}>
                          Could not auto-detect the task from this repo's Hugging Face metadata — please choose manually.
                        </div>
                      )}
                      {devopsModelTask === "embed" && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-secondary, #94a3b8)" }}>
                          Serves it at POST /v1/embeddings instead of chat completions. LoRA adapter attachment is disabled for this deploy.
                        </div>
                      )}
                    </div>
                  )}

                  {devopsRuntimeTarget === "triton" && (
                    <div className="form-group">
                      <label className="form-label">Triton Backend</label>
                      <select
                        className="form-select"
                        value={devopsTritonBackend}
                        onChange={(e) => {
                          setDevopsTritonBackendTouched(true);
                          setDevopsTritonBackend(e.target.value as "vllm" | "pytorch" | "pytorch_diffusion" | "owlv2" | "whisper");
                        }}
                      >
                        <option value="vllm">vLLM (PagedAttention on Triton)</option>
                        <option value="pytorch">PyTorch (Transformers — text generation)</option>
                        <option value="pytorch_diffusion">PyTorch Diffusion (image / video generation)</option>
                        <option value="owlv2">OWLv2 (open-vocabulary object detection)</option>
                        <option value="whisper">Whisper on CTranslate2 (speech-to-text)</option>
                      </select>
                      {devopsTritonBackend === "whisper" && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-secondary, #94a3b8)" }}>
                          Runs on the perception image and serves POST /v1/audio/transcriptions (WAV, FLAC, MP3, Ogg in; transcript out) — not chat. Needs a CTranslate2 conversion, e.g. Systran/faster-whisper-small.
                        </div>
                      )}
                      {devopsTritonBackend === "owlv2" && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-secondary, #94a3b8)" }}>
                          Runs on the perception image and serves POST /v1/detections (image + text labels in, labelled boxes out) — not chat. Example model: google/owlv2-base-patch16-ensemble.
                        </div>
                      )}
                      {devopsTritonBackend !== "vllm" && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-secondary, #94a3b8)" }}>
                          LoRA adapter attachment is only supported for the vLLM Triton backend.
                        </div>
                      )}
                    </div>
                  )}

                  {(devopsRuntimeTarget === "vllm" || devopsRuntimeTarget === "ollama" || Boolean(hostedRuntime(devopsRuntimeTarget)) || (devopsRuntimeTarget === "triton" && devopsTritonBackend !== "pytorch_diffusion")) && (
                    <div className="form-group">
                      <label className="form-label">Image Input (vision)</label>
                      <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "13px" }}>
                        <input
                          type="checkbox"
                          checked={devopsImageInput}
                          onChange={(e) => {
                            setDevopsImageInputTouched(true);
                            setDevopsImageInput(e.target.checked);
                          }}
                        />
                        Model accepts images in chat
                      </label>
                      {devopsImageInput && devopsRuntimeTarget === "triton" && devopsTritonBackend !== "vllm" && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-danger, #f87171)" }}>
                          Image input needs the vLLM Triton backend.
                        </div>
                      )}
                      {!devopsImageInput && devopsDiscoveryState.result?.inputModalities.includes("image") && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-secondary, #94a3b8)" }}>
                          This model can read images; it will deploy text-only unless this is ticked.
                        </div>
                      )}
                    </div>
                  )}

                  {!hostedRuntime(devopsRuntimeTarget) && <div className="form-group">
                    <label className="form-label">GPU Hardware Profile</label>
                    <select
                      className="form-select"
                      value={devopsGpuConfig}
                      onChange={(e) => setDevopsGpuConfig(e.target.value)}
                    >
                      {gpuProfileOptions.length === 1 && <option value="" disabled>No GPU configured</option>}
                      {gpuProfileOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    {gpuInventoryStatus !== "loading" && gpuProfileOptions.length === 1 && (
                    <span style={{ display: "block", fontSize: "0.72rem", color: "var(--text-muted)", marginTop: "4px" }}>
                      {gpuInventoryStatus === "unavailable" ? "No GPU configured — the GPU inventory couldn't be read. Only CPU is offered." : "No GPU configured on this cluster. Only CPU is available."}
                    </span>
                  )}
                  </div>}

                  {!hostedRuntime(devopsRuntimeTarget) && <div className="form-group">
                    <label className="form-label">Tensor Parallelism (TP)</label>
                    <select
                      className="form-select"
                      value={devopsTensorParallel}
                      onChange={(e) => setDevopsTensorParallel(Number(e.target.value))}
                    >
                      <option value={1}>TP=1 (Single GPU)</option>
                      <option value={2}>TP=2 (2 GPUs)</option>
                      <option value={4}>TP=4 (4 GPUs)</option>
                      <option value={8}>TP=8 (8 GPUs)</option>
                    </select>
                  </div>}

                  <div className="form-group">
                    <label className="form-label">Max Context Length</label>
                    <select
                      className="form-select"
                      value={devopsContextLength}
                      onChange={(e) => setDevopsContextLength(Number(e.target.value))}
                    >
                      {/* Up to what the model was trained for, when discovery read it. */}
                      {[...new Set([4096, 8192, 16384, 32768, ...(devopsContextMax ? [devopsContextMax] : [])])]
                        .filter((tokens) => devopsContextMax === null || tokens <= devopsContextMax)
                        .sort((a, b) => a - b)
                        .map((tokens) => (
                          <option key={tokens} value={tokens}>
                            {tokens.toLocaleString("en-US")} tokens{tokens === devopsContextMax ? " (model maximum)" : ""}
                          </option>
                        ))}
                    </select>
                    {devopsContextMax !== null && (
                      <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-secondary, #94a3b8)" }}>
                        The model was trained for {devopsContextMax.toLocaleString("en-US")} tokens; more context takes more memory.
                      </div>
                    )}
                  </div>

                  {!hostedRuntime(devopsRuntimeTarget) && <div className="form-group">
                    <label className="form-label">Quantization</label>
                    <select
                      className="form-select"
                      value={devopsQuantization}
                      onChange={(e) => setDevopsQuantization(e.target.value)}
                    >
                      <option value="None (FP16/BF16)">None (Full FP16 / BF16)</option>
                      <option value="AWQ (4-bit)">AWQ 4-Bit</option>
                      <option value="GPTQ (4-bit)">GPTQ 4-Bit</option>
                      <option value="FP8">FP8 Tensor Core</option>
                    </select>
                  </div>}

                  <div className="form-group">
                    <label className="form-label">Min Clearance Required</label>
                    <select
                      className="form-select"
                      value={devopsMinClearance}
                      onChange={(e) => setDevopsMinClearance(e.target.value as Classification)}
                    >
                      <option value="PUBLIC">PUBLIC</option>
                      <option value="CONFIDENTIAL">CONFIDENTIAL</option>
                      <option value="SECRET">SECRET</option>
                      <option value="TOP_SECRET">TOP_SECRET</option>
                    </select>
                  </div>

                  <div className="form-group">
                    <LabelWithHelp label="Access Scope" tooltip="RESTRICTED (default): grant to specific users manually. PUBLIC: granted to every user in the tenant automatically, including anyone who joins later." />
                    <select
                      className="form-select"
                      value={devopsAccessScope}
                      onChange={(e) => setDevopsAccessScope(e.target.value as "RESTRICTED" | "PUBLIC")}
                    >
                      <option value="RESTRICTED">RESTRICTED — manual grant</option>
                      <option value="PUBLIC">PUBLIC — grant to all automatically</option>
                    </select>
                  </div>

                  {hostedRuntime(devopsRuntimeTarget)?.apiKey && (
                    <div className="form-group">
                      <label className="form-label" htmlFor="devops-endpoint-api-key">API Key</label>
                      {/* Masked text, not type="password": a password field
                          makes the browser fill in (and offer to save) the
                          user's own login here. */}
                      <input
                        id="devops-endpoint-api-key"
                        name="endpoint-api-key"
                        type="text"
                        className="form-input"
                        autoComplete="off"
                        spellCheck={false}
                        data-1p-ignore
                        data-lpignore="true"
                        style={{ WebkitTextSecurity: "disc" } as CSSProperties}
                        value={devopsEndpointApiKey}
                        onChange={(e) => setDevopsEndpointApiKey(e.target.value)}
                        placeholder="Leave blank if the endpoint needs none"
                      />
                    </div>
                  )}

                  {hostedRuntime(devopsRuntimeTarget) ? (
                    <>
                      {hostedRuntime(devopsRuntimeTarget)?.endpoint && (
                        <div className="form-group" style={{ gridColumn: "1 / -1" }}>
                          <label className="form-label">Endpoint URL *</label>
                          <input
                            type="url"
                            className="form-input"
                            required
                            value={devopsEndpointOverride}
                            onChange={(e) => setDevopsEndpointOverride(e.target.value)}
                            placeholder={hostedRuntime(devopsRuntimeTarget)?.endpoint}
                          />
                        </div>
                      )}
                      {devopsRuntimeTarget === "bedrock" && (
                        <div style={{ gridColumn: "1 / -1", fontSize: "0.75rem", color: "var(--text-muted)" }}>
                          Called with the inference gateway's own Bedrock credentials (FEDERIS_INFERENCE_GATEWAY_BEDROCK_*) — no endpoint or key here.
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="form-group" style={{ gridColumn: "1 / -1" }}>
                      <label className="form-label">Custom Cluster Endpoint URL (Optional)</label>
                      <input
                        type="text"
                        className="form-input"
                        value={devopsEndpointOverride}
                        onChange={(e) => setDevopsEndpointOverride(e.target.value)}
                        placeholder={devopsRuntimeTarget === "vllm" ? "http://federis-vllm.inference-services.svc.cluster.local:8000/v1" : "http://triton-model-<slug>.inference-services.svc.cluster.local:8000/v2/models/<modelId>"}
                      />
                    </div>
                  )}

                  <div style={{ gridColumn: "1 / -1", display: "flex", justifyContent: "flex-end" }}>
                    <button
                      type="submit"
                      className="btn btn--primary"
                      disabled={devopsPullingBusy}
                      style={{ padding: "10px 24px", fontWeight: 800 }}
                    >
                      {devopsPullSource === "custom"
                        ? devopsPullingBusy ? "Registering..." : "Register & Deploy"
                        : devopsPullingBusy ? "Pulling Weights & Deploying..." : `Pull from ${devopsPullSource === "huggingface" ? "Hugging Face" : "Ollama"} & Deploy`}
                    </button>
                  </div>
                </form>
              </div>

              {/* Section 3: Live Model Deployments Matrix */}
              <div className="panel panel--static">
                <h3 className="panel__title" style={{ marginBottom: "4px" }}>
                  Live Active Cluster Inference Deployments
                </h3>
                <p className="panel__subtitle">
                  Currently running model instances managed by Federis AI Control Plane.
                </p>

                <div className="table-container" style={{ overflowX: "auto", border: "none" }}>
                  <table className="data-table" style={{ minWidth: "1100px" }}>
                    <thead>
                      <tr style={{ whiteSpace: "nowrap" }}>
                        <th>Catalog Model</th>
                        <th>Runtime Engine</th>
                        <th>Source Repo</th>
                        <th>Clearance</th>
                        <th>Access Scope</th>
                        <th>Cluster Endpoint</th>
                        <th>Status</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {adminOverview?.modelCatalog.models.map((m) => (
                        <tr key={m.id}>
                          <td style={{ minWidth: "200px" }}>
                            <strong style={{ wordBreak: "break-word" }}>{m.displayName}</strong>
                            {!m.displayName.startsWith(m.id) && (
                              <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", fontFamily: "var(--font-family-mono)" }}>
                                {m.id}
                              </div>
                            )}
                          </td>
                          <td style={{ minWidth: "140px" }}>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", whiteSpace: "nowrap" }}>
                            <span className="badge badge--neutral">{m.runtimeTarget}</span>
                            {m.task === "embed" && (
                              <span className="badge badge--info" title="Serves POST /v1/embeddings, not chat completions">EMBED</span>
                            )}
                            {m.inputModalities?.includes("image") && (
                              <span className="badge badge--info" title="Accepts image inputs in addition to text">IMG IN</span>
                            )}
                            {m.inputModalities?.includes("video") && (
                              <span className="badge badge--info" title="Accepts video inputs in addition to text">VID IN</span>
                            )}
                            {m.outputModalities?.includes("image") && (
                              <span className="badge badge--info" title="Generates image output">IMG OUT</span>
                            )}
                            {m.outputModalities?.includes("video") && (
                              <span className="badge badge--info" title="Generates video output">VID OUT</span>
                            )}
                            </div>
                          </td>
                          <td style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.8rem", minWidth: "180px", wordBreak: "break-word" }}>
                            {m.providerModelId}
                          </td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            <span className="badge badge--warning">{m.minClearance}</span>
                          </td>
                          <td>
                            <span
                              style={{ whiteSpace: "nowrap" }}
                              className={`badge badge--${m.accessScope === "PUBLIC" ? "info" : "neutral"}`}
                              title={
                                m.accessScope === "PUBLIC"
                                  ? "Auto-granted to every tenant user's allowed list. They still need sufficient clearance to actually query it."
                                  : "Requires a manual Model Role Assignment before any user can query it."
                              }
                            >
                              {m.accessScope === "PUBLIC" ? "Auto-Granted" : "Restricted"}
                            </span>
                          </td>
                          <td style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.75rem", color: m.endpointUrl ? "var(--accent-cyan)" : "var(--text-muted)", minWidth: "220px", wordBreak: "break-all" }}>
                            {m.endpointUrl || (m.runtimeTarget === "bedrock" ? "Amazon Bedrock (via gateway)" : "—")}
                          </td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            {(() => {
                              // The catalog's own state — approval plus MRMF lifecycle.
                              const lifecycle = m.mrmf?.lifecycleState;
                              const serving = m.status === "APPROVED" && (!lifecycle || lifecycle === "ACTIVE");
                              const label = serving ? "Active" : lifecycle && lifecycle !== "ACTIVE" ? lifecycle.replaceAll("_", " ").toLowerCase() : m.status.toLowerCase();
                              return <span className={`badge badge--${serving ? "success" : "warning"}`} style={{ textTransform: "capitalize" }}>{label}</span>;
                            })()}
                          </td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            <button type="button" className="btn btn--secondary btn--sm" onClick={() => handleEditModel(m)}>
                              Edit
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          ) : (
            <div className="page-fade" style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
              <div className="panel" style={{ background: "radial-gradient(circle at top right, var(--accent-cyan-glow), transparent 60%), var(--glass-bg)", marginBottom: 0 }}>
                <h2 className="panel__title" style={{ fontSize: "1.4rem", marginBottom: "4px" }}>India AI Mission Sovereignty Hub</h2>
                <p className="panel__subtitle" style={{ marginBottom: 0 }}>
                  Manage sovereign bare-metal clusters, download signed evidence packs validating air-gapped security, and compute token infrastructure economics.
                </p>
              </div>

              {/* Module 2: Sovereign FinOps & Compute Command Center */}
              <div className="panel" style={{ background: "rgba(11,15,25,0.9)", border: "1px solid var(--glass-border)", marginBottom: 0 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
                  <h3 className="panel__title" style={{ margin: 0, display: "flex", alignItems: "center", gap: "8px" }}>
                    🇮🇳 Sovereign FinOps & Compute Command Center
                  </h3>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    style={{ padding: "2px 8px", fontSize: "0.75rem" }}
                    onClick={() => setFinopsLogs(prev => prev.length > 0 ? [] : ["[SRE-OPS] Command Center loaded. Active monitoring ON."])}
                  >
                    {finopsLogs.length > 0 ? "Hide Logs [▲]" : "Show Logs [▼]"}
                  </button>
                </div>
                <p className="panel__subtitle">Live provider and routing posture. Monetary FinOps, GPU utilization, and egress claims require a configured metering provider.</p>

                {/* Telemetry Metrics Row */}
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "16px", marginTop: "16px" }}>
                  {/* Metric 1: Provider routing posture */}
                  <div style={{ padding: "14px", borderRadius: "8px", background: "rgba(255,255,255,0.02)", border: "1px solid var(--glass-border)" }}>
                    <span style={{ fontSize: "0.68rem", fontWeight: "bold", color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.5px" }}>Live Provider Routes</span>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: "8px" }}>
                      <strong style={{ fontSize: "1.4rem", fontFamily: "var(--font-family-mono)", color: "var(--accent-cyan)" }}>
                        {controlCenter?.providers.length ?? 0}
                      </strong>
                    </div>
                    <span style={{ fontSize: "0.65rem", color: "var(--text-muted)", display: "block", marginTop: "6px" }}>
                      From /api/control-center provider state
                    </span>
                  </div>

                  {/* Metric 2: CPI */}
                  <div style={{ padding: "14px", borderRadius: "8px", background: "rgba(255,255,255,0.02)", border: "1px solid var(--glass-border)" }}>
                    <span style={{ fontSize: "0.68rem", fontWeight: "bold", color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.5px" }}>Cost-Per-Inference (CPI)</span>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: "8px" }}>
                      <strong style={{ fontSize: "1.4rem", fontFamily: "var(--font-family-mono)", color: "var(--accent-orange)" }}>
                        Not metered
                      </strong>
                    </div>
                    <span style={{ fontSize: "0.65rem", color: "var(--text-muted)", display: "block", marginTop: "6px" }}>
                      Live FinOps provider required for audited CPI
                    </span>
                  </div>

                  {/* Metric 3: Token Egress */}
                  <div style={{ padding: "14px", borderRadius: "8px", background: "rgba(255,255,255,0.02)", border: "1px solid var(--glass-border)" }}>
                    <span style={{ fontSize: "0.68rem", fontWeight: "bold", color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.5px" }}>Daily Token Egress</span>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: "8px" }}>
                      <strong style={{ fontSize: "1.4rem", fontFamily: "var(--font-family-mono)", color: "var(--accent-orange)" }}>Not measured</strong>
                    </div>
                    <span style={{ fontSize: "0.65rem", color: "var(--text-muted)", display: "block", marginTop: "6px" }}>
                      Egress metering source is not configured
                    </span>
                  </div>
                </div>

                {/* Anomaly Detection Highlight */}
                {costAccounting.meteringConfigured && finopsAnomalyActive ? (
                  <div style={{ marginTop: "16px", padding: "12px 16px", borderRadius: "8px", background: "rgba(244, 63, 94, 0.05)", border: "1px solid rgba(244, 63, 94, 0.3)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
                      <span style={{ fontSize: "1.5rem" }}>🚨</span>
                      <div>
                        <strong style={{ color: "var(--accent-rose)", fontSize: "0.85rem", display: "block" }}>FINOPS ANOMALY DETECTED</strong>
                        <span style={{ fontSize: "0.75rem", color: "var(--text-secondary)" }}>
                          Live metering provider reported an anomaly. Review the provider record before taking action.
                        </span>
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                      <button
                        type="button"
                        className="btn btn--danger btn--sm"
                        style={{ padding: "6px 12px", fontSize: "0.75rem" }}
                        onClick={handleScaleDownIdleRuntimes}
                        disabled={scalingRuntimesActive}
                      >
                        {scalingRuntimesActive ? "Scaling down..." : "Scale Down Idle Runtimes ⚡"}
                      </button>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        style={{ padding: "6px 10px", fontSize: "0.72rem", border: "1px dashed var(--accent-orange)", color: "var(--accent-orange)" }}
                        onClick={() => {
                          setFinopsLogs(prev => [
                            ...prev,
                            `[COPILOT] ➔ Copilot checking FinOps spike...`,
                            `[COPILOT] Waiting for live metering provider evidence before recommending compute actions.`
                          ]);
                          showToast("Copilot analyzing FinOps spike.", "info");
                        }}
                      >
                        ➔ Analyze FinOps Spike
                      </button>
                    </div>
                  </div>
                ) : (
                  <div style={{ marginTop: "16px", padding: "12px 16px", borderRadius: "8px", background: "rgba(249, 115, 22, 0.04)", border: "1px solid rgba(249, 115, 22, 0.25)", display: "flex", gap: "10px", alignItems: "center" }}>
                    <span style={{ fontSize: "1.3rem", color: "var(--accent-orange)" }}>!</span>
                    <span style={{ fontSize: "0.78rem", color: "var(--text-secondary)" }}>
                      Live API telemetry is available, but FinOps metering is not configured. The UI is not claiming spend, savings, CPI, idle burn, or egress values.
                    </span>
                  </div>
                )}

                {/* Live Console Output for FinOps */}
                {finopsLogs.length > 0 && (
                  <div className="terminal" style={{ height: "110px", minHeight: "110px", marginTop: "16px" }}>
                    {finopsLogs.map((log, idx) => (
                      <div key={idx} className="terminal__line" style={{ color: log.includes("Evicting") || log.includes("recommendation") || log.includes("evict") ? "var(--accent-orange)" : "var(--accent-cyan)", fontSize: "0.72rem" }}>
                        {log}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: "20px" }} className="sovereignty-calculator-grid">
                {/* National Nodes readiness grid */}
                <div className="panel" style={{ flex: 1 }}>
                  <h3 className="panel__title" style={{ marginBottom: "16px" }}>Regional-Scale Deployment Readiness Grid</h3>
                  <p className="panel__subtitle">Regional sovereign data center nodes hosting air-gapped AI models.</p>

                  <div className="table-container">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Region</th>
                          <th>Indexed Documents</th>
                          <th>Operators</th>
                          <th>Private Routing</th>
                          <th>Audit Chain</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overviewPending ? (
                          <TableSkeleton rows={3} columns={6} label="Loading regional coverage" />
                        ) : (controlCenter?.regionalCoverage ?? []).length === 0 ? (
                          <tr>
                            <td colSpan={6} style={{ textAlign: "center", color: "var(--text-muted)", padding: "18px" }}>
                              No live regional coverage has been reported by control-center.
                            </td>
                          </tr>
                        ) : (controlCenter?.regionalCoverage ?? []).map((node, idx) => (
                          <tr key={idx}>
                            <td><strong>{node.region}</strong></td>
                            <td style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.85rem" }}>{node.documentCount.toLocaleString()}</td>
                            <td style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.85rem" }}>{node.operatorCount.toLocaleString()}</td>
                            <td>
                              <span className={`badge ${controlCenter?.deployment.privateNetworkOnly ? "badge--success" : "badge--warning"}`}>{controlCenter?.deployment.privateNetworkOnly ? "PRIVATE" : "NOT VERIFIED"}</span>
                            </td>
                            <td>
                              <span className={`badge ${controlCenter?.posture.auditIntegrityVerified ? "badge--success" : "badge--danger"}`}>{controlCenter?.posture.auditIntegrityVerified ? "VERIFIED" : "FAILED"}</span>
                            </td>
                            <td>{controlCenter?.posture.overallStatus ?? "UNKNOWN"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Evidence Packs catalog */}
                <div className="panel" style={{ width: "100%" }}>
                  <h3 className="panel__title" style={{ marginBottom: "16px" }}>Sovereign Evidence Packs</h3>
                  <p className="panel__subtitle">Download HSM-signed compliance packages for air-gapped deployment verification.</p>

                  <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                    {[
                      { title: "National mTLS Encryption Audit", desc: "Signed logs showing Istio SPIFFE security handshakes.", pack: "mTLS Audit Pack" },
                      { title: "OPA Geographic Fencing Verification", desc: "Evidence of boundary constraints preventing cross-border leakage.", pack: "Geofencing Evidence" },
                      { title: "GPU Isolation & Quotas Pack", desc: "Verifiable reports confirming hardware compartment limits.", pack: "GPU Isolation Report" }
                    ].map((pack, idx) => (
                      <div key={idx} style={{ padding: "16px", borderRadius: "8px", background: "rgba(255,255,255,0.02)", border: "1px solid var(--glass-border)", display: "flex", flexDirection: "column", gap: "12px" }}>
                        <div>
                          <strong style={{ fontSize: "0.9rem", color: "var(--text-primary)" }}>{pack.title}</strong>
                          <div style={{ fontSize: "0.75rem", color: "var(--text-secondary)", marginTop: "4px" }}>{pack.desc}</div>
                        </div>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          style={{ width: "100%" }}
                          onClick={() => handleDownloadEvidence(pack.pack)}
                        >
                          Generate & Download Evidence
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Economics Calculator */}
              <div className="panel">
                <h3 className="panel__title" style={{ marginBottom: "16px" }}>India AI Mission Sovereign Economics Calculator</h3>
                <p className="panel__subtitle">Estimate monthly operating expenditures and savings compared to public cloud APIs.</p>

                <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: "24px" }} className="sovereignty-calculator-grid">
                  <div style={{ padding: "16px", background: "#05070c", borderRadius: "8px", border: "1px solid var(--glass-border)" }}>
                    <span style={{ fontSize: "0.7rem", fontWeight: "700", color: "var(--accent-cyan)", letterSpacing: "1px", display: "block", marginBottom: "16px" }}>CALCULATOR PARAMETERS</span>

                    <div className="tco-slider-group">
                      <label style={{ fontSize: "0.75rem", display: "flex", justifyContent: "space-between", color: "var(--text-secondary)" }}>
                        <span>Monthly Volume:</span>
                        <strong style={{ color: "var(--text-primary)" }}>{tokenVolume} Million Tokens</strong>
                      </label>
                      <input
                        type="range"
                        min="10"
                        max="1000"
                        step="10"
                        value={tokenVolume}
                        onChange={(e) => setTokenVolume(parseInt(e.target.value))}
                        className="tco-slider"
                      />
                    </div>

                    <div className="tco-slider-group">
                      <label style={{ fontSize: "0.75rem", display: "flex", justifyContent: "space-between", color: "var(--text-secondary)" }}>
                        <span>Public API Cost (per 1M tokens):</span>
                        <strong style={{ color: "var(--text-primary)" }}>${publicApiCost.toFixed(2)}</strong>
                      </label>
                      <input
                        type="range"
                        min="0.5"
                        max="5.0"
                        step="0.1"
                        value={publicApiCost}
                        onChange={(e) => setPublicApiCost(parseFloat(e.target.value))}
                        className="tco-slider"
                      />
                    </div>

                    <div className="tco-slider-group">
                      <label style={{ fontSize: "0.75rem", display: "flex", justifyContent: "space-between", color: "var(--text-secondary)" }}>
                        <span>Sovereign DGX Cost (per 1M tokens):</span>
                        <strong style={{ color: "var(--text-primary)" }}>${federisCost.toFixed(2)}</strong>
                      </label>
                      <input
                        type="range"
                        min="0.05"
                        max="1.0"
                        step="0.05"
                        value={federisCost}
                        onChange={(e) => setFederisCost(parseFloat(e.target.value))}
                        className="tco-slider"
                      />
                    </div>
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                      <div style={{ padding: "16px", borderRadius: "8px", background: "rgba(244, 63, 94, 0.04)", border: "1px solid rgba(244, 63, 94, 0.2)" }}>
                        <span style={{ fontSize: "0.65rem", fontWeight: "700", color: "var(--accent-rose)", letterSpacing: "1px" }}>PUBLIC CLOUD EST. COST</span>
                        <strong style={{ display: "block", fontSize: "1.6rem", fontWeight: "800", color: "var(--text-primary)", marginTop: "6px" }}>
                          ₹ {(tokenVolume * 1000 * publicApiCost * 83).toLocaleString("en-IN", { maximumFractionDigits: 0 })}
                        </strong>
                        <span style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>INR per month</span>
                      </div>

                      <div style={{ padding: "16px", borderRadius: "8px", background: "rgba(6, 182, 212, 0.04)", border: "1px solid rgba(6, 182, 212, 0.2)" }}>
                        <span style={{ fontSize: "0.65rem", fontWeight: "700", color: "var(--accent-cyan)", letterSpacing: "1px" }}>SOVEREIGN CLUSTER COST</span>
                        <strong style={{ display: "block", fontSize: "1.6rem", fontWeight: "800", color: "var(--accent-cyan)", marginTop: "6px" }}>
                          ₹ {(tokenVolume * 1000 * federisCost * 83).toLocaleString("en-IN", { maximumFractionDigits: 0 })}
                        </strong>
                        <span style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>INR per month (amortized)</span>
                      </div>
                    </div>

                    <div style={{ padding: "16px", borderRadius: "8px", background: "rgba(16, 185, 129, 0.05)", border: "1px solid rgba(16, 185, 129, 0.25)", position: "relative" }}>
                      <span style={{ fontSize: "0.65rem", fontWeight: "700", color: "var(--accent-emerald)", letterSpacing: "1px" }}>NET MONTHLY SAVING FOR AI MISSION</span>
                      <strong style={{ display: "block", fontSize: "2rem", fontWeight: "800", color: "var(--accent-emerald)", marginTop: "6px" }}>
                        ₹ {((tokenVolume * 1000 * (publicApiCost - federisCost)) * 83).toLocaleString("en-IN", { maximumFractionDigits: 0 })}
                      </strong>
                      <span style={{ fontSize: "0.75rem", color: "var(--text-secondary)" }}>INR saved while keeping 100% data sovereignty within national borders.</span>
                    </div>
                  </div>
                </div>

                <div style={{ marginTop: "16px", padding: "12px 16px", borderRadius: "8px", background: "rgba(6, 182, 212, 0.03)", border: "1px solid rgba(6, 182, 212, 0.15)", display: "flex", gap: "12px", alignItems: "flex-start" }}>
                  <span style={{ fontSize: "1.2rem" }}>💡</span>
                  <div style={{ fontSize: "0.75rem", lineHeight: "1.5" }}>
                    <strong style={{ color: "var(--text-primary)", display: "block", marginBottom: "2px" }}>India AI Mission Economics Rationale</strong>
                    <p style={{ color: "var(--text-secondary)", margin: 0 }}>
                      By deploying open-weight models on the <strong>National Bare-Metal GPU pool</strong>, the Government avoids egress bandwidth billing, foreign exchange inflation, and API pricing escalations, achieving complete infrastructure self-reliance.
                    </p>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {view === "api-keys" && (
        <div>
          <div className="panel" style={{ marginBottom: "24px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px" }}>
            <div>
              <h2 className="panel__title" style={{ marginBottom: "2px" }}><SectionHelp title="Platform Gateway API Credentials" tooltip="API keys that authorise external applications and users to call the Federis AI gateway. Each key has a scope, expiry, and usage quota." /></h2>
              <p className="panel__subtitle" style={{ marginBottom: 0 }}>Provision and manage application client authentication keys for programmatic query ingestion.</p>
            </div>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => {
                setProvisionedKeyResult(null);
                setShowKeyModal(true);
              }}
            >
              🔑 Provision API Key
            </button>
          </div>

          <div className="panel">
            <h3 className="panel__title" style={{ marginBottom: "16px" }}><SectionHelp title="Active Application Access Keys" tooltip="Currently valid API keys. Expired or revoked keys are automatically rejected. Keys with WARNING status are within 14 days of expiry." /></h3>

            <div className="table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Key Name / Label</th>
                    <th>Application ID</th>
                    <th>Owner / Department</th>
                    <th>Scopes</th>
                    <th>Monthly Limit & Usage</th>
                    <th>Status</th>
                    <th style={{ textAlign: "right" }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {overviewPending ? (
                    <TableSkeleton rows={4} columns={7} label="Loading API credentials" />
                  ) : displayedApiKeys.length === 0 ? (
                    <tr>
                      <td colSpan={7} style={{ textAlign: "center", color: "var(--text-muted)", padding: "24px" }}>
                        No API credentials currently provisioned.
                      </td>
                    </tr>
                  ) : (
                    displayedApiKeys.map((keyObj) => (
                      <tr key={keyObj.id}>
                        <td>
                          <strong>{keyObj.label}</strong>
                          <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", fontFamily: "var(--font-family-mono)" }}>
                            ID: {keyObj.id} · Prefix: {keyObj.keyPrefix || "sk_live"}
                          </div>
                        </td>
                        <td>
                          <span style={{ fontSize: "0.85rem" }}>{keyObj.applicationId}</span>
                        </td>
                        <td>
                          <strong>{keyObj.owner}</strong>
                          <div style={{ fontSize: "0.75rem", marginTop: "4px", display: "flex", alignItems: "center", gap: "6px" }}>
                            <span style={{ color: keyObj.actingUserId ? "var(--text-muted)" : "var(--accent-orange)" }}>
                              {keyObj.actingUserId ? "Acts as" : "Not bound to a user"}
                            </span>
                            <select
                              className="form-select"
                              style={{ fontSize: "0.75rem", padding: "2px 6px", width: "auto" }}
                              value={keyObj.actingUserId ?? ""}
                              onChange={(e) => handleSetApiKeyActingUser(keyObj.id, e.target.value)}
                              aria-label={`User ${keyObj.label} acts as`}
                            >
                              <option value="" disabled>Select a user…</option>
                              {usersList.map((user) => (
                                <option key={user.id} value={user.id}>{user.name}</option>
                              ))}
                              {keyObj.actingUserId && !usersList.some((user) => user.id === keyObj.actingUserId) ? (
                                <option value={keyObj.actingUserId}>{keyObj.actingUserId}</option>
                              ) : null}
                            </select>
                          </div>
                        </td>
                        <td>
                          <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
                            {keyObj.scopes.map((s, idx) => (
                              <code key={idx} style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.75rem", background: "rgba(255,255,255,0.05)", padding: "2px 4px", borderRadius: "3px" }}>
                                {s}
                              </code>
                            ))}
                          </div>
                        </td>
                        <td>
                          <div style={{ fontSize: "0.85rem" }}>
                            <strong>{keyObj.monthlyUsage.toLocaleString()}</strong> / {keyObj.monthlyLimit.toLocaleString()} requests
                          </div>
                          <div style={{ width: "100%", background: "rgba(255,255,255,0.05)", height: "4px", borderRadius: "2px", marginTop: "4px" }}>
                            <div style={{
                              width: `${Math.min(100, (keyObj.monthlyUsage / keyObj.monthlyLimit) * 100)}%`,
                              background: "var(--accent-cyan)",
                              height: "100%",
                              borderRadius: "2px"
                            }}></div>
                          </div>
                        </td>
                        <td>
                          <span className={`badge ${keyObj.status === "ACTIVE" ? "badge--success" : "badge--warning"}`}>
                            {keyObj.status}
                          </span>
                        </td>
                        <td>
                          <div style={{ display: "flex", gap: "6px", justifyContent: "flex-end" }}>
                            <button
                              type="button"
                              className={`btn btn--sm ${keyObj.status === "ACTIVE" ? "btn--danger" : "btn--primary"}`}
                              style={{ padding: "4px 10px" }}
                              onClick={() => handleToggleApiKey(keyObj.id, keyObj.status === "ACTIVE")}
                            >
                              {keyObj.status === "ACTIVE" ? "Revoke" : "Activate"}
                            </button>
                            <button
                              type="button"
                              className="btn btn--secondary btn--sm"
                              style={{ padding: "4px 10px", color: "var(--accent-orange)" }}
                              onClick={() => handleRotateApiKey(keyObj.id)}
                            >
                              Rotate
                            </button>
                            <button
                              type="button"
                              className="btn btn--danger btn--sm"
                              style={{ padding: "4px 10px" }}
                              onClick={() => handleDeleteApiKey(keyObj.id)}
                            >
                              Delete
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}


      {/* --- PROMPTOPS VIEW --- */}
      {view === "promptops" && (
        <div className="page-fade" style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
          <div className="panel" style={{ background: "radial-gradient(circle at top right, var(--accent-cyan-glow), transparent 60%), var(--glass-bg)", marginBottom: 0 }}>
            <p className="panel__subtitle" style={{ color: "var(--accent-orange)", letterSpacing: "1px", textTransform: "uppercase", fontSize: "0.75rem", fontWeight: "700" }}>PROMPTOPS</p>
            <h2 className="panel__title" style={{ fontSize: "1.6rem", marginTop: "4px", marginBottom: "4px" }}><SectionHelp title="PromptOps Workspace" tooltip="Manage the lifecycle of prompts used in AI workflows: author, version, test (A/B evaluation), promote through review stages, and track lineage." /></h2>
            <p className="panel__subtitle" style={{ marginBottom: 0 }}>Prompt registry, versioning, A/B testing, evaluations, token analytics, lineage, and collaboration state.</p>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 380px", gap: "20px" }} className="sovereignty-calculator-grid">
            {/* Prompt Registry card */}
            <div className="panel" style={{ marginBottom: 0, display: "flex", flexDirection: "column" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px" }}>
                <h3 className="panel__title" style={{ margin: 0 }}>Prompt Templates</h3>
                <button className="btn btn--primary btn--sm" onClick={() => setShowAddPromptModal(true)}>
                  ➕ Create Prompt
                </button>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                {prompts.map((prompt) => {
                  const getStageBadge = (stage: string) => {
                    if (stage === "Approved") return "badge--success";
                    if (stage === "Canary") return "badge--warning";
                    if (stage === "Safety eval") return "badge--danger";
                    if (stage === "Peer review") return "badge--neutral";
                    return "badge--neutral";
                  };

                  return (
                    <div 
                      key={prompt.id} 
                      onClick={() => setSelectedPromptId(prompt.id)}
                      style={{ 
                        padding: "16px", 
                        borderRadius: "8px", 
                        background: selectedPromptId === prompt.id ? "rgba(6, 182, 212, 0.08)" : "rgba(255,255,255,0.02)", 
                        border: selectedPromptId === prompt.id ? "1px solid var(--accent-cyan)" : "1px solid var(--glass-border)",
                        cursor: "pointer",
                        transition: "all 0.2s"
                      }}
                      className="prompt-card-hover"
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <strong style={{ fontSize: "0.9rem", color: "var(--text-primary)" }}>{prompt.name}</strong>
                        <span className={`badge ${getStageBadge(prompt.stage)}`} style={{ fontSize: "0.7rem" }}>{prompt.stage}</span>
                      </div>
                      <p style={{ fontSize: "0.75rem", color: "var(--text-secondary)", marginTop: "6px", overflow: "hidden", textOverflow: "ellipsis", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", lineClamp: 2, height: "32px" }}>
                        {prompt.content}
                      </p>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "10px", fontSize: "0.7rem", color: "var(--text-muted)" }}>
                        <span>Category: <strong>{prompt.category}</strong></span>
                        <span>Avg Tokens: <strong>{prompt.tokens}</strong></span>
                        <span style={{ color: "var(--accent-cyan)" }}>Win Rate: <strong>{prompt.winRate}%</strong></span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Prompt Editor or A/B evaluation panel */}
            <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
              {selectedPromptId ? (
                (() => {
                  const promptObj = prompts.find(p => p.id === selectedPromptId);
                  if (!promptObj) return null;
                  return (
                    <div className="panel" style={{ flex: 1, marginBottom: 0, background: "rgba(11,15,25,0.95)" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px", borderBottom: "1px solid var(--glass-border)", paddingBottom: "8px" }}>
                        <div>
                          <span style={{ fontSize: "0.65rem", color: "var(--accent-cyan)", fontFamily: "var(--font-family-mono)" }}>
                            TEMPLATE EDITOR
                          </span>
                          <h3 className="panel__title" style={{ margin: 0, fontSize: "1.1rem" }}>Configure Prompt</h3>
                        </div>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          style={{ padding: "4px 8px" }}
                          onClick={() => setSelectedPromptId(null)}
                        >
                          ✕ Close
                        </button>
                      </div>

                      <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
                        <div className="form-group">
                          <LabelWithHelp label="Template Name" tooltip="Unique identifier for this prompt template. Used in workflow references and audit attribution." />
                          <input
                            type="text"
                            className="form-input"
                            value={promptObj.name}
                            onChange={(e) => {
                              const val = e.target.value;
                              setPrompts(prev => prev.map(p => p.id === selectedPromptId ? { ...p, name: val } : p));
                            }}
                          />
                        </div>

                        <div className="form-group">
                          <LabelWithHelp label="Category" tooltip="Classification of what this prompt does: mission-briefing, risk-assessment, compliance-check, etc. Used for discovery and governance." />
                          <select
                            className="form-select"
                            value={promptObj.category}
                            onChange={(e) => {
                              const val = e.target.value;
                              setPrompts(prev => prev.map(p => p.id === selectedPromptId ? { ...p, category: val } : p));
                            }}
                          >
                            <option value="Briefing">Briefing</option>
                            <option value="Telemetry">Telemetry</option>
                            <option value="Validation">Validation</option>
                            <option value="Analysis">Analysis</option>
                          </select>
                        </div>

                        <div className="form-group">
                          <LabelWithHelp label="Lineage Stage" tooltip="Current lifecycle stage: Draft → Peer Review → Safety Eval → Canary → Approved. Promotion requires sign-off at each stage." />
                          <select
                            className="form-select"
                            value={promptObj.stage}
                            onChange={(e) => {
                              const val = e.target.value;
                              setPrompts(prev => prev.map(p => p.id === selectedPromptId ? { ...p, stage: val } : p));
                            }}
                          >
                            <option value="Draft">Draft</option>
                            <option value="Peer review">Peer review</option>
                            <option value="Safety eval">Safety eval</option>
                            <option value="Canary">Canary</option>
                            <option value="Approved">Approved</option>
                          </select>
                        </div>

                        <div className="form-group">
                          <LabelWithHelp label="System Instruction / Content" tooltip="The full prompt text sent to the model. Use {{variable}} placeholders for dynamic content. Keep instructions specific to avoid hallucination." />
                          <textarea
                            className="form-textarea"
                            rows={5}
                            value={promptObj.content}
                            onChange={(e) => {
                              const val = e.target.value;
                              setPrompts(prev => prev.map(p => p.id === selectedPromptId ? { ...p, content: val } : p));
                            }}
                          />
                        </div>

                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                          <div className="form-group">
                            <LabelWithHelp label="Win Rate (%)" tooltip="Percentage of A/B evaluations where this prompt variant produced the preferred output. Used to decide which version to promote." />
                            <input
                              type="number"
                              className="form-input"
                              min="0"
                              max="100"
                              value={promptObj.winRate}
                              onChange={(e) => {
                                const val = parseInt(e.target.value) || 0;
                                setPrompts(prev => prev.map(p => p.id === selectedPromptId ? { ...p, winRate: val } : p));
                              }}
                            />
                          </div>
                          <div className="form-group">
                            <label className="form-label">Avg Tokens</label>
                            <input
                              type="number"
                              className="form-input"
                              value={promptObj.tokens}
                              onChange={(e) => {
                                const val = parseInt(e.target.value) || 0;
                                setPrompts(prev => prev.map(p => p.id === selectedPromptId ? { ...p, tokens: val } : p));
                              }}
                            />
                          </div>
                        </div>

                        <div style={{ display: "flex", gap: "10px", marginTop: "8px" }}>
                          <button
                            type="button"
                            className="btn btn--primary btn--sm"
                            style={{ flex: 1 }}
                            onClick={() => {
                              // Simulate Evaluation
                              const evalScore = 60 + Math.floor(Math.random() * 38);
                              const evalTokens = promptObj.tokens + (Math.random() > 0.5 ? 40 : -40);
                              setPrompts(prev => prev.map(p => p.id === selectedPromptId ? { ...p, winRate: evalScore, tokens: evalTokens } : p));
                              showToast(`Prompt A/B Simulation completed! Variant Win Rate updated to ${evalScore}%`, "success");
                            }}
                          >
                            ⚡ Run Evaluation
                          </button>
                          <button
                            type="button"
                            className="btn btn--danger btn--sm"
                            onClick={() => {
                              setPrompts(prev => prev.filter(p => p.id !== selectedPromptId));
                              setSelectedPromptId(null);
                              showToast("Prompt template deleted.", "info");
                            }}
                          >
                            🗑️ Delete
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })()
              ) : (
                <>
                  {/* A/B evaluation bar chart */}
                  <div className="panel" style={{ marginBottom: 0, display: "flex", flexDirection: "column" }}>
                    <h3 className="panel__title"><SectionHelp title="A/B Evaluation" tooltip="Side-by-side performance comparison of prompt variants. Win rate is computed from evaluator ratings over the last evaluation period." /></h3>
                    <p className="panel__subtitle">Win rate comparison across variant releases.</p>

                    <div style={{ flex: 1, display: "flex", gap: "20px", alignItems: "flex-end", height: "180px", paddingTop: "20px", borderBottom: "1px solid rgba(255,255,255,0.08)", paddingBottom: "10px", margin: "20px 0" }}>
                      {prompts.map((item, idx) => {
                        const colors = ["var(--accent-cyan)", "var(--accent-orange)", "var(--accent-indigo)", "var(--accent-rose)", "var(--accent-emerald)"];
                        const color = colors[idx % colors.length];
                        return (
                          <div key={item.id} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: "8px" }}>
                            <div style={{ fontSize: "0.75rem", color: "var(--text-primary)", fontWeight: "600" }}>{item.winRate}%</div>
                            <div style={{
                              width: "100%",
                              maxWidth: "35px",
                              height: `${item.winRate * 1.5}px`,
                              background: color,
                              borderRadius: "4px 4px 0 0",
                              transition: "all 0.4s ease"
                            }}></div>
                            <div style={{ fontSize: "0.6rem", color: "var(--text-secondary)", textAlign: "center", wordBreak: "break-word", width: "100%", lineHeight: "1.3", maxWidth: "80px" }} title={item.name}>{item.name}</div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Active stages summary */}
                  <div className="panel" style={{ marginBottom: 0 }}>
                    <h3 className="panel__title">Stages Summary</h3>
                    <div style={{ display: "flex", flexDirection: "column", gap: "10px", marginTop: "12px" }}>
                      {["Draft", "Peer review", "Safety eval", "Canary", "Approved"].map(stage => {
                        const count = prompts.filter(p => p.stage === stage).length;
                        return (
                          <div key={stage} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "0.8rem", padding: "6px 8px", background: "rgba(255,255,255,0.015)", border: "1px solid var(--glass-border)", borderRadius: "4px" }}>
                            <span style={{ fontWeight: "500" }}>{stage}</span>
                            <span className="badge badge--neutral">{count} active</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Prompt Lineage Section */}
          <div className="panel">
            <h3 className="panel__title" style={{ marginBottom: "16px" }}><SectionHelp title="Lineage Pipeline" tooltip="Visual representation of the promotion pipeline from Draft to Approved. Each stage requires review and sign-off before advancement." /></h3>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: "16px" }} className="sovereignty-calculator-grid">
              {["Draft", "Peer review", "Safety eval", "Canary", "Approved"].map((stage, idx) => {
                const stagePrompts = prompts.filter(p => p.stage === stage);
                return (
                  <div key={idx} style={{ padding: "16px 12px", borderRadius: "8px", background: "rgba(255,255,255,0.02)", border: "1px solid var(--glass-border)", display: "flex", flexDirection: "column", gap: "10px" }}>
                    <div style={{ textAlign: "center", borderBottom: "1px solid rgba(255,255,255,0.05)", paddingBottom: "6px" }}>
                      <div style={{ fontSize: "0.6rem", color: "var(--accent-cyan)", fontFamily: "var(--font-family-mono)", marginBottom: "2px" }}>STAGE 0{idx+1}</div>
                      <strong style={{ fontSize: "0.8rem", color: "var(--text-primary)" }}>{stage}</strong>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                      {stagePrompts.length > 0 ? (
                        stagePrompts.map(p => (
                          <div key={p.id} onClick={() => setSelectedPromptId(p.id)} style={{ padding: "6px", background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.04)", borderRadius: "4px", fontSize: "0.68rem", cursor: "pointer", textAlign: "center" }} className="prompt-card-hover" title={p.name}>
                            {p.name}
                          </div>
                        ))
                      ) : (
                        <div style={{ fontSize: "0.65rem", color: "var(--text-muted)", fontStyle: "italic", textAlign: "center", padding: "8px 0" }}>Empty</div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Modal overlay for creating prompt */}
          {showAddPromptModal && (
            <div className="modal-overlay" onClick={() => setShowAddPromptModal(false)}>
              <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: "550px" }}>
                <div className="modal-header">
                  <h2 className="panel__title" style={{ margin: 0, display: "flex", alignItems: "center", gap: "8px" }}>
                    ➕ Create Prompt Template
                  </h2>
                  <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setShowAddPromptModal(false)}>
                    ✕
                  </button>
                </div>
                
                <form onSubmit={handleAddPromptSubmit} style={{ marginTop: "16px", display: "flex", flexDirection: "column", gap: "16px" }}>
                  <div className="form-group">
                    <label className="form-label">Template Name</label>
                    <input 
                      type="text" 
                      className="form-input" 
                      placeholder="e.g. Nic Intelligence Summarizer" 
                      value={newPromptName} 
                      onChange={(e) => setNewPromptName(e.target.value)} 
                    />
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                    <div className="form-group">
                      <label className="form-label">Category</label>
                      <select 
                        className="form-select" 
                        value={newPromptCategory} 
                        onChange={(e) => setNewPromptCategory(e.target.value)} 
                      >
                        <option value="Briefing">Briefing</option>
                        <option value="Telemetry">Telemetry</option>
                        <option value="Validation">Validation</option>
                        <option value="Analysis">Analysis</option>
                      </select>
                    </div>

                    <div className="form-group">
                      <label className="form-label">Lineage Stage</label>
                      <select 
                        className="form-select" 
                        value={newPromptStage} 
                        onChange={(e) => setNewPromptStage(e.target.value)} 
                      >
                        <option value="Draft">Draft</option>
                        <option value="Peer review">Peer review</option>
                        <option value="Safety eval">Safety eval</option>
                        <option value="Canary">Canary</option>
                        <option value="Approved">Approved</option>
                      </select>
                    </div>
                  </div>

                  <div className="form-group">
                    <label className="form-label">Tags (comma-separated)</label>
                    <input 
                      type="text" 
                      className="form-input" 
                      placeholder="e.g. dpdp, security, nic" 
                      value={newPromptTags} 
                      onChange={(e) => setNewPromptTags(e.target.value)} 
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">Prompt Instructions / Content</label>
                    <textarea 
                      className="form-textarea" 
                      rows={5}
                      placeholder="System instructions, variable injections, or role descriptions..." 
                      value={newPromptContent} 
                      onChange={(e) => setNewPromptContent(e.target.value)} 
                    />
                  </div>

                  <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end", marginTop: "12px" }}>
                    <button type="button" className="btn btn--secondary" onClick={() => setShowAddPromptModal(false)}>Cancel</button>
                    <button type="submit" className="btn btn--primary">Save Template</button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </div>
      )}

      {/* --- AGENT STUDIO VIEW --- */}
      {view === "agent-studio" && (
        <div className="page-fade" style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
          <div className="panel" style={{ background: "radial-gradient(circle at top right, var(--accent-cyan-glow), transparent 60%), var(--glass-bg)", marginBottom: 0 }}>
            <p className="panel__subtitle" style={{ color: "var(--accent-orange)", letterSpacing: "1px", textTransform: "uppercase", fontSize: "0.75rem", fontWeight: "700" }}>Agent Studio</p>
            <h2 className="panel__title" style={{ fontSize: "1.6rem", marginTop: "4px", marginBottom: "4px" }}><SectionHelp title="Visual agent orchestration workspace" tooltip="Design multi-step AI agent workflows by connecting nodes: agents, tools, memory stores, RAG connectors, guardrails, and human approval checkpoints." /></h2>
            <p className="panel__subtitle" style={{ marginBottom: 0 }}>Design agent workflows with tools, memory, RAG, guardrails, approvals, execution trace, and live logs.</p>
          </div>

          {/* Workflow Template & Lifecycle Controls Toolbar */}
          <div className="panel" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "16px", marginBottom: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <span style={{ fontSize: "0.85rem", fontWeight: "bold", color: "var(--text-secondary)" }}>Workflow Template:</span>
              <select
                className="form-select"
                style={{ width: "260px" }}
                value={Math.max(0, displayedWorkflows.findIndex(w => w.name === agentWorkflowName))}
                onChange={(e) => {
                  const idx = parseInt(e.target.value);
                  const selectedWf = displayedWorkflows[idx];
                  if (selectedWf) {
                    loadWorkflowIntoCanvas(selectedWf);
                  }
                }}
              >
                {displayedWorkflows.map((wf, idx) => (
                  <option key={wf.id} value={idx}>{wf.name} ({wf.lifecycleStatus})</option>
                ))}
              </select>
            </div>
            
            <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
              <span className="badge badge--neutral">Version: {displayedWorkflows.find(w => w.name === agentWorkflowName)?.version || 1}</span>
              <button className="btn btn--secondary btn--sm" onClick={handleCreateWorkflow}>
                + New Workflow
              </button>
              <button className="btn btn--secondary btn--sm" onClick={handleSaveWorkflow}>
                💾 Save Workflow
              </button>
              
              <div style={{ display: "flex", gap: "6px" }}>
                <button className="btn btn--secondary btn--sm" style={{ padding: "4px 8px" }} onClick={() => handlePromoteWorkflow("validate")}>
                  Validate
                </button>
                <button className="btn btn--secondary btn--sm" style={{ padding: "4px 8px" }} onClick={() => handlePromoteWorkflow("approve")}>
                  Approve
                </button>
                <button className="btn btn--secondary btn--sm" style={{ padding: "4px 8px" }} onClick={() => handlePromoteWorkflow("deploy")}>
                  Deploy
                </button>
                <button className="btn btn--secondary btn--sm" style={{ padding: "4px 8px" }} onClick={() => handlePromoteWorkflow("retire")}>
                  Retire
                </button>
              </div>
            </div>
          </div>

          <div className="panel" style={{ display: "grid", gridTemplateColumns: "repeat(5, minmax(140px, 1fr))", gap: "10px", marginBottom: 0 }}>
            {workflowReadiness.map((item) => (
              <div
                key={item.label}
                className={`agent-studio-validation-row agent-studio-validation-row--${item.status}`}
                style={{ margin: 0 }}
              >
                <strong>{item.label}</strong>
                <span>{item.detail}</span>
              </div>
            ))}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 380px", gap: "20px" }} className="sovereignty-calculator-grid">
            {/* Visual canvas grid */}
            <div className="panel" style={{ minHeight: "620px", display: "flex", flexDirection: "column", marginBottom: 0 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px" }}>
                <h3 className="panel__title" style={{ margin: 0 }}>Mission Intelligence Agent</h3>
                <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                  <button className="btn btn--secondary btn--sm" onClick={() => setShowAddNodeModal(true)}>
                    + Add Canvas Node
                  </button>
                  <button
                    className="btn btn--secondary btn--sm"
                    title="Undo (Ctrl+Z)"
                    disabled={historyIndex <= 0}
                    onClick={handleUndo}
                    style={{ padding: "4px 10px" }}
                  >
                    ↩ Undo
                  </button>
                  <button
                    className="btn btn--secondary btn--sm"
                    title="Redo (Ctrl+Y)"
                    disabled={historyIndex >= historyStackRef.current.length - 1}
                    onClick={handleRedo}
                    style={{ padding: "4px 10px" }}
                  >
                    ↪ Redo
                  </button>
                  {agentNodes.some(n => n.status === "pending") && (
                    <span className="badge badge--warning" title="One or more nodes require human approval before this workflow can be deployed.">
                      ⏳ Approval required — {agentNodes.filter(n => n.status === "pending").map(n => n.title).join(", ")}
                    </span>
                  )}
                </div>
              </div>

              {connectionDraftFrom && (
                <div className="agent-studio-connection-hint" role="status">
                  Connecting from {agentNodes.find(node => node.id === connectionDraftFrom)?.title ?? connectionDraftFrom}. Select a left input handle to finish.
                </div>
              )}

              <div className="agent-studio-canvas-viewport">
                <div
                  ref={canvasSurfaceRef}
                  className="agent-studio-canvas-surface"
                  style={{ height: "520px" }}
                  onPointerDown={(event) => {
                    if (event.target === event.currentTarget) {
                      setConnectionDraftFrom(null);
                    }
                  }}
                >
                  <svg className="agent-studio-edges" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                    <defs>
                      <marker id="agent-edge-arrow" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto" markerUnits="strokeWidth">
                        <path d="M0,0 L6,3 L0,6 Z" fill="rgba(0, 209, 255, 0.55)" />
                      </marker>
                    </defs>
                    {agentConnections.map((conn, idx) => {
                      const fromNode = agentNodes.find(n => n.id === conn.from);
                      const toNode = agentNodes.find(n => n.id === conn.to);
                      if (!fromNode || !toNode) return null;

                      const fromX = clampCanvasPercent(fromNode.x + 11, 0, 100);
                      const fromY = clampCanvasPercent(fromNode.y + 8, 0, 100);
                      const toX = clampCanvasPercent(toNode.x + 11, 0, 100);
                      const toY = clampCanvasPercent(toNode.y + 8, 0, 100);

                      // Control points for smooth horizontal curve
                      const dx = Math.abs(toX - fromX) * 0.5;
                      const pathD = `M ${fromX} ${fromY} C ${fromX + dx} ${fromY}, ${toX - dx} ${toY}, ${toX} ${toY}`;

                      const isGlow = workflowRunning && (activeNodeId === fromNode.id || activeNodeId === toNode.id);

                      return (
                        <path
                          key={`${conn.from}-${conn.to}-${idx}`}
                          d={pathD}
                          stroke={isGlow ? "var(--accent-cyan)" : "rgba(0, 209, 255, 0.25)"}
                          strokeWidth={isGlow ? "0.42" : "0.28"}
                          fill="none"
                          markerEnd="url(#agent-edge-arrow)"
                          style={{
                            filter: isGlow ? "drop-shadow(0 0 6px var(--accent-cyan))" : "none",
                            transition: "all 0.4s ease"
                          }}
                        />
                      );
                    })}
                  </svg>

                  {agentNodes.map((node) => (
                    <div
                      key={node.id}
                      className={`agent-studio-node ${draggingNodeId === node.id ? "agent-studio-node--dragging" : ""}`}
                      onClick={() => setSelectedNodeId(node.id)}
                      onPointerDown={(event) => handleNodePointerDown(event, node.id)}
                      style={{
                        position: "absolute",
                        left: `${node.x}%`,
                        top: `${node.y}%`,
                        width: "208px",
                        borderRadius: "8px",
                        border: selectedNodeId === node.id 
                          ? "1px solid var(--accent-cyan)" 
                          : activeNodeId === node.id 
                            ? "1px solid var(--accent-emerald)" 
                            : `1px solid ${node.status === "pending" ? "var(--accent-orange)" : "var(--glass-border)"}`,
                        background: "rgba(11,15,25,0.9)",
                        boxShadow: activeNodeId === node.id 
                          ? "0 0 15px rgba(16, 185, 129, 0.4)" 
                          : selectedNodeId === node.id 
                            ? "0 0 15px rgba(6, 182, 212, 0.4)" 
                            : "0 10px 30px rgba(0,0,0,0.5)",
                        transition: draggingNodeId === node.id ? "none" : "all 0.3s ease"
                      }}
                    >
                      <button
                        type="button"
                        data-connection-handle="true"
                        className={`agent-studio-node-handle agent-studio-node-handle--input ${connectionDraftFrom ? "agent-studio-node-handle--target" : ""}`}
                        aria-label={`Connect into ${node.title}`}
                        title={`Connect into ${node.title}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          handleConnectionHandleClick(node.id, "input");
                        }}
                      />
                      <button
                        type="button"
                        data-connection-handle="true"
                        className={`agent-studio-node-handle agent-studio-node-handle--output ${connectionDraftFrom === node.id ? "agent-studio-node-handle--active" : ""}`}
                        aria-label={`Connect from ${node.title}`}
                        title={`Connect from ${node.title}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          handleConnectionHandleClick(node.id, "output");
                        }}
                      />
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                        <div style={{
                          padding: "6px",
                          borderRadius: "6px",
                          background: "rgba(6, 182, 212, 0.1)",
                          color: "var(--accent-cyan)",
                          display: "flex"
                        }}>
                          {node.type === "agent" && (
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></svg>
                          )}
                          {node.type === "tool" && (
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>
                          )}
                          {node.type === "memory" && (
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96-.44 2.5 2.5 0 0 1 0-3.12 3 3 0 0 1 0-4.88 2.5 2.5 0 0 1 0-3.12A2.5 2.5 0 0 1 9.5 2Z"/><path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96-.44 2.5 2.5 0 0 0 0-3.12 3 3 0 0 0 0-4.88 2.5 2.5 0 0 0 0-3.12A2.5 2.5 0 0 0 14.5 2Z"/></svg>
                          )}
                          {node.type === "rag" && (
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/></svg>
                          )}
                          {node.type === "guardrail" && (
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 13c0 5-3.5 7.5-7.66 9.7a1 1 0 0 1-.68 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 .76-.97l8-2a1 1 0 0 1 .48 0l8 2A1 1 0 0 1 20 6Z"/></svg>
                          )}
                          {node.type === "approval" && (
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><path d="M6 9v12"/></svg>
                          )}
                        </div>
                        <span className={`badge badge--${node.status === "healthy" ? "success" : node.status === "warning" ? "warning" : "orange"}`}>
                          {node.status}
                        </span>
                      </div>
                      <h4 style={{ margin: "12px 0 4px", fontSize: "0.85rem", fontWeight: "600", color: "var(--text-primary)" }}>{node.title}</h4>
                      <p style={{ margin: 0, fontSize: "0.72rem", color: "var(--text-secondary)", lineHeight: "1.4" }}>{node.description}</p>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Trace logs / Config sidebar */}
            <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
              {selectedNodeId ? (
                (() => {
                  const nodeObj = agentNodes.find(n => n.id === selectedNodeId);
                  if (!nodeObj) return null;
                  return (
                    <div className="panel" style={{ flex: 1, marginBottom: 0, background: "rgba(11,15,25,0.95)" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px", borderBottom: "1px solid var(--glass-border)", paddingBottom: "8px" }}>
                        <div>
                          <span style={{ fontSize: "0.65rem", color: "var(--accent-cyan)", fontFamily: "var(--font-family-mono)" }}>
                            NODE CONFIG: {nodeObj.id.toUpperCase()}
                          </span>
                          <h3 className="panel__title" style={{ margin: 0, fontSize: "1.1rem" }}>{nodeObj.title}</h3>
                        </div>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          style={{ padding: "4px 8px" }}
                          onClick={() => setSelectedNodeId(null)}
                        >
                          ✕ Close
                        </button>
                      </div>

                      <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                        <div className="form-group">
                          <label className="form-label">Node Title</label>
                          <input
                            type="text"
                            className="form-input"
                            value={nodeObj.title}
                            onChange={(e) => {
                              const newVal = e.target.value;
                              setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, title: newVal } : n));
                            }}
                          />
                        </div>

                        <div className="form-group">
                          <label className="form-label">Description</label>
                          <textarea
                            rows={2}
                            className="form-textarea"
                            value={nodeObj.description}
                            onChange={(e) => {
                              const newVal = e.target.value;
                              setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, description: newVal } : n));
                            }}
                          />
                        </div>

                        <div className="form-group">
                          <label className="form-label">Status</label>
                          <select
                            className="form-select"
                            value={nodeObj.status}
                            onChange={(e) => {
                              const newVal = e.target.value as any;
                              setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, status: newVal } : n));
                            }}
                          >
                            <option value="healthy">healthy</option>
                            <option value="warning">warning</option>
                            <option value="pending">pending</option>
                          </select>
                        </div>

                        {/* Type specific config options */}
                        {nodeObj.type === "agent" && (
                          <>
                            <div className="form-group">
                              <label className="form-label" style={{ display: "flex", justifyContent: "space-between" }}>
                                <span>LLM Temperature:</span>
                                <strong style={{ color: "var(--accent-cyan)" }}>{(nodeObj as any).temperature}</strong>
                              </label>
                              <input
                                type="range"
                                min="0.0"
                                max="1.0"
                                step="0.1"
                                value={(nodeObj as any).temperature ?? 0.7}
                                onChange={(e) => {
                                  const newVal = parseFloat(e.target.value);
                                  setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, temperature: newVal } : n));
                                }}
                                className="tco-slider"
                              />
                            </div>
                            <div className="form-group">
                              <label className="form-label">Max Token Output</label>
                              <input
                                type="number"
                                className="form-input"
                                value={(nodeObj as any).maxTokens ?? 1024}
                                onChange={(e) => {
                                  const newVal = parseInt(e.target.value);
                                  setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, maxTokens: newVal } : n));
                                }}
                              />
                            </div>
                          </>
                        )}

                        {nodeObj.type === "tool" && (
                          <>
                            <div className="form-group">
                              <label className="form-label">Tool HTTP Endpoint</label>
                              <input
                                type="text"
                                className="form-input"
                                value={(nodeObj as any).endpoint ?? ""}
                                onChange={(e) => {
                                  const newVal = e.target.value;
                                  setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, endpoint: newVal } : n));
                                }}
                              />
                            </div>
                            <div className="form-group">
                              <label className="form-label" style={{ display: "flex", justifyContent: "space-between" }}>
                                <span>Cache TTL:</span>
                                <strong style={{ color: "var(--accent-cyan)" }}>{(nodeObj as any).cacheTtl}s</strong>
                              </label>
                              <input
                                type="range"
                                min="0"
                                max="3600"
                                step="30"
                                value={(nodeObj as any).cacheTtl ?? 60}
                                onChange={(e) => {
                                  const newVal = parseInt(e.target.value);
                                  setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, cacheTtl: newVal } : n));
                                }}
                                className="tco-slider"
                              />
                            </div>
                          </>
                        )}

                        {nodeObj.type === "memory" && (
                          <>
                            <div className="form-group">
                              <label className="form-label">Storage Capacity Limit</label>
                              <select
                                className="form-select"
                                value={(nodeObj as any).storageLimit ?? "1GB"}
                                onChange={(e) => {
                                  const newVal = e.target.value;
                                  setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, storageLimit: newVal } : n));
                                }}
                              >
                                <option value="500MB">500 MB</option>
                                <option value="1GB">1 GB</option>
                                <option value="5GB">5 GB</option>
                                <option value="10GB">10 GB</option>
                              </select>
                            </div>
                            <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "0.85rem", marginTop: "4px" }}>
                              <input
                                type="checkbox"
                                checked={(nodeObj as any).autoPurge ?? false}
                                onChange={(e) => {
                                  const newVal = e.target.checked;
                                  setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, autoPurge: newVal } : n));
                                }}
                              />
                              Enable Auto-Purge on Inactivity
                            </label>
                          </>
                        )}

                        {nodeObj.type === "rag" && (
                          <>
                            <div className="form-group">
                              <label className="form-label">Vector Index Target</label>
                              <input
                                type="text"
                                className="form-input"
                                value={(nodeObj as any).indexName ?? ""}
                                onChange={(e) => {
                                  const newVal = e.target.value;
                                  setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, indexName: newVal } : n));
                                }}
                              />
                            </div>
                            <div className="form-group">
                              <label className="form-label">Top-K Context Retries</label>
                              <input
                                type="number"
                                className="form-input"
                                min="1"
                                max="20"
                                value={(nodeObj as any).topK ?? 5}
                                onChange={(e) => {
                                  const newVal = parseInt(e.target.value);
                                  setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, topK: newVal } : n));
                                }}
                              />
                            </div>
                          </>
                        )}

                        {nodeObj.type === "guardrail" && (
                          <>
                            <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "0.85rem" }}>
                              <input
                                type="checkbox"
                                checked={(nodeObj as any).checkPii ?? false}
                                onChange={(e) => {
                                  const newVal = e.target.checked;
                                  setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, checkPii: newVal } : n));
                                }}
                              />
                              Enforce PII Masking
                            </label>
                            <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "0.85rem", marginTop: "4px" }}>
                              <input
                                type="checkbox"
                                checked={(nodeObj as any).failClosed ?? false}
                                onChange={(e) => {
                                  const newVal = e.target.checked;
                                  setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, failClosed: newVal } : n));
                                }}
                              />
                              Fail-Closed on Interceptor Errors
                            </label>
                          </>
                        )}

                        {nodeObj.type === "approval" && (
                          <div className="form-group">
                            <label className="form-label">Required Approver Role</label>
                            <input
                              type="text"
                              className="form-input"
                              value={(nodeObj as any).approverRole ?? "Security Admin"}
                              onChange={(e) => {
                                const newVal = e.target.value;
                                setAgentNodes(prev => prev.map(n => n.id === selectedNodeId ? { ...n, approverRole: newVal } : n));
                              }}
                            />
                          </div>
                        )}

                        {/* Connections Management */}
                        <div className="form-section" style={{ marginTop: "16px" }}>
                          <div className="form-section-title">Workflow Connections</div>
                          <p style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginBottom: "8px" }}>
                            Toggle outgoing connections from this node:
                          </p>
                          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                            {agentNodes.filter(n => n.id !== nodeObj.id).map(otherNode => {
                              const isConnected = agentConnections.some(c => c.from === nodeObj.id && c.to === otherNode.id);
                              return (
                                <label key={otherNode.id} style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "0.78rem", cursor: "pointer" }}>
                                  <input
                                    type="checkbox"
                                    checked={isConnected}
                                    onChange={(e) => {
                                      pushHistory(agentNodes, agentConnections);
                                      if (e.target.checked) {
                                        setAgentConnections(prev => [...prev, { from: nodeObj.id, to: otherNode.id }]);
                                        showToast(`Connected ${nodeObj.title} to ${otherNode.title}`, "success");
                                      } else {
                                        setAgentConnections(prev => prev.filter(c => !(c.from === nodeObj.id && c.to === otherNode.id)));
                                        showToast(`Removed connection to ${otherNode.title}`, "info");
                                      }
                                    }}
                                  />
                                  <span>➔ {otherNode.title}</span>
                                  <span style={{ fontSize: "0.65rem", color: "var(--text-muted)" }}>({otherNode.type})</span>
                                </label>
                              );
                            })}
                          </div>
                        </div>

                        <button
                          type="button"
                          className="btn btn--danger btn--sm"
                          style={{ width: "100%", marginTop: "12px" }}
                          onClick={() => {
                            pushHistory(agentNodes, agentConnections);
                            setAgentNodes(prev => prev.filter(n => n.id !== selectedNodeId));
                            setAgentConnections(prev => prev.filter(c => c.from !== selectedNodeId && c.to !== selectedNodeId));
                            setSelectedNodeId(null);
                            showToast("Node and its connections removed from canvas.", "info");
                          }}
                        >
                          🗑 Delete Node
                        </button>
                      </div>
                    </div>
                  );
                })()
              ) : (
                <>
                  {/* Module 1: Deterministic Guardrail Configurator */}
                  <div className="panel" style={{ background: "rgba(11,15,25,0.95)", border: "1px solid var(--glass-border)", marginBottom: 0 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
                      <h3 className="panel__title" style={{ margin: 0, display: "flex", alignItems: "center", gap: "8px" }}>
                        🛡️ Contract over Chains Config
                      </h3>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        style={{ padding: "2px 8px", fontSize: "0.75rem" }}
                        onClick={() => setGuardrailPanelCollapsed(!guardrailPanelCollapsed)}
                      >
                        {guardrailPanelCollapsed ? "Show Config [▼]" : "Hide Config [▲]"}
                      </button>
                    </div>
                    <p className="panel__subtitle">Deterministic boundaries for LLM reasoning in regulated banking workflows.</p>

                    {!guardrailPanelCollapsed && (
                      <div style={{ display: "flex", flexDirection: "column", gap: "14px", marginTop: "12px" }}>
                        {/* Strict Bounding Toggle */}
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <div>
                            <strong style={{ fontSize: "0.8rem", color: "var(--text-primary)" }}>Strict Bounding</strong>
                            <div style={{ fontSize: "0.7rem", color: "var(--text-secondary)" }}>Halt pipeline on policy mirror deviation</div>
                          </div>
                          <label className="switch">
                            <input
                              type="checkbox"
                              checked={strictBoundingEnabled}
                              onChange={(e) => setStrictBoundingEnabled(e.target.checked)}
                            />
                            <span className="slider"></span>
                          </label>
                        </div>

                        {/* Escalate to SecOps Toggle */}
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                          <div>
                            <strong style={{ fontSize: "0.8rem", color: "var(--text-primary)" }}>Escalate to SecOps</strong>
                            <div style={{ fontSize: "0.7rem", color: "var(--text-secondary)" }}>Maker-checker review for classification warning</div>
                          </div>
                          <label className="switch">
                            <input
                              type="checkbox"
                              checked={escalateToSecOps}
                              onChange={(e) => setEscalateToSecOps(e.target.checked)}
                            />
                            <span className="slider"></span>
                          </label>
                        </div>

                        {/* Confidence Threshold Slider */}
                        <div className="form-group" style={{ marginBottom: 0 }}>
                          <label className="form-label" style={{ display: "flex", justifyContent: "space-between", fontSize: "0.75rem" }}>
                            <span>Confidence Threshold:</span><Tooltip text="Minimum confidence score (0–100%) an agent response must meet before the result is returned. Responses below threshold are escalated for human review." />
                            <strong style={{ color: "var(--accent-cyan)", fontFamily: "var(--font-family-mono)" }}>{confidenceThreshold}%</strong>
                          </label>
                          <input
                            type="range"
                            min="75"
                            max="99"
                            step="1"
                            value={confidenceThreshold}
                            onChange={(e) => setConfidenceThreshold(parseInt(e.target.value))}
                            className="tco-slider"
                            style={{ marginTop: "4px" }}
                          />
                          <span style={{ fontSize: "0.68rem", color: "var(--text-muted)", display: "block", marginTop: "2px" }}>
                            Triggers mandatory Human-in-the-Loop (HITL) review if model confidence falls below limit.
                          </span>
                        </div>

                        {/* Fallback Routing Selection */}
                        <div className="form-group" style={{ marginBottom: 0 }}>
                          <LabelWithHelp label="Breach Fallback Route" tooltip="The inference provider to fall back to if the primary provider is unavailable or the confidence threshold is not met." />
                          <select
                            className="form-select"
                            value={fallbackRoute}
                            onChange={(e) => setFallbackRoute(e.target.value)}
                            style={{ fontSize: "0.8rem", padding: "6px" }}
                          >
                            <option value="escalate">Escalate to Supervisor Dashboard (HITL)</option>
                            <option value="halt">Halt & Log to Immutable Ledger (Strict)</option>
                            <option value="sandbox">Redirect to Safety Sandbox Isolation</option>
                          </select>
                        </div>

                        {/* Fallback Routing Logic Tree */}
                        <div style={{ background: "var(--surface-nested)", border: "1px solid var(--glass-border)", borderRadius: "8px", padding: "10px" }}>
                          <div style={{ fontSize: "0.7rem", fontWeight: "bold", color: "var(--accent-cyan)", letterSpacing: "1px", marginBottom: "8px", fontFamily: "var(--font-family-mono)" }}>
                            DETERMINISTIC FALLBACK LOGIC
                          </div>
                          <div style={{ display: "flex", flexDirection: "column", gap: "8px", fontSize: "0.75rem", fontFamily: "var(--font-family-mono)" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                              <span style={{ color: "var(--accent-cyan)" }}>[Reasoning Ingest]</span>
                              <span style={{ color: "var(--text-muted)" }}>➔</span>
                              <span style={{ color: "var(--text-primary)" }}>[Policy Mirror]</span>
                            </div>
                            <div style={{ paddingLeft: "14px", borderLeft: "2px solid rgba(255,255,255,0.08)", display: "flex", flexDirection: "column", gap: "6px", marginTop: "4px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                <span style={{ color: "var(--text-muted)" }}>├─►</span>
                                <span style={{ color: "var(--text-secondary)" }}>Conf. &lt; {confidenceThreshold}%</span>
                                <span style={{ color: "var(--text-muted)" }}>➔</span>
                                <span style={{ color: "var(--accent-orange)", fontWeight: "bold" }}>[HITL Gate]</span>
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                <span style={{ color: "var(--text-muted)" }}>└─►</span>
                                <span style={{ color: "var(--text-secondary)" }}>Deviation</span>
                                <span style={{ color: "var(--text-muted)" }}>➔</span>
                                {strictBoundingEnabled ? (
                                  <span style={{ color: "var(--accent-rose)", fontWeight: "bold" }}>
                                    {fallbackRoute === "escalate" ? "[Escalate]" : fallbackRoute === "halt" ? "[HALT Run]" : "[Sandbox]"}
                                  </span>
                                ) : (
                                  <span style={{ color: "var(--accent-emerald)" }}>[Audit & Pass]</span>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>

                        {/* Copilot Action buttons */}
                        <div style={{ display: "flex", gap: "8px", marginTop: "4px" }}>
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            style={{ flex: 1, padding: "8px", fontSize: "0.72rem", border: "1px dashed var(--accent-orange)", color: "var(--accent-orange)" }}
                            onClick={handleTraceDeterministicBreach}
                          >
                            ➔ Trace Deterministic Breach
                          </button>
                        </div>

                        {guardrailLogs.length > 0 && (
                          <div className="terminal" style={{ height: "120px", minHeight: "120px", marginTop: "4px" }}>
                            {guardrailLogs.map((log, idx) => (
                              <div key={idx} className="terminal__line" style={{ color: log.includes("HALT") || log.includes("deviation") ? "var(--accent-rose)" : log.includes("confidence") || log.includes("alert") ? "var(--accent-orange)" : "var(--accent-cyan)", fontSize: "0.72rem" }}>
                                {log}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="panel" style={{ flex: 1, marginBottom: 0 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
                      <h3 className="panel__title" style={{ margin: 0 }}>Execution Trace</h3>
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        onClick={runAgentWorkflow}
                        disabled={workflowRunning}
                      >
                        {workflowRunning ? "Previewing..." : "Preview Canvas"}
                      </button>
                    </div>
                    <p className="panel__subtitle">Preview animates the canvas only. Run E2E Test executes the deployed workflow through the governed API and returns trace evidence.</p>

                    <div style={{ display: "flex", flexDirection: "column", gap: "10px", marginBottom: "12px" }}>
                      <div className="form-group" style={{ marginBottom: 0 }}>
                        <label className="form-label" style={{ fontSize: "0.75rem", marginBottom: "4px" }}>Test Input Query</label>
                        <div style={{ display: "flex", gap: "8px" }}>
                          <input
                            type="text"
                            className="form-input"
                            style={{ flex: 1, padding: "6px 12px", fontSize: "0.85rem" }}
                            value={testQueryText}
                            onChange={(e) => setTestQueryText(e.target.value)}
                          />
                          <button
                            type="button"
                            className="btn btn--primary btn--sm"
                            style={{ padding: "6px 12px" }}
                            onClick={handleExecuteWorkflow}
                            disabled={workflowRunning || !workflowCanExecute}
                            title={workflowCanExecute ? "Execute deployed workflow through the governed API" : "Resolve readiness checks before execution"}
                          >
                            {workflowRunning ? "Executing..." : "▶ Run E2E Test"}
                          </button>
                        </div>
                      </div>
                    </div>

                    {activeWorkflowTraceId && (
                      <div style={{ padding: "8px", background: "var(--accent-cyan-glow)", border: "1px solid rgba(6, 182, 212, 0.3)", borderRadius: "6px", fontSize: "0.75rem", marginBottom: "10px" }}>
                        <span>🔗 Generated Trace ID: </span>
                        <strong style={{ fontFamily: "var(--font-family-mono)", color: "var(--accent-cyan)" }}>{activeWorkflowTraceId}</strong>
                        {activeWorkflowRequestId && (
                          <span style={{ display: "block", marginTop: "4px" }}>Request ID: <strong style={{ fontFamily: "var(--font-family-mono)" }}>{activeWorkflowRequestId}</strong></span>
                        )}
                      </div>
                    )}

                    {workflowExecutionResult?.connectorHealth && (
                      <div style={{ padding: "8px", background: "rgba(16, 185, 129, 0.08)", border: "1px solid rgba(16, 185, 129, 0.25)", borderRadius: "6px", fontSize: "0.75rem", marginBottom: "10px" }}>
                        <strong>Connector health: {workflowExecutionResult.connectorHealth.status}</strong>
                        <div style={{ color: "var(--text-secondary)", marginTop: "4px" }}>{workflowExecutionResult.connectorHealth.adapterId}</div>
                      </div>
                    )}

                    <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginTop: "12px" }}>
                      {activeWorkflowStep === 0 ? (
                        <div style={{ textAlign: "center", color: "var(--text-muted)", fontStyle: "italic", padding: "20px 0" }}>
                          Click "Run Workflow" to trigger canvas execution trace.
                        </div>
                      ) : (
                        (workflowExecutionResult?.nodeResults?.length
                          ? workflowExecutionResult.nodeResults.map((result: any, index: number) => ({
                              label: `${result.title} (${result.nodeType})`,
                              step: index + 1,
                              evidence: result.evidence?.join(" ")
                            }))
                          : [
                              { label: "Planner produces route", step: 1 },
                              { label: "Geospatial coordinate checks", step: 2 },
                              { label: "Memory context retrieved", step: 3 },
                              { label: "Vector database search", step: 4 },
                              { label: "Guardrail DLP analysis", step: 5 },
                              { label: "SecOps signature acquired", step: 6 }
                            ]
                        ).map((item: any, index: number) => (
                          <div
                            key={item.label}
                            style={{
                              padding: "12px",
                              borderRadius: "6px",
                              border: `1px solid ${activeWorkflowStep >= item.step ? "rgba(6, 182, 212, 0.4)" : "var(--glass-border)"}`,
                              background: activeWorkflowStep >= item.step ? "var(--accent-cyan-glow)" : "rgba(255,255,255,0.02)",
                              transition: "all 0.3s ease"
                            }}
                          >
                            <p style={{
                              fontSize: "0.8rem",
                              fontWeight: "600",
                              color: activeWorkflowStep >= item.step ? "var(--accent-cyan)" : "var(--text-primary)",
                              margin: 0
                            }}>
                              {index + 1}. {item.label} {activeWorkflowStep >= item.step && "✓"}
                            </p>
                            <p style={{ fontSize: "0.7rem", color: "var(--text-secondary)", margin: "4px 0 0" }}>
                              {item.evidence || (activeWorkflowStep === item.step ? "Executing active node..." : activeWorkflowStep > item.step ? "Checkpointed successfully." : "Queued.")}
                            </p>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </>
              )}

              <div className="panel" style={{ flex: 1, marginBottom: 0 }}>
                <h3 className="panel__title">Live Logs</h3>
                <div className="terminal" style={{ height: "180px", minHeight: "180px", marginTop: "12px" }}>
                  {workflowLogs.length > 0 ? (
                    workflowLogs.map((log, idx) => (
                      <div key={idx} className="terminal__line" style={{ color: "var(--accent-cyan)", fontSize: "0.75rem" }}>
                        {log}
                      </div>
                    ))
                  ) : (
                    <div style={{ color: "var(--text-muted)", fontStyle: "italic", textAlign: "center", padding: "40px" }}>
                      Run the workflow to see terminal execution logs.
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Modal for adding node */}
          {showAddNodeModal && (
            <div className="modal-overlay" onClick={() => setShowAddNodeModal(false)}>
              <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: "550px" }}>
                <div className="modal-header">
                  <h2 className="panel__title" style={{ margin: 0, display: "flex", alignItems: "center", gap: "8px" }}>
                    <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--accent-cyan)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: "4px" }}><rect width="18" height="18" x="3" y="3" rx="2" /><path d="M12 8v8" /><path d="M8 12h8" /></svg>
                    Add Studio Node
                  </h2>
                  <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setShowAddNodeModal(false)}>
                    ✕
                  </button>
                </div>
                
                <div style={{ marginTop: "16px", display: "flex", flexDirection: "column", gap: "16px" }}>
                  <div className="form-group">
                    <label className="form-label">Node Type</label>
                    <select 
                      className="form-select" 
                      value={newNodeType} 
                      onChange={(e) => {
                        const type = e.target.value;
                        setNewNodeType(type);
                        const defaultTitles: Record<string, string> = {
                          agent: "Custom Agent",
                          tool: "Custom API Tool",
                          memory: "Context Store",
                          rag: "Vector DB RAG",
                          guardrail: "Safety Guardrail",
                          approval: "Human Approval"
                        };
                        setNewNodeTitle(defaultTitles[type] || "");
                        setNewNodeDesc(`Custom ${type} node added to workspace.`);
                      }}
                    >
                      <option value="agent">🤖 Agent Node (LLM Planner/Reasoning)</option>
                      <option value="tool">🔧 Tool Node (Custom API / System Invocation)</option>
                      <option value="memory">🧠 Memory Node (Classified Context Vault)</option>
                      <option value="rag">📦 RAG Node (Vector DB Index Connector)</option>
                      <option value="guardrail">🛡️ Guardrail Node (PII Masking & DLP)</option>
                      <option value="approval">👤 Approval Node (SecOps Human-in-the-Loop)</option>
                    </select>
                  </div>

                  <div className="form-group">
                    <label className="form-label">Node Title</label>
                    <input 
                      type="text" 
                      className="form-input" 
                      placeholder="e.g. Weather API Tool" 
                      value={newNodeTitle} 
                      onChange={(e) => setNewNodeTitle(e.target.value)} 
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">Description</label>
                    <textarea 
                      className="form-textarea" 
                      rows={2}
                      placeholder="Describe the node's function..." 
                      value={newNodeDesc} 
                      onChange={(e) => setNewNodeDesc(e.target.value)} 
                    />
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                    <div className="form-group">
                      <label className="form-label">X Position (6-85%)</label>
                      <input 
                        type="number" 
                        className="form-input" 
                        min="6" 
                        max="85" 
                        value={newNodeX} 
                        onChange={(e) => setNewNodeX(Number(e.target.value))} 
                      />
                    </div>
                    <div className="form-group">
                      <label className="form-label">Y Position (10-80%)</label>
                      <input 
                        type="number" 
                        className="form-input" 
                        min="10" 
                        max="80" 
                        value={newNodeY} 
                        onChange={(e) => setNewNodeY(Number(e.target.value))} 
                      />
                    </div>
                  </div>

                  <div className="form-section">
                    <div className="form-section-title">Connect From (Incoming)</div>
                    <p style={{ fontSize: "0.68rem", color: "var(--text-muted)", marginBottom: "6px" }}>Select nodes that connect TO this new node:</p>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                      {agentNodes.map(n => {
                        const checked = incomingConnections.includes(n.id);
                        return (
                          <button
                            key={n.id}
                            type="button"
                            className={`btn btn--sm ${checked ? 'btn--primary' : 'btn--secondary'}`}
                            style={{ fontSize: "0.7rem", padding: "4px 8px" }}
                            onClick={() => {
                              if (checked) {
                                setIncomingConnections(prev => prev.filter(id => id !== n.id));
                              } else {
                                setIncomingConnections(prev => [...prev, n.id]);
                              }
                            }}
                          >
                            {n.title}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="form-section">
                    <div className="form-section-title">Connect To (Outgoing)</div>
                    <p style={{ fontSize: "0.68rem", color: "var(--text-muted)", marginBottom: "6px" }}>Select nodes that this new node connects TO:</p>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                      {agentNodes.map(n => {
                        const checked = outgoingConnections.includes(n.id);
                        return (
                          <button
                            key={n.id}
                            type="button"
                            className={`btn btn--sm ${checked ? 'btn--primary' : 'btn--secondary'}`}
                            style={{ fontSize: "0.7rem", padding: "4px 8px" }}
                            onClick={() => {
                              if (checked) {
                                setOutgoingConnections(prev => prev.filter(id => id !== n.id));
                              } else {
                                setOutgoingConnections(prev => [...prev, n.id]);
                              }
                            }}
                          >
                            ➔ {n.title}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end", marginTop: "12px" }}>
                    <button type="button" className="btn btn--secondary" onClick={() => setShowAddNodeModal(false)}>Cancel</button>
                    <button type="button" className="btn btn--primary" onClick={submitAddNode}>Create Node</button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}


      {/* --- PLATFORM CONFIGURATION MODALS --- */}
      {/* ── Edit Inference Provider Modal ─────────────────────────── */}
      {/* ── Delete Confirmation Dialog ──────────────────────────────── */}
      {showModelModal && (
        <div className="modal-overlay" onClick={() => { setShowModelModal(false); resetModelForm(); }}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: "600px" }}>
            <div className="modal-header">
              <h2 className="panel__title" style={{ margin: 0 }}>{editingModelId ? `Edit Model — ${editingModelId}` : "Register New Model"}</h2>
              <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => { setShowModelModal(false); resetModelForm(); }}>
                ✕
              </button>
            </div>
            <p className="panel__subtitle">Define clearance boundaries, orchestration targets, approval parameters, and MRMF governance record.</p>

            <form onSubmit={async (e) => {
              const success = await handleUpsertModel(e);
              if (success) setShowModelModal(false);
            }}>
              <div className="form-section">
                <h3 className="form-section-title">Model Identity</h3>
                <div className="form-section-fields">
                  <div className="form-group">
                    <label className="form-label">Unique Model ID</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. federis-secure-13b"
                      value={modelId}
                      onChange={(e) => setModelId(e.target.value)}
                      disabled={!!editingModelId}
                    />
                  </div>

                  <div className="form-group">
                    <label className="form-label">Display Title Name</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. Federis Secure Medium (13B)"
                      value={modelName}
                      onChange={(e) => setModelName(e.target.value)}
                    />
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <LabelWithHelp label="Operating Approval Status" tooltip="APPROVED = cleared for production use; CANDIDATE = under review; DEPRECATED = no longer available." />
                    <select
                      className="form-select"
                      value={modelStatus}
                      onChange={(e) => setModelStatus(e.target.value as ApprovedModelStatus)}
                    >
                      <option value="APPROVED">APPROVED (Active in Production)</option>
                      <option value="CANDIDATE">CANDIDATE (Undergoing Validation)</option>
                      <option value="RETIRED">RETIRED (Archived/Deprioritized)</option>
                    </select>
                  </div>
                </div>
              </div>

              <div className="form-section">
                <h3 className="form-section-title">Orchestration Boundaries</h3>
                <div className="form-section-fields">
                  <div className="form-group">
                    <label className="form-label">Runtime Engine Target</label>
                    <select
                      className="form-select"
                      value={modelTarget}
                      onChange={(e) => setModelTarget(e.target.value as ModelCatalogMutation["runtimeTarget"])}
                    >
                      {/* This form only ever edits an existing catalog record now (the
                          create entry point was removed — vLLM/Triton models are only
                          ever created via the real DevOps Deployment & Model Pull flow),
                          so vLLM/Triton stay listed purely to display/edit an already-live
                          model's own target; there's no path left that lets an admin
                          register one of these with nothing real behind it. */}
                      <option value="vllm">vLLM Inference Engine Runner</option>
                      <option value="ollama">Ollama</option>
                      <option value="triton">Triton Inference Server</option>
                      <option value="ray_serve">Ray Serve Runtime</option>
                      <option value="mock">Controlled Validation Engine</option>
                      <option value="external_openai">External API Wrapper (GPT / OpenAI-compatible)</option>
                      <option value="external_anthropic">External API Wrapper (Claude — Anthropic Messages API)</option>
                    </select>
                  </div>

                  {(modelTarget === "vllm" || modelTarget === "external_openai") && (
                    <div className="form-group">
                      <label className="form-label">Model Task *</label>
                      <select
                        className="form-select"
                        required
                        value={modelTask}
                        onChange={(e) => setModelTask(e.target.value as "generate" | "embed" | "detect" | "transcribe" | "")}
                      >
                        <option value="" disabled>
                          Select a task…
                        </option>
                        <option value="generate">Text Generation (Chat / Completions)</option>
                        <option value="embed">Text Embedding (POST /embeddings)</option>
                        <option value="detect">Object Detection (POST /v1/detections)</option>
                        <option value="transcribe">Speech-to-Text (POST /v1/audio/transcriptions)</option>
                      </select>
                      {!modelTask && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "var(--text-danger, #f87171)" }}>
                          Required — this form previously had no task field at all, so a registered embedding model had no way to be tagged correctly.
                        </div>
                      )}
                    </div>
                  )}

                  <div className="form-group">
                    <label className="form-label">Runtime Specific Identifier (e.g. vLLM cached name)</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. federis/secure-13b-v2"
                      value={modelProviderId}
                      onChange={(e) => setModelProviderId(e.target.value)}
                    />
                  </div>

                  <div className="form-group">
                    <LabelWithHelp
                      label="Endpoint URL (optional)"
                      tooltip="Full routable URL the inference gateway should call for this model — e.g. an Azure AI Foundry deployment's chat/completions endpoint. Set this to make the model live immediately, without any ConfigMap edit or gateway redeploy. Leave blank to use the gateway's shared default upstream."
                    />
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. https://example-ai.services.ai.azure.com/openai/deployments/phi-4/chat/completions?api-version=2024-10-21"
                      value={modelEndpointUrl}
                      onChange={(e) => setModelEndpointUrl(e.target.value)}
                    />
                  </div>

                  <div className="form-group">
                    <LabelWithHelp
                      label="API Key (optional)"
                      tooltip={
                        modelTarget === "external_anthropic"
                          ? "Credential sent as the endpoint's x-api-key header (Anthropic's own auth scheme, not Bearer or Azure's api-key header). Leave blank for endpoints that don't require one. Left blank when editing an existing model keeps whatever key is already stored; it's never re-displayed here."
                          : "Credential sent as the endpoint's api-key header — required for Azure AI Foundry/Azure OpenAI deployments, which reject calls with no key. Leave blank for endpoints that don't require one. Left blank when editing an existing model keeps whatever key is already stored; it's never re-displayed here."
                      }
                    />
                    <input
                      type="password"
                      autoComplete="new-password"
                      className="form-input"
                      placeholder={editingModelId ? "Leave blank to keep the existing key" : "e.g. Azure AI Foundry deployment key"}
                      value={modelApiKey}
                      onChange={(e) => setModelApiKey(e.target.value)}
                    />
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <LabelWithHelp
                        label="Rate Limit — RPM (optional)"
                        tooltip="This model's own actual upstream requests-per-minute quota (e.g. an Azure AI Foundry deployment's configured RPM cap). Post-deploy automated fairness/hallucination validation paces its calls to this limit instead of one shared platform-wide default. Leave blank to use the platform default."
                      />
                      <input
                        type="number"
                        min={1}
                        step={1}
                        className="form-input"
                        placeholder="e.g. 150 (platform default if blank)"
                        value={modelRateLimitRpm}
                        onChange={(e) => setModelRateLimitRpm(e.target.value)}
                      />
                    </div>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <LabelWithHelp
                        label="Rate Limit — TPM (optional)"
                        tooltip="This model's own actual upstream tokens-per-minute quota. When set, automated validation runs also pace on estimated token volume, not just request count — useful for models with a low token budget relative to their RPM cap. Leave blank to disable TPM pacing (RPM pacing + 429 backoff-retry still apply)."
                      />
                      <input
                        type="number"
                        min={1}
                        step={1}
                        className="form-input"
                        placeholder="e.g. 150000 (unset = no TPM pacing)"
                        value={modelRateLimitTpm}
                        onChange={(e) => setModelRateLimitTpm(e.target.value)}
                      />
                    </div>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <LabelWithHelp label="Min Classification Clearance Required" tooltip="Minimum security clearance level required to invoke this model. Queries below this level are automatically denied." />
                      <select
                        className="form-select"
                        value={modelMinClearance}
                        onChange={(e) => setModelMinClearance(e.target.value as Classification)}
                      >
                        <option value="PUBLIC">PUBLIC</option>
                        <option value="CONFIDENTIAL">CONFIDENTIAL</option>
                        <option value="SECRET">SECRET</option>
                        <option value="TOP_SECRET">TOP_SECRET</option>
                      </select>
                    </div>

                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label">GPU Tensor Parallel Allocation Bounds (GPUs)</label>
                      <input
                        type="number"
                        className="form-input"
                        min="1"
                        max="8"
                        value={modelTensorSize}
                        onChange={(e) => setModelTensorSize(Number(e.target.value))}
                      />
                    </div>
                  </div>

                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <LabelWithHelp label="Access Scope" tooltip="RESTRICTED (default): an admin manually grants this model to specific users, one at a time. PUBLIC: granted to every user in the tenant the moment this model is Approved, and to every new user who joins afterward — no manual grant needed." />
                    <select
                      className="form-select"
                      value={modelAccessScope}
                      onChange={(e) => setModelAccessScope(e.target.value as "RESTRICTED" | "PUBLIC")}
                    >
                      <option value="RESTRICTED">RESTRICTED — grant to specific users manually</option>
                      <option value="PUBLIC">PUBLIC — grant to every user automatically</option>
                    </select>
                  </div>
                </div>
              </div>

              <div className="form-section">
                <h3 className="form-section-title">
                  MRMF Governance Record
                  <Tooltip text="Model Risk Management Framework metadata. A model saved without this — or with lifecycle state other than ACTIVE — is refused at query/chat serving time under the platform's 'No Record, No Deployment' policy, regardless of the Operating Approval Status above." direction="down" />
                </h3>
                {!editingModelId && (
                  <p className="panel__subtitle" style={{ marginTop: "-4px", color: "var(--accent-rose, #e85d5d)" }}>
                    Required for new models — a model registered without a governance record cannot serve traffic.
                  </p>
                )}
                <div className="form-section-fields">
                  <div className="form-group">
                    <label className="form-label">Business Owner{!editingModelId && " *"}</label>
                    <input
                      type="text"
                      className="form-input"
                      placeholder="e.g. Platform Operations"
                      value={modelBusinessOwner}
                      onChange={(e) => setModelBusinessOwner(e.target.value)}
                    />
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <LabelWithHelp label="Lifecycle State" tooltip="Only ACTIVE models are eligible to serve requests. New models should typically start UNDER_DEVELOPMENT or VALIDATION_PENDING until formally reviewed." />
                      <select
                        className="form-select"
                        value={modelLifecycleState}
                        onChange={(e) => setModelLifecycleState(e.target.value as typeof modelLifecycleState)}
                      >
                        <option value="UNDER_DEVELOPMENT">UNDER_DEVELOPMENT</option>
                        <option value="VALIDATION_PENDING">VALIDATION_PENDING</option>
                        <option value="OVERSIGHT_PENDING">OVERSIGHT_PENDING</option>
                        <option value="ACTIVE">ACTIVE</option>
                        <option value="MATERIAL_CHANGE_PENDING">MATERIAL_CHANGE_PENDING</option>
                        <option value="INACTIVE">INACTIVE</option>
                        <option value="DECOMMISSIONED">DECOMMISSIONED</option>
                      </select>
                    </div>

                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label">Origin</label>
                      <select
                        className="form-select"
                        value={modelOrigin}
                        onChange={(e) => setModelOrigin(e.target.value as typeof modelOrigin)}
                      >
                        <option value="INTERNAL">INTERNAL</option>
                        <option value="THIRD_PARTY">THIRD_PARTY</option>
                        <option value="HYBRID">HYBRID</option>
                      </select>
                    </div>
                  </div>

                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: "16px", marginTop: "16px" }}>
                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <LabelWithHelp label="Risk Tier" tooltip="Overall risk classification. Must be at least as high as what materiality/complexity/autonomy calculate to — the API rejects an under-tiered submission." />
                      <select
                        className="form-select"
                        value={modelRiskTier}
                        onChange={(e) => setModelRiskTier(e.target.value as typeof modelRiskTier)}
                      >
                        <option value="LOW">LOW</option>
                        <option value="MEDIUM">MEDIUM</option>
                        <option value="HIGH">HIGH</option>
                        <option value="CRITICAL">CRITICAL</option>
                      </select>
                    </div>

                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label">Materiality</label>
                      <select
                        className="form-select"
                        value={modelMateriality}
                        onChange={(e) => setModelMateriality(e.target.value as typeof modelMateriality)}
                      >
                        <option value="LOW">LOW</option>
                        <option value="MEDIUM">MEDIUM</option>
                        <option value="HIGH">HIGH</option>
                        <option value="CRITICAL">CRITICAL</option>
                      </select>
                    </div>

                    <div className="form-group" style={{ marginBottom: 0 }}>
                      <label className="form-label">Complexity</label>
                      <select
                        className="form-select"
                        value={modelComplexity}
                        onChange={(e) => setModelComplexity(e.target.value as typeof modelComplexity)}
                      >
                        <option value="LOW">LOW</option>
                        <option value="MEDIUM">MEDIUM</option>
                        <option value="HIGH">HIGH</option>
                        <option value="CRITICAL">CRITICAL</option>
                      </select>
                    </div>
                  </div>

                  <div className="form-group" style={{ marginTop: "16px", marginBottom: 0 }}>
                    <label className="form-label">Autonomy</label>
                    <select
                      className="form-select"
                      value={modelAutonomy}
                      onChange={(e) => setModelAutonomy(e.target.value as typeof modelAutonomy)}
                    >
                      <option value="LOW">LOW</option>
                      <option value="MEDIUM">MEDIUM</option>
                      <option value="HIGH">HIGH</option>
                      <option value="CRITICAL">CRITICAL</option>
                    </select>
                  </div>

                  <div className="form-group" style={{ marginTop: "16px", marginBottom: 0 }}>
                    <LabelWithHelp label="Kill Switch Configured" tooltip="Whether this model has a working emergency kill switch. The Model Risk Register only offers a Suspend control when this is true." />
                    <select
                      className="form-select"
                      value={modelKillSwitchEnabled ? "true" : "false"}
                      onChange={(e) => setModelKillSwitchEnabled(e.target.value === "true")}
                    >
                      <option value="false">False (no Suspend control)</option>
                      <option value="true">True</option>
                    </select>
                  </div>

                  <div className="form-group" style={{ marginTop: "16px", marginBottom: 0 }}>
                    <LabelWithHelp
                      label="Input / Output Modalities"
                      tooltip="Independent input and output capabilities, not a single vision flag: a chat model can accept image/video input and/or (on a different runtime target) produce image/video output. Input image support drives real deploy-time vLLM flags (--limit-mm-per-prompt, --trust-remote-code) and is what makes a model assignable to the Model Registry's Vision role. Output image/video is descriptive only — no current runtime target generates them."
                    />
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", fontSize: "0.8rem" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <input type="checkbox" checked={modelImageInput} onChange={(e) => setModelImageInput(e.target.checked)} />
                        Image input
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <input type="checkbox" checked={modelVideoInput} onChange={(e) => setModelVideoInput(e.target.checked)} />
                        Video input
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <input type="checkbox" checked={modelImageOutput} onChange={(e) => setModelImageOutput(e.target.checked)} />
                        Image output
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <input type="checkbox" checked={modelVideoOutput} onChange={(e) => setModelVideoOutput(e.target.checked)} />
                        Video output
                      </label>
                    </div>
                  </div>
                </div>
              </div>

              <button type="submit" className="btn btn--primary" style={{ width: "100%", marginTop: "12px" }}>
                {editingModelId ? "Save Changes" : "Register Model"}
              </button>
            </form>
          </div>
        </div>
      )}


      {showKeyModal && (
        <div className="modal-overlay" onClick={() => setShowKeyModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="panel__title" style={{ margin: 0 }}>Provision Application Key</h2>
              <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setShowKeyModal(false)}>
                ✕
              </button>
            </div>
            <p className="panel__subtitle">Generate programmatic access credentials associated with a registered tenant application.</p>

            <form onSubmit={handleCreateApiKey}>
              <div className="form-group">
                <label className="form-label">Key Description Name / Label</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="e.g. Analytics Gateway Mirror"
                  value={apiKeyLabel}
                  onChange={(e) => setApiKeyLabel(e.target.value)}
                />
              </div>

              <div className="form-group">
                <label className="form-label">Owning Team / Department</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder="e.g. Core Engineering"
                  value={apiKeyOwner}
                  onChange={(e) => setApiKeyOwner(e.target.value)}
                />
              </div>

              <div className="form-group">
                <label className="form-label">Acts as (user for API calls)</label>
                <select className="form-select" value={apiKeyActingUserId} onChange={(e) => setApiKeyActingUserId(e.target.value)}>
                  <option value="">Me — the admin creating this key</option>
                  {usersList.map((user) => (
                    <option key={user.id} value={user.id}>{user.name} · {user.department}</option>
                  ))}
                </select>
                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "4px" }}>
                  Calls made with this key use this user's model access, clearance and budget.
                </div>
              </div>

              <div className="form-group">
                <label className="form-label">Monthly Rate Limit (Requests)</label>
                <input
                  type="number"
                  className="form-input"
                  value={apiKeyLimit}
                  onChange={(e) => setApiKeyLimit(Number(e.target.value))}
                />
              </div>

              <div className="form-group">
                <label className="form-label">Target Application</label>
                <select
                  className="form-select"
                  value={apiKeyAppId}
                  onChange={(e) => setApiKeyAppId(e.target.value)}
                >
                  <option value="">Select associated application...</option>
                  {adminOverview?.operations.applications.map(app => (
                    <option key={app.id} value={app.id}>{app.name} ({app.id})</option>
                  ))}
                </select>
              </div>

              <div className="form-group">
                <label className="form-label">Permitted Access Scopes</label>
                <div style={{ display: "flex", gap: "12px", marginTop: "4px", flexWrap: "wrap" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.85rem" }}>
                    <input
                      type="checkbox"
                      checked={apiKeyScopes.includes("query:run")}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setApiKeyScopes(prev => [...prev, "query:run"]);
                        } else {
                          setApiKeyScopes(prev => prev.filter(s => s !== "query:run"));
                        }
                      }}
                    />
                    query:run
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.85rem" }}>
                    <input
                      type="checkbox"
                      checked={apiKeyScopes.includes("model:invoke")}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setApiKeyScopes(prev => [...prev, "model:invoke"]);
                        } else {
                          setApiKeyScopes(prev => prev.filter(s => s !== "model:invoke"));
                        }
                      }}
                    />
                    model:invoke
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "0.85rem" }}>
                    <input
                      type="checkbox"
                      checked={apiKeyScopes.includes("audit:read")}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setApiKeyScopes(prev => [...prev, "audit:read"]);
                        } else {
                          setApiKeyScopes(prev => prev.filter(s => s !== "audit:read"));
                        }
                      }}
                    />
                    audit:read
                  </label>
                </div>

                <div style={{ display: "flex", gap: "8px", marginTop: "12px" }}>
                  <input
                    type="text"
                    className="form-input"
                    style={{ flex: 1, padding: "6px 12px", fontSize: "0.85rem" }}
                    placeholder="e.g. embeddings:create"
                    value={customScopeInput}
                    onChange={(e) => setCustomScopeInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    style={{ padding: "6px 12px" }}
                    onClick={() => {
                      const trimmed = customScopeInput.trim();
                      if (trimmed && !apiKeyScopes.includes(trimmed)) {
                        setApiKeyScopes(prev => [...prev, trimmed]);
                        setCustomScopeInput("");
                      }
                    }}
                  >
                    Add Scope
                  </button>
                </div>

                {apiKeyScopes.length > 0 && (
                  <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "10px" }}>
                    {apiKeyScopes.map((scope) => (
                      <span
                        key={scope}
                        style={{
                          background: "var(--accent-cyan-glow)",
                          color: "var(--accent-cyan)",
                          padding: "2px 8px",
                          borderRadius: "4px",
                          fontSize: "0.75rem",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          border: "1px solid rgba(6, 182, 212, 0.3)"
                        }}
                      >
                        {scope}
                        <button
                          type="button"
                          style={{ background: "none", border: "none", color: "var(--accent-cyan)", cursor: "pointer", padding: 0, display: "flex", alignItems: "center" }}
                          onClick={() => setApiKeyScopes(prev => prev.filter(s => s !== scope))}
                        >
                          ✕
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="submit"
                className="btn btn--primary"
                style={{ width: "100%", marginTop: "12px" }}
                disabled={isCreatingApiKey}
              >
                {isCreatingApiKey ? (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", justifyContent: "center" }}>
                    <span style={{ width: "12px", height: "12px", border: "2px solid rgba(255,255,255,0.4)", borderTopColor: "#fff", borderRadius: "50%", animation: "spin 0.8s linear infinite", display: "inline-block" }} />
                    Generating Credentials...
                  </span>
                ) : (
                  "Generate API Credentials"
                )}
              </button>
            </form>
          </div>
        </div>
      )}

      {provisionedKeyResult && (
        <div className="modal-overlay" onClick={() => setProvisionedKeyResult(null)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ border: "1px solid var(--accent-cyan)" }}>
            <div className="modal-header">
              <h2 className="panel__title" style={{ margin: 0, color: "var(--accent-cyan)" }}>🔑 API Credentials Provisioned</h2>
              <button type="button" className="btn btn--secondary btn--sm" style={{ padding: "4px 10px" }} onClick={() => setProvisionedKeyResult(null)}>
                ✕
              </button>
            </div>

            <div className="badge badge--warning" style={{ display: "block", padding: "12px", marginBottom: "16px", textTransform: "none" }}>
              <strong>IMPORTANT:</strong> For security, this credentials secret is only visible once. Copy and store it securely.
            </div>

            <div className="form-group">
              <label className="form-label">Client Key ID (Ref)</label>
              <input
                type="text"
                className="form-input"
                readOnly
                value={provisionedKeyResult.keyId}
                style={{ fontFamily: "var(--font-family-mono)", background: "rgba(255,255,255,0.05)" }}
              />
            </div>

            <div className="form-group">
              <label className="form-label">Secret API Access Key</label>
              <div style={{ display: "flex", gap: "8px" }}>
                <input
                  type="text"
                  className="form-input"
                  readOnly
                  value={provisionedKeyResult.rawKey}
                  style={{ fontFamily: "var(--font-family-mono)", background: "rgba(255,255,255,0.05)", flex: 1 }}
                />
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => {
                    navigator.clipboard.writeText(provisionedKeyResult.rawKey);
                    showToast("API Key copied to clipboard!", "success");
                  }}
                >
                  Copy
                </button>
              </div>
            </div>

            <button
              type="button"
              className="btn btn--primary"
              style={{ width: "100%", marginTop: "12px" }}
              onClick={() => setProvisionedKeyResult(null)}
            >
              Done, Key Saved
            </button>
          </div>
        </div>
      )}



      {view === "release-management" && (
        <div className="page-fade" style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
          <div className="panel" style={{ background: "radial-gradient(circle at top right, var(--accent-cyan-glow), transparent 60%), var(--glass-bg)", marginBottom: 0 }}>
            <p className="panel__subtitle" style={{ color: "var(--accent-cyan)", letterSpacing: "1px", textTransform: "uppercase", fontSize: "0.75rem", fontWeight: "700" }}>RELEASE MANAGEMENT</p>
            <h2 className="panel__title" style={{ fontSize: "1.6rem", marginTop: "4px", marginBottom: "4px" }}>Model Release & Risk Approvals</h2>
            <p className="panel__subtitle" style={{ marginBottom: 0 }}>Model approval is managed in the live MRMF ledger. Static candidate rows and browser-local approvals are not used.</p>
          </div>

          <div className="panel">
            <h2 className="panel__title">Live MRMF Model Ledger</h2>
            <p className="panel__subtitle">The ledger reads the persisted model catalog, lifecycle evidence, approval trail, and archive retention state through the API.</p>
            <button type="button" className="btn btn--primary" onClick={() => onNavigate?.("model-risk-register")}>
              Open Model Lifecycle Ledger
            </button>
          </div>

          <div className="panel">
            <h2 className="panel__title">Model Execution Telemetry</h2>
            <p className="panel__subtitle">Live model-route counts from the control-center API. Per-model cost and latency are shown only when the API reports them.</p>
            
            <div className="table-container">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Model ID</th>
                    <th>Usage Share</th>
                    <th>Total Requests</th>
                    <th>Average Latency</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {(() => {
                    const rows = controlCenter?.modelCoverage ?? [];
                    const totalRequests = rows.reduce((sum, model) => sum + model.count, 0);
                    if (rows.length === 0) {
                      return (
                        <tr>
                          <td colSpan={5} style={{ color: "var(--text-secondary)", padding: "18px" }}>
                            No live model execution telemetry has been reported by /api/control-center.
                          </td>
                        </tr>
                      );
                    }

                    return rows.map((model) => {
                      const share = totalRequests > 0 ? Number(((model.count / totalRequests) * 100).toFixed(1)) : 0;
                      return (
                        <tr key={model.label}>
                          <td style={{ fontFamily: "var(--font-family-mono)", fontSize: "0.85rem" }}>{model.label}</td>
                          <td>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                              <div className="topology-bar-track" style={{ width: "100px", height: "8px", background: "rgba(255,255,255,0.05)", margin: 0 }}>
                                <div className="topology-bar-fill" style={{ width: `${share}%`, background: "var(--accent-orange)", height: "100%" }}></div>
                              </div>
                              <strong>{share}%</strong>
                            </div>
                          </td>
                          <td>{model.count.toLocaleString()}</td>
                          <td>Not measured per model</td>
                          <td>
                            <span className={`badge badge--${controlCenter?.posture.providersReady ? "success" : "warning"}`}>
                              {controlCenter?.posture.providersReady ? "LIVE" : "UNVERIFIED"}
                            </span>
                          </td>
                        </tr>
                      );
                    });
                  })()}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}




      {/* Floating Toast Notification Container */}
      {typeof document !== "undefined" ? createPortal(
        <div className="toast-container">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast toast--${toast.type}`}>
            <span className="toast__content">{toast.text}</span>
            <button
              type="button"
              className="toast__close"
              onClick={() => setToasts(prev => prev.filter(t => t.id !== toast.id))}
            >
              ✕
            </button>
          </div>
        ))}
      </div>,
        document.body
      ) : null}
    </div>
  );
};
