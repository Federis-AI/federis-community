/**
 * Real NVIDIA Triton Inference Server deploy path — implements
 * {@link DeploymentContract} (model-deployment-provider.ts), the same
 * interface that lets `resolveDeploymentEndpoint` (routes/model-builds.ts)
 * treat this and the standalone vLLM provider interchangeably. Before this
 * file existed, `runtimeTarget: "triton"` was a fully round-tripped
 * contracts/schema/admin-UI value with zero actual deploy behavior —
 * picking it in the UI silently did nothing real unless an operator
 * manually supplied an already-running `endpointUrl`.
 *
 * Serves three real backend flavors from Hugging Face weights, mirroring
 * exactly how `ModelDeploymentProvider.deployBaseModelFromHuggingFace`
 * already works for standalone vLLM (that path is completely untouched by
 * this file — both are independent, real, and usable on their own):
 *   - "vllm": Triton fronting vLLM's own AsyncLLMEngine (an alternative
 *     serving frontend for the exact same engine standalone vLLM uses).
 *   - "pytorch": Triton fronting plain Hugging Face Transformers text
 *     generation.
 *   - "pytorch_diffusion": Triton fronting Hugging Face Diffusers image
 *     generation.
 * The real Python-backend model.py implementations for all three live in
 * the Triton serving image — see that image's documentation for the full
 * I/O contract and the disclosed "never run against a real GPU" limitation
 * shared by every Python-backend model this repo bakes into an image.
 *
 * Uses the same K8sClient + shared orchestration helpers
 * (k8s-serving-helpers.ts) the standalone vLLM provider was refactored to
 * use, so readiness-polling/cleanup/single-GPU-safe-pod-replacement logic
 * is real, shared, already-tested code — not a second hand-copied
 * implementation of the same concerns.
 */
import type { K8sClient } from "./k8s-client.js";
import { ANNOTATION_GPU_MEMORY_GIB, ANNOTATION_MODEL_ID } from "./gpu-scheduling.js";
import { slug, MAX_CONCURRENT_LORA_ADAPTERS, withLoraModuleAttached, type DeploymentContract } from "./model-deployment-provider.js";
import { loraPathFor } from "./vllm-lora-attachment.js";
import { ensureNamespace, applyServingResources, anyPodHealthy, waitForReplacementPodReady, removeServedResource, DEFAULT_SERVING_NAMESPACE } from "./k8s-serving-helpers.js";

// Structured failure categories an operator/UI can branch on instead of
// pattern-matching a free-text message — see model-builds.ts's `triton`
// branch (GPU_CAPACITY_UNAVAILABLE, UNSUPPORTED_CAPABILITY) and the
// classification in deployTritonModel's catch block below (POD_START_FAILED/
// MODEL_LOAD_FAILED/TRITON_NOT_READY/K8S_DEPLOYMENT_FAILED). Never includes
// secrets/tokens/credentials — `details` is limited to the same k8s-helper
// error text already surfaced today, which itself never carries request
// bodies containing HF tokens (those go through secretKeyRef, never
// inlined into a manifest this error text could echo back).
export type TritonDeploymentErrorCategory =
  | "GPU_CAPACITY_UNAVAILABLE"
  | "K8S_DEPLOYMENT_FAILED"
  | "POD_START_FAILED"
  | "TRITON_NOT_READY"
  | "MODEL_LOAD_FAILED"
  | "UNSUPPORTED_BACKEND"
  | "UNSUPPORTED_CAPABILITY"
  | "LORA_UNSUPPORTED"
  | "MODEL_REPOSITORY_ERROR"
  | "INFERENCE_RUNTIME_ERROR";

export class TritonDeploymentError extends Error {
  public readonly category: TritonDeploymentErrorCategory;
  public readonly modelId: string;
  public readonly tritonBackend: TritonBackend | undefined;
  public readonly phase: string;

  public constructor(input: {
    category: TritonDeploymentErrorCategory;
    modelId: string;
    tritonBackend?: TritonBackend;
    phase: string;
    /** Safe diagnostic text only — never a raw secret/token/credential value. */
    details: string;
  }) {
    super(
      `Triton deployment failed: backend=${input.tritonBackend ?? "unknown"} model=${input.modelId} ` +
        `phase=${input.phase} reason=${input.category} details=${input.details}`
    );
    this.name = "TritonDeploymentError";
    this.category = input.category;
    this.modelId = input.modelId;
    this.tritonBackend = input.tritonBackend;
    this.phase = input.phase;
  }
}

// Classifies the k8s-serving-helpers.ts failure text (waitForServedPodReady/
// applyServingResources — shared with vLLM, deliberately NOT modified by
// this file, see that module's own comments) into a TritonDeploymentError
// category, without needing the shared helper to know anything about Triton
// error taxonomy. Falls back to K8S_DEPLOYMENT_FAILED (a plain k8s API
// rejection — bad manifest, RBAC, resource quota) when the message matches
// none of the more specific pod-lifecycle patterns below.
const classifyDeployFailure = (error: unknown): TritonDeploymentErrorCategory => {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("did not become ready within")) return "TRITON_NOT_READY";
  if (message.includes("is crash-looping")) return "MODEL_LOAD_FAILED";
  if (message.includes("failed to start")) return "POD_START_FAILED";
  return "K8S_DEPLOYMENT_FAILED";
};

import { isPerceptionTritonBackend, type TritonBackend } from "@federis/contracts";
export type { TritonBackend };

/** The perception image beside a serving image: same registry and tag, repository name + "-perception". */
export const perceptionImageFor = (servingImage: string): string => {
  const slash = servingImage.lastIndexOf("/");
  const colon = servingImage.indexOf(":", slash + 1);
  return colon === -1 ? `${servingImage}-perception` : `${servingImage.slice(0, colon)}-perception${servingImage.slice(colon)}`;
};

export type TritonModelDeploymentProviderOptions = {
  namespace?: string;
  /** The custom Triton serving image (FEDERIS_TRITON_SERVING_IMAGE); building and pushing it is a manual step this platform doesn't automate. */
  tritonServingImage?: string;
  /** The perception image perception backends (owlv2) run on; defaults to the serving image's name + "-perception", same registry and tag. */
  tritonPerceptionImage?: string;
  awsCredentialsSecretName?: string;
};

// Deliberately only the phases this provider can genuinely observe from the
// outside via the Kubernetes API — not the full 10-phase list an operator
// might imagine (podScheduled/containerStarted/tritonLive aren't separately
// visible through the polling this provider actually does: k8s-serving-
// helpers.ts's waitForServedPodReady only distinguishes "not yet
// Running+ready" from "Running+ready" from "crash-looping/failed", so
// emitting fake fine-grained events for phases we can't actually tell apart
// would be worse than not emitting them — see classifyDeployFailure above
// for the same honesty principle applied to failure categorization).
// "deploymentReady" here covers both "container started" and "model
// loaded" because, with `--model-control-mode=explicit --load-model=<slug>`,
// Triton's own `/v2/health/ready` (what the readinessProbe checks) only
// returns healthy once the explicitly-requested model has actually loaded
// — so a real k8s "pod ready" transition already implies model-loaded here,
// not merely "container started."
export type TritonLifecycleEvent = "deploymentRequested" | "deploymentSubmitted" | "deploymentReady" | "deploymentFailed" | "deploymentCleanedUp";

/**
 * What model deployment needs from a Triton deployment target — the
 * Kubernetes provider below (one Triton server per model, production) or
 * LocalTritonDeploymentProvider (models loaded into one local Triton).
 */
export type TritonDeploymentTarget = {
  deployTritonModel(input: DeployTritonModelInput): Promise<{ endpointUrl: string }>;
  /** Present on a Kubernetes target: pre-deploy GPU/host capacity checks read the cluster through it. */
  readonly k8sClient?: K8sClient;
};

export type DeployTritonModelInput = {
  modelId: string;
  /** Hugging Face Hub repo id — same convention as DeployBaseModelInput.sourceModelId. */
  sourceModelId: string;
  tritonBackend: TritonBackend;
  cpuCores: number;
  memoryGiB: number;
  gpuCount: number;
  tensorParallelSize: number;
  contextLength: number;
  quantization?: string;
  hfTokenSecretName?: string;
  /** Where GPU scheduling placed this model (gpu-scheduling.ts): the node it's pinned to and the GPU memory it's counted at. */
  placement?: { nodeName: string; gpuMemoryGiB: number };
  /** GPU memory this model needs (GiB); the vllm backend turns it into vLLM's gpu_memory_utilization against the card's real memory. */
  gpuMemoryGiB?: number;
  /** Declared input modalities. "image" makes the vllm backend load the model's processor and vLLM's multimodal limits (see vllm_backend/model.py). */
  inputModalities?: Array<"text" | "image" | "video" | "audio">;
  /** Revision/version tag recorded into model_config.json for traceability/rollback — informational only, does not change the on-disk Triton version directory (still "1", the only layout the Python backend contract requires; see buildConfigPbtxt's doc comment). */
  sourceModelRevision?: string;
  /** Structured lifecycle logging hook — see TritonLifecycleEvent's doc comment for which phases are genuinely observable. Never receives secrets (meta is deployment identifiers only). */
  onEvent?: (event: TritonLifecycleEvent, meta: Record<string, unknown>) => void;
};

// Real Triton config.pbtxt content — `backend: "python"` for all three
// flavors (the real, standard way Triton runs a custom Python model
// implementation; the vllm_backend flavor still uses the Python backend
// wrapping vLLM's engine, not Triton's separate native-"vllm"-backend
// project, so this platform only needs one code path for the writer
// below). Every flavor shares the same text_input/text_output contract —
// see the Triton serving image's documentation for why.
export const buildConfigPbtxt = (modelId: string, backend: TritonBackend, gpuCount: number): string => {
  // A perception backend (owlv2) takes its whole request as JSON in text_input.
  const inputs = [`{ name: "text_input", data_type: TYPE_STRING, dims: [ 1 ] }`];
  if (backend === "vllm" || backend === "pytorch") {
    // JSON chat turns ([{role, content}]) — the text backends apply the
    // model's own chat template to them; see vllm_backend/model.py.
    inputs.push(`{ name: "messages", data_type: TYPE_STRING, dims: [ 1 ], optional: true }`);
    inputs.push(`{ name: "stream", data_type: TYPE_BOOL, dims: [ 1 ], optional: true }`);
    // Optional per-request generation overrides — real Triton python-backend
    // input tensors, not just a request-body field (the currently-live
    // TritonInferenceAdapter client doesn't send Triton's real v2 tensor
    // wire format at all — see this file's README's "compatibility layer"
    // note — so these are read defensively; a real v2-protocol client can
    // already use them today, and vllm_backend/pytorch_text_backend's
    // model.py fall back to the previous hardcoded defaults when absent,
    // preserving today's behavior exactly for the existing client).
    inputs.push(`{ name: "temperature", data_type: TYPE_FP32, dims: [ 1 ], optional: true }`);
    inputs.push(`{ name: "max_tokens", data_type: TYPE_INT32, dims: [ 1 ], optional: true }`);
  }
  if (backend === "pytorch_diffusion") {
    // An image to render from (an edit; data URI) and a target shape
    // ("16:9"), sized from the pipeline's own native resolution — see
    // pytorch_diffusion_backend/model.py.
    inputs.push(`{ name: "reference_image", data_type: TYPE_STRING, dims: [ 1 ], optional: true }`);
    inputs.push(`{ name: "aspect_ratio", data_type: TYPE_STRING, dims: [ 1 ], optional: true }`);
  }
  if (backend === "vllm") {
    // JSON Schema for constrained decoding (vLLM structured outputs).
    inputs.push(`{ name: "json_schema", data_type: TYPE_STRING, dims: [ 1 ], optional: true }`);
    inputs.push(`{ name: "lora_name", data_type: TYPE_STRING, dims: [ 1 ], optional: true }`);
  }
  const kind = gpuCount > 0 ? "KIND_GPU" : "KIND_CPU";
  return [
    `name: "${modelId}"`,
    `backend: "python"`,
    // 0 = unbatched: `dims` is the full request shape, matching the
    // gateway's shape [1] tensors and the backends' scalar as_numpy()[0]
    // reads. Any non-zero value makes Triton demand [-1, 1] and 400 every
    // request.
    `max_batch_size: 0`,
    `input [`,
    inputs.map((i) => `  ${i}`).join(",\n"),
    `]`,
    `output [`,
    `  { name: "text_output", data_type: TYPE_STRING, dims: [ 1 ] }`,
    `]`,
    `instance_group [`,
    `  { kind: ${kind}, count: 1 }`,
    `]`
  ].join("\n");
};

export const buildModelConfigJson = (input: DeployTritonModelInput): string =>
  JSON.stringify({
    source_model_id: input.sourceModelId,
    source_model_revision: input.sourceModelRevision ?? null,
    tensor_parallel_size: input.tensorParallelSize,
    // Read by the Python backends at initialize() to fail loudly
    // (MODEL_LOAD_FAILED) when a GPU deployment lands on a node/pod with no
    // CUDA device visible, instead of silently degrading to CPU inference —
    // see pytorch_text_backend/model.py and pytorch_diffusion_backend/
    // model.py's initialize() for the check this field drives.
    gpu_count: input.gpuCount,
    quantization: input.quantization ?? null,
    max_model_len: input.contextLength,
    hf_token_env_var: "HF_TOKEN",
    input_modalities: input.inputModalities ?? ["text"],
    ...(input.gpuMemoryGiB ? { gpu_memory_gib: input.gpuMemoryGiB } : {})
  });

export class TritonModelDeploymentProvider implements DeploymentContract {
  private readonly namespace: string;
  private readonly tritonServingImage: string;
  private readonly tritonPerceptionImage: string;
  private readonly awsCredentialsSecretName: string;
  private readonly ensuredNamespaces = new Set<string>();

  public constructor(
    private readonly client: K8sClient,
    options: TritonModelDeploymentProviderOptions = {}
  ) {
    this.namespace = options.namespace ?? DEFAULT_SERVING_NAMESPACE;
    // Real placeholder, not a working default: this fails a clear ImagePullBackOff until an operator has actually
    // built and pushed the Triton serving image and set this
    // option/config to point at it.
    this.tritonServingImage = options.tritonServingImage ?? "registry.internal/federis-ai/federis-triton-serve:latest";
    this.tritonPerceptionImage = options.tritonPerceptionImage ?? perceptionImageFor(this.tritonServingImage);
    this.awsCredentialsSecretName = options.awsCredentialsSecretName ?? "federis-ai-studio-aws-credentials";
  }

  public get k8sClient(): K8sClient {
    return this.client;
  }

  /**
   * `DeploymentContract.deployBaseModelFromHuggingFace` expects
   * `DeployBaseModelInput` (no `tritonBackend` field) — callers that know
   * they're deploying to Triton call this overload-shaped method directly
   * (resolveDeploymentEndpoint does) rather than going through the
   * interface's narrower type; the interface method below is a thin
   * adapter that defaults tritonBackend to "vllm" so this class still
   * fully satisfies DeploymentContract for any caller that only has the
   * generic interface in hand.
   */
  public async deployTritonModel(input: DeployTritonModelInput): Promise<{ endpointUrl: string }> {
    const name = `triton-model-${slug(input.modelId)}`;
    // Triton's model name — its repository directory and --load-model —
    // must equal config.pbtxt's `name` and the served /v2/models/<id> path:
    // the catalog id itself (path/shell-safe: [A-Za-z0-9._-]). Kubernetes
    // object names above use the slug; "federis-qwen3.5-4b" broke when the
    // directory was slugged too.
    const modelSlug = input.modelId;
    const configPbtxt = buildConfigPbtxt(input.modelId, input.tritonBackend, input.gpuCount);
    const modelConfigJson = buildModelConfigJson(input);

    const deployment = {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        name,
        namespace: this.namespace,
        labels: { app: name, "federis.ai/component": "triton-served-model", "federis.ai/gpu-admission": "enabled" },
        annotations: {
          [ANNOTATION_MODEL_ID]: input.modelId,
          ...(input.placement ? { [ANNOTATION_GPU_MEMORY_GIB]: String(input.placement.gpuMemoryGiB) } : {})
        }
      },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: name } },
        template: {
          metadata: { labels: { app: name, "federis.ai/component": "triton-served-model", "federis.ai/gpu-admission": "enabled" } },
          spec: {
            ...(input.gpuCount > 0
              ? {
                  runtimeClassName: "nvidia",
                  tolerations: [{ key: "nvidia.com/gpu", operator: "Exists", effect: "NoSchedule" }]
                }
              : {}),
            // Pinned to the GPU its memory was admitted against.
            ...(input.placement ? { nodeSelector: { "kubernetes.io/hostname": input.placement.nodeName } } : {}),
            // Unlike vllm-openai (no non-root user baked in — see
            // model-deployment-provider.ts's comments on that constraint),
            // the real nvcr.io/nvidia/tritonserver base image DOES support
            // running as a non-root user — a shared Triton StatefulSet
            // runs with exactly this securityContext successfully.
            // Different image, different constraint — not copying the
            // vLLM exception here would be the actual bug.
            securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: "RuntimeDefault" } },
            volumes: [{ name: "models", emptyDir: {} }],
            initContainers: [
              {
                name: "config-writer",
                image: "busybox:1.36",
                command: [
                  "sh",
                  "-c",
                  `mkdir -p /models/${modelSlug}/1 && ` +
                    `cat > /models/${modelSlug}/config.pbtxt << 'EOF'\n${configPbtxt}\nEOF\n` +
                    `cat > /models/${modelSlug}/1/model_config.json << 'EOF'\n${modelConfigJson}\nEOF\n`
                ],
                volumeMounts: [{ name: "models", mountPath: "/models" }],
                securityContext: { runAsNonRoot: true, runAsUser: 1000, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } }
              }
            ],
            containers: [
              {
                name: "triton",
                image: isPerceptionTritonBackend(input.tritonBackend) ? this.tritonPerceptionImage : this.tritonServingImage,
                // "Always", not "IfNotPresent": tritonServingImage is
                // normally the floating `:latest` tag registry-build-push.sh
                // pushes for federis-triton-serve (see its own comment) —
                // with IfNotPresent, a node that already cached an older
                // `:latest` digest would keep serving it forever after a
                // real rebuild, silently. A pinned immutable tag would be
                // safe under IfNotPresent too, but Always costs one cheap
                // registry HEAD/manifest check per new model deployment
                // (these aren't high-frequency pod churns), so there's no
                // reason to special-case the pinned-tag path differently.
                imagePullPolicy: "Always" as const,
                env: [
                  { name: "FEDERIS_MODEL_SLUG", value: modelSlug },
                  { name: "FEDERIS_TRITON_BACKEND", value: input.tritonBackend },
                  {
                    name: "HF_TOKEN",
                    valueFrom: { secretKeyRef: { name: input.hfTokenSecretName ?? "vllm-hf-token", key: "token", optional: true } }
                  },
                  // Real, confirmed-live bug this fixes: this container runs
                  // as runAsUser: 1000 (securityContext below), but the
                  // federis-triton-serve image's own Dockerfile only chowns
                  // /models and /opt/federis-backends to 1000:1000 — it
                  // never touches /home/triton-server (the NVIDIA base
                  // image's default HOME for that uid). HF_HOME alone
                  // (below) wasn't enough — vLLM has its own separate
                  // internal cache (~/.cache/vllm/modelinfos) that resolves
                  // against $HOME directly, independent of HF_HOME, and
                  // still hit the same unwritable /home/triton-server.
                  // Rather than chase every library's own cache-dir env var
                  // one at a time, HOME itself now points at the `models`
                  // emptyDir (already mounted, already writable — the
                  // config-writer initContainer and this container both
                  // already write into it) — this fixes any library that
                  // defaults off $HOME, not just the ones found so far.
                  { name: "HOME", value: "/models/home" },
                  { name: "HF_HOME", value: "/models/.cache/huggingface" }
                ],
                ports: [{ containerPort: 8000 }, { containerPort: 8001 }, { containerPort: 8002 }],
                volumeMounts: [{ name: "models", mountPath: "/models" }],
                // Real Triton health endpoints — same paths a shared
                // Triton StatefulSet probes on its own server. initialDelay
                // matches the vLLM path's own reasoning: HF weight pulls
                // for larger models are slow.
                readinessProbe: {
                  httpGet: { path: "/v2/health/ready", port: 8000, scheme: "HTTP" },
                  initialDelaySeconds: 120,
                  periodSeconds: 10,
                  timeoutSeconds: 5,
                  failureThreshold: 6,
                  successThreshold: 1
                },
                // Model load (weight download + engine init) can outlast the liveness
                // window below — FLUX.2-klein-4B took ~5 min and failed liveness twice
                // before loading, live. Liveness starts only once this passes; up to
                // 15 min for the first start.
                startupProbe: {
                  httpGet: { path: "/v2/health/live", port: 8000, scheme: "HTTP" },
                  periodSeconds: 10,
                  timeoutSeconds: 5,
                  failureThreshold: 90
                },
                livenessProbe: {
                  httpGet: { path: "/v2/health/live", port: 8000, scheme: "HTTP" },
                  initialDelaySeconds: 180,
                  periodSeconds: 30,
                  timeoutSeconds: 5,
                  failureThreshold: 3,
                  successThreshold: 1
                },
                securityContext: { runAsNonRoot: true, runAsUser: 1000, allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
                // CPU request below the limit on GPU pods: generation runs on
                // the GPU and the CPU mostly idles, while a full-limit
                // request made a second model on a shared (time-sliced)
                // GPU node unschedulable — the 4-vCPU GPU node fits one
                // 2-core request. The limit keeps bursts (tokenization,
                // image preprocessing, weight loading) at full speed.
                resources: {
                  requests: {
                    cpu: String(input.gpuCount > 0 ? Math.max(1, input.tensorParallelSize) : input.cpuCores),
                    memory: `${input.memoryGiB}Gi`,
                    ...(input.gpuCount > 0 ? { "nvidia.com/gpu": String(input.gpuCount) } : {})
                  },
                  limits: {
                    cpu: String(input.cpuCores),
                    memory: `${input.memoryGiB}Gi`,
                    ...(input.gpuCount > 0 ? { "nvidia.com/gpu": String(input.gpuCount) } : {})
                  }
                }
              }
            ]
          }
        }
      }
    };

    const eventMeta = { modelId: input.modelId, sourceModelId: input.sourceModelId, tritonBackend: input.tritonBackend, namespace: this.namespace, deploymentName: name, gpuCount: input.gpuCount };
    input.onEvent?.("deploymentRequested", eventMeta);

    try {
      // Moved inside the try (previously called before this block existed,
      // unclassified) — a namespace-creation failure is a real
      // K8S_DEPLOYMENT_FAILED case too, not a special unstructured one.
      await ensureNamespace(this.client, this.namespace, this.ensuredNamespaces, "triton-serving");
      input.onEvent?.("deploymentSubmitted", eventMeta);
      // Success here already means: (1) Deployment accepted, (2) pod
      // scheduled + container started, (3) Triton's own /v2/health/ready
      // returned healthy — which under --model-control-mode=explicit
      // --load-model=<slug> only happens once the requested model actually
      // finished loading (see TritonLifecycleEvent's doc comment) — so this
      // provider never reports success merely because Kubernetes accepted
      // the Deployment object.
      const result = await applyServingResources(this.client, this.namespace, name, deployment, 8000, {
        endpointPathSuffix: `/v2/models/${input.modelId}`,
        additionalPorts: [
          { name: "grpc", port: 8001 },
          { name: "metrics", port: 8002 }
        ]
      });
      input.onEvent?.("deploymentReady", { ...eventMeta, endpointUrl: result.endpointUrl });
      return result;
    } catch (error) {
      const category = classifyDeployFailure(error);
      input.onEvent?.("deploymentFailed", { ...eventMeta, category });
      throw new TritonDeploymentError({
        category,
        modelId: input.modelId,
        tritonBackend: input.tritonBackend,
        phase: "deployment",
        details: error instanceof Error ? error.message : String(error)
      });
    }
  }

  /** DeploymentContract adapter — see deployTritonModel's doc comment for why this defaults tritonBackend. */
  public async deployBaseModelFromHuggingFace(input: {
    modelId: string;
    sourceModelId: string;
    cpuCores: number;
    memoryGiB: number;
    gpuCount: number;
    tensorParallelSize: number;
    contextLength: number;
    quantization?: string;
    hfTokenSecretName?: string;
  }): Promise<{ endpointUrl: string }> {
    return this.deployTritonModel({ ...input, tritonBackend: "vllm" });
  }

  public async removeBaseModelFromHuggingFace(
    modelId: string,
    onEvent?: (event: TritonLifecycleEvent, meta: Record<string, unknown>) => void
  ): Promise<void> {
    const name = `triton-model-${slug(modelId)}`;
    await removeServedResource(this.client, this.namespace, name);
    onEvent?.("deploymentCleanedUp", { modelId, namespace: this.namespace, deploymentName: name });
  }

  /**
   * LoRA attachment is only real for the "vllm" Triton backend — plain
   * Transformers/Diffusers LoRA loading merges weights into the model
   * rather than serving a separate adapter the way vLLM does, a
   * materially different mechanism this platform doesn't implement (see
   * the Triton serving image's documentation). Rejecting explicitly here rather
   * than silently no-op'ing or attempting something that would silently
   * do nothing on the deployed pod.
   *
   * Mirrors ModelDeploymentProvider.attachStaticLoraModule's real,
   * confirmed-necessary pattern: a static registry file + a lora-sync
   * initContainer + an actual pod replacement (no dynamic hot-reload —
   * that already crash-loops in production for the standalone vLLM path
   * per this repo's own documented lesson, and nothing about Triton's
   * Python backend changes that risk). Since Triton's Deployment has no
   * CLI-args equivalent to vLLM's `--lora-modules` flag to read the
   * "currently attached" state back from, the registry is tracked in a
   * pod-template annotation instead (`federis.ai/lora-registry`,
   * queryable via readNamespacedDeployment, same as vLLM's args parsing
   * serves the same purpose there).
   */
  public async attachStaticLoraModule(input: {
    baseModelId: string;
    loraName: string;
    loraPath: string;
    artifactBucket: string;
  }): Promise<void> {
    if (!input.loraName.trim() || !input.loraPath.trim()) {
      throw new TritonDeploymentError({
        category: "LORA_UNSUPPORTED",
        modelId: input.baseModelId,
        phase: "lora-attach-validation",
        details: `loraName and loraPath must both be non-empty (got loraName="${input.loraName}", loraPath="${input.loraPath}").`
      });
    }

    const name = `triton-model-${slug(input.baseModelId)}`;
    const before = (await this.client.listNamespacedPod(this.namespace, `app=${name}`)) as {
      items: Array<{ metadata: { name: string } }>;
    };
    const oldPodNames = new Set(before.items.map((pod) => pod.metadata.name));

    const current = (await this.client.readNamespacedDeployment(this.namespace, name)) as {
      spec: {
        template: {
          metadata?: { annotations?: Record<string, string> };
          spec: { containers: Array<{ name: string; env?: Array<{ name: string; value?: string }> }> };
        };
      };
    };
    const container = current.spec.template.spec.containers.find((c) => c.name === "triton");
    if (!container) {
      throw new TritonDeploymentError({
        category: "MODEL_REPOSITORY_ERROR",
        modelId: input.baseModelId,
        phase: "lora-attach",
        details: `Deployment ${name} has no "triton" container — is base model ${input.baseModelId} a real Triton deployment?`
      });
    }
    const backendEnv = container.env?.find((e) => e.name === "FEDERIS_TRITON_BACKEND")?.value as TritonBackend | undefined;
    if (backendEnv !== "vllm") {
      throw new TritonDeploymentError({
        category: "LORA_UNSUPPORTED",
        modelId: input.baseModelId,
        tritonBackend: backendEnv,
        phase: "lora-attach",
        details:
          `LoRA attachment is only implemented for the "vllm" Triton backend; model ${input.baseModelId} is deployed with ` +
          `tritonBackend="${backendEnv ?? "unknown"}", which uses a different fine-tuning mechanism not yet built.`
      });
    }

    const existingRegistryJson = current.spec.template.metadata?.annotations?.["federis.ai/lora-registry"];
    const modules = new Map<string, string>();
    if (existingRegistryJson) {
      try {
        const parsed = JSON.parse(existingRegistryJson) as Array<{ name: string; path: string }>;
        for (const entry of parsed) modules.set(entry.name, entry.path);
      } catch {
        // Malformed annotation (shouldn't happen — this platform is the
        // only writer) — treat as empty rather than fail the attach.
      }
    }

    // Same short-circuit vLLM's attachStaticLoraModule uses: a re-attach of
    // an already-registered adapter at the same path against an already-
    // healthy pod produces a byte-identical patch, which Kubernetes never
    // turns into a new pod — waiting for one would hang until the timeout.
    if (modules.get(input.loraName) === input.loraPath && before.items.length > 0) {
      const alreadyHealthy = await anyPodHealthy(this.client, this.namespace, name);
      if (alreadyHealthy) return;
    }

    const updatedModules = withLoraModuleAttached(modules, input.loraName, input.loraPath, MAX_CONCURRENT_LORA_ADAPTERS);
    const registryJson = JSON.stringify([...updatedModules.entries()].map(([n, p]) => ({ name: n, path: p })));

    // Same amazon/aws-cli:2.17.62 S3-copy-then-python2-extract pattern
    // ModelDeploymentProvider.attachStaticLoraModule already uses — see
    // that method's own comments for why (no `tar`/python3 in that image).
    const syncCommands = [...updatedModules.keys()].map((loraName) => {
      const path = loraPathFor(loraName);
      return (
        `mkdir -p ${path} && aws s3 cp s3://${input.artifactBucket}/lora-adapters/${loraName}/artifact.tar.gz /tmp/${loraName}.tar.gz && python2 -c "` +
        `\nimport tarfile\nt = tarfile.open('/tmp/${loraName}.tar.gz')\nfor m in t.getmembers():\n` +
        `    parts = m.name.split('/', 1)\n    if len(parts) == 2 and parts[1]:\n        m.name = parts[1]\n` +
        `        t.extract(m, '${path}')\n"`
      );
    });
    // Also refresh /models/<slug>/1/lora_registry.json — the source
    // vllm_backend/model.py (in the Triton serving image) reads at its next
    // initialize() (i.e. on the replacement pod this patch triggers).
    syncCommands.push(
      `mkdir -p /models/${slug(input.baseModelId)}/1 && cat > /models/${slug(input.baseModelId)}/1/lora_registry.json << 'EOF'\n` +
        `{"adapters": ${registryJson}}\nEOF`
    );

    await this.client.patchNamespacedDeployment(this.namespace, name, {
      spec: {
        template: {
          metadata: { annotations: { "federis.ai/lora-registry": registryJson } },
          spec: {
            volumes: [{ name: "loras", emptyDir: {} }],
            initContainers: [
              {
                name: "lora-sync",
                image: "amazon/aws-cli:2.17.62",
                command: ["sh", "-c", syncCommands.join(" && ")],
                env: [
                  { name: "AWS_ACCESS_KEY_ID", valueFrom: { secretKeyRef: { name: this.awsCredentialsSecretName, key: "access-key-id", optional: true } } },
                  { name: "AWS_SECRET_ACCESS_KEY", valueFrom: { secretKeyRef: { name: this.awsCredentialsSecretName, key: "secret-access-key", optional: true } } },
                  { name: "AWS_SESSION_TOKEN", valueFrom: { secretKeyRef: { name: this.awsCredentialsSecretName, key: "session-token", optional: true } } }
                ],
                volumeMounts: [
                  { name: "loras", mountPath: "/loras" },
                  { name: "models", mountPath: "/models" }
                ],
                // NOT runAsNonRoot: amazon/aws-cli's image has no non-root
                // user baked in — same confirmed-live constraint documented
                // in model-deployment-provider.ts's own lora-sync/
                // fetch-weights init containers.
                securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } }
              }
            ],
            containers: [{ name: "triton", volumeMounts: [{ name: "loras", mountPath: "/loras" }] }]
          }
        }
      }
    });

    await waitForReplacementPodReady(this.client, this.namespace, name, oldPodNames);
  }
}
