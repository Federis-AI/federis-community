/**
 * Fallback serving path for a fine-tune: a full-weight merged model (not a
 * LoRA/QLoRA adapter) can't attach to an already-running vLLM deployment —
 * it needs its own real Deployment+Service+KEDA ScaledObject. This is the
 * "heavier ... only for merged-weight outputs" path the PRD names; the
 * default path for adapters is attachStaticLoraModule below instead.
 *
 * Uses the exact same K8sClient this package already extended for the AI
 * Studio Kubernetes provider (ai-studio-kubernetes-provider.ts) — same
 * conventions (non-root, seccomp, GPU toleration/runtimeClass).
 */
import type { K8sClient } from "./k8s-client.js";
import { KNOWN_GOOD_VLLM_IMAGE } from "./vllm-image.js";
import { loraPathFor } from "./vllm-lora-attachment.js";
import {
  ensureNamespace,
  applyServingResources,
  anyPodHealthy,
  waitForReplacementPodReady,
  removeServedResource,
  DEFAULT_SERVING_NAMESPACE,
  modelCacheClaimName
} from "./k8s-serving-helpers.js";
import { ANNOTATION_GPU_MEMORY_GIB, ANNOTATION_MODEL_ID } from "./gpu-scheduling.js";

export type ModelDeploymentProviderOptions = {
  namespace?: string;
  /** vLLM image to serve the merged weights with. */
  vllmImage?: string;
  /**
   * Real CPU-serving image for `deployBaseModelFromHuggingFace` when the
   * chosen GPU profile is "CPU Fallback (llama.cpp)" (gpuCount: 0) — see
   * that method's doc comment for why this can't just be vllm-openai with
   * `nvidia.com/gpu` omitted (that image has no CPU inference path at all;
   * it hard-requires CUDA at process start regardless of resource
   * requests). The official llama.cpp server image ships a pure-CPU build.
   */
  cpuServingImage?: string;
  /** vLLM's CPU build, for non-GGUF Hugging Face models on a CPU-only deploy. */
  vllmCpuImage?: string;
  /**
   * `deployMergedModel`'s `fetch-weights` initContainer runs `aws s3 cp` —
   * an Azure AKS pod has no credential source the AWS CLI can resolve on
   * its own. Same `optional: true` convention used everywhere else this
   * repo touches S3 (vllm-router's HF_TOKEN, the trainer's AWS creds): the
   * Deployment still applies without this Secret, only that one `cp` call
   * fails, with a clear reason, instead of every full-deploy being blocked
   * regardless of whether it's ever actually used.
   */
  awsCredentialsSecretName?: string;
};

export type DeployMergedModelInput = {
  modelId: string;
  /** Where the trainer uploaded the merged-weight artifact — an `artifact.tar.gz` by the trainer's packaging convention. */
  artifactUri: string;
  cpuCores: number;
  memoryGiB: number;
  gpuCount: number;
};

/**
 * Closes a Model Factory gap: the
 * "Pull & Deploy Model Weights" admin UI (apps/admin/src/components/ConfigPages.tsx)
 * and its backend (apps/api/src/routes/model-builds.ts) previously only
 * wrote a catalog record claiming a model was deployed at a guessed
 * cluster-DNS URL — never anything real. This is the real path: a
 * Deployment that runs the stock vllm-openai image with `--model
 * <sourceModelId>` directly, so vLLM's own huggingface_hub-backed loader
 * pulls the real weights at pod startup — the same mechanism a shared vLLM
 * router StatefulSet uses,
 * just per-model instead of the platform's one shared coding-model
 * instance.
 */
/** vLLM's --gpu-memory-utilization for a shared GPU: this model's admitted budget as a share of the card. */
/** Host memory a GPU vLLM pod needs only while loading (its limit holds it; its request doesn't). */
export const GPU_LOAD_HEADROOM_GIB = 3;

/** Concurrent sequences a vLLM model on a shared GPU serves at once (vLLM's own default is 256). */
export const SHARED_GPU_MAX_NUM_SEQS = 32;

export const sharedGpuMemoryUtilization = (gpuMemoryGiB: number, cardGiB: number): string =>
  Math.min(0.95, Math.max(0.05, gpuMemoryGiB / cardGiB)).toFixed(2);

export const DEFAULT_VLLM_CPU_IMAGE = "public.ecr.aws/q9t5s3a7/vllm-cpu-release-repo:v0.29.0";
/** How long a CPU-only deploy may take to become ready (download + load on CPU). */
export const CPU_READY_TIMEOUT_MS = 25 * 60 * 1000;

export type DeployBaseModelInput = {
  modelId: string;
  /**
   * CPU-only deploys (gpuCount 0): "llama_cpp" serves a GGUF repo,
   * "vllm_cpu" serves an ordinary (safetensors) Hugging Face repo with
   * vLLM's CPU build. Default llama_cpp.
   */
  cpuEngine?: "llama_cpp" | "vllm_cpu";
  /** vLLM CPU only: KV cache size (VLLM_CPU_KVCACHE_SPACE). */
  cpuKvCacheGiB?: number;
  /** GPU vLLM only: the image to run (vllm-image.ts plan), else the provider default. */
  vllmImage?: string;
  /** GPU vLLM only: retried once if `vllmImage` doesn't come up. */
  vllmFallbackImage?: string;
  /**
   * vLLM (GPU and CPU builds): the tool-call parser for the model's chat
   * template (model-builds.ts hfToolCallParser). vLLM v0.31 serves
   * `tools` with any tool_choice only with --tool-call-parser set; without
   * one, no tool flags are passed (as before).
   */
  toolCallParser?: string;
  /**
   * vLLM: the reasoning parser for a thinking model's chat template — the
   * answer alone in `content`, the reasoning in `reasoning_content`.
   */
  reasoningParser?: string;
  /** vLLM: default chat-template variables (e.g. a thinking model's `enable_thinking: false`). */
  chatTemplateKwargs?: Record<string, unknown>;
  /**
   * Size of a persistent weights cache (k8s-serving-helpers.ts): restarts
   * load the model from disk instead of downloading it again. Without it,
   * the cache is a pod-lifetime emptyDir.
   */
  cacheGiB?: number;
  /** Hugging Face Hub repo id, e.g. "meta-llama/Meta-Llama-3-8B-Instruct". */
  sourceModelId: string;
  cpuCores: number;
  memoryGiB: number;
  gpuCount: number;
  tensorParallelSize: number;
  contextLength: number;
  quantization?: string;
  /**
   * A pre-provisioned Secret (key "token") holding a Hugging Face token for
   * gated repos — same convention/name as
   * statefulset-vllm-router.yaml's `vllm-hf-token`. Optional at the pod
   * level (vLLM starts fine without it for a public repo); this provider
   * doesn't create the Secret itself, same as that manifest doesn't either.
   */
  hfTokenSecretName?: string;
  /**
   * "generate" (default, omitted) is every model this provider served
   * before this field existed — a chat/completion model, launched with no
   * `--task` flag (vLLM's own default) and LoRA attachment enabled.
   * "embed" launches vLLM with `--task embed` for a pooling/encoder model
   * (BGE, e5, gte, Qwen-Embedding, ...) and serves POST /v1/embeddings
   * instead of chat completions — LoRA has no meaning for an embedding
   * model, so `--enable-lora`/`--max-loras`/`--max-lora-rank` are omitted
   * entirely for this task rather than attached to a model that can never
   * use them. The CPU fallback (llama.cpp) path passes `--embedding`
   * instead, llama.cpp's own equivalent flag for serving GGUF embedding
   * models over its `/embedding` endpoint.
   */
  task?: "generate" | "embed";
  /**
   * Where GPU scheduling placed this model (gpu-scheduling.ts): the node
   * it's pinned to, the GPU memory it was admitted at and — on a shared
   * GPU — the card's memory, which turns that budget into vLLM's
   * --gpu-memory-utilization (vLLM otherwise takes 90% of the card).
   */
  placement?: { nodeName: string; gpuMemoryGiB: number; sharedCardGiB?: number };
  /**
   * Real deploy-time multimodal serving support — orthogonal to `task`,
   * since vLLM has no separate "vision" task/runner (a VLM still serves as
   * `task: "generate"`). When set to include "image" or "video", the vLLM
   * branch below adds `--limit-mm-per-prompt` (bounding how many images/
   * videos a single request may attach — unbounded would let one request
   * configure something this deployment's GPU memory can't hold, same
   * rationale as the existing --max-loras bound) and `--trust-remote-code`
   * (current VLM architectures — Qwen2-VL, LLaVA-family — ship custom
   * processor code vLLM must be told to trust). Text-only when omitted,
   * same as every deploy before this field existed. No output-modality
   * flag exists — no runtime target this provider serves generates image/
   * video output, so `outputModalities` isn't consumed here at all; it's
   * catalog metadata only (see ApprovedModelRecordSchema.outputModalities).
   */
  inputModalities?: Array<"text" | "image" | "video" | "audio">;
};

// Must produce a valid DNS-1035 label, not just a DNS-1123 subdomain: the
// same sanitized name is used for both the Deployment (subdomain rules —
// dots allowed) AND the Service (label rules — dots NOT allowed, since a
// Service name becomes a single DNS label in
// <name>.<namespace>.svc.cluster.local). Only replacing underscores left
// dots (e.g. a modelId like "federis-qwen2.5-instruct") untouched —
// Deployment creation silently succeeded while Service creation 422'd on
// "a DNS-1035 label must consist of lower case alphanumeric characters or
// '-'", confirmed live. Collapses any run of invalid characters to a
// single hyphen and trims leading/trailing hyphens so the result is valid
// standalone, regardless of what prefix it's concatenated onto.
export const slug = (id: string): string => {
  const collapsed = id
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-");
  let start = 0;
  while (start < collapsed.length && collapsed.charCodeAt(start) === 45) start += 1;
  let end = collapsed.length;
  while (end > start && collapsed.charCodeAt(end - 1) === 45) end -= 1;
  return collapsed.slice(start, end);
};

// Shared with the vLLM `--max-loras` flag below — withLoraModuleAttached's
// eviction logic needs the exact same number, so it never registers more
// --lora-modules entries than the base deployment can actually hold.
export const MAX_CONCURRENT_LORA_ADAPTERS = 4;

/**
 * Returns a new Map with `name` -> `path` inserted (or moved) to the most
 * recently attached position, evicting the least-recently-attached entries
 * (Map iteration/insertion order) once the result would exceed `maxSize`.
 *
 * Each fine-tune version now registers under its own version-scoped
 * loraName (ai-studio-serving.ts's deriveLoraRegistrationName), so
 * re-attaching a newer version is a genuinely new entry, not a silent
 * no-op over the previous version's still-loaded weights — which also
 * means versions accumulate here across repeated attaches instead of one
 * always overwriting the same slot. Without a capacity bound, enough
 * versions attached over time would eventually exceed --max-loras and vLLM
 * would reject the whole deployment at startup, so the oldest entries are
 * evicted here first instead.
 *
 * A pure function (no I/O) specifically so this eviction/recency logic is
 * directly unit-testable without needing to mock a full Kubernetes API
 * round trip for every case.
 */
export const withLoraModuleAttached = (
  existing: ReadonlyMap<string, string>,
  name: string,
  path: string,
  maxSize: number
): Map<string, string> => {
  const updated = new Map(existing);
  updated.delete(name); // re-insert at the end so it counts as most-recently-attached, not the next eviction candidate
  updated.set(name, path);
  while (updated.size > maxSize) {
    const oldest = updated.keys().next().value;
    if (oldest === undefined) break;
    updated.delete(oldest);
  }
  return updated;
};

const parseS3Uri = (uri: string): { bucket: string; key: string } | undefined => {
  const match = /^s3:\/\/([^/]+)\/(.+)$/u.exec(uri);
  const bucket = match?.[1];
  const key = match?.[2];
  if (!bucket || !key) return undefined;
  return { bucket, key };
};

// Roadmap #11/#12: names the deploy/remove capability this class already
// implements as a formal contract, so a future runtime target (a real
// Triton/Ray Serve deploy path, when one exists — see
// resolveDeploymentEndpoint's explicit "not implemented yet" error for those
// today) has a concrete shape to conform to instead of copying this class's
// k8s-specific internals wholesale. Deliberately named after what this
// class actually does (deploy/remove a base HF pull, attach a LoRA adapter)
// rather than generic deploy/healthCheck/rollback stand-ins with no real
// implementation behind them yet — a contract method with no working
// implementation is worse than no contract.
export type DeploymentContract = {
  deployBaseModelFromHuggingFace(input: DeployBaseModelInput): Promise<{ endpointUrl: string }>;
  removeBaseModelFromHuggingFace(modelId: string): Promise<void>;
  attachStaticLoraModule(input: {
    baseModelId: string;
    loraName: string;
    loraPath: string;
    artifactBucket: string;
  }): Promise<void>;
};

export class ModelDeploymentProvider implements DeploymentContract {
  private readonly namespace: string;
  private readonly vllmImage: string;
  private readonly cpuServingImage: string;
  private readonly vllmCpuImage: string;
  private readonly awsCredentialsSecretName: string;
  private readonly ensuredNamespaces = new Set<string>();

  public constructor(
    private readonly client: K8sClient,
    options: ModelDeploymentProviderOptions = {}
  ) {
    this.namespace = options.namespace ?? DEFAULT_SERVING_NAMESPACE;
    this.vllmImage = options.vllmImage ?? KNOWN_GOOD_VLLM_IMAGE;
    this.cpuServingImage = options.cpuServingImage ?? "ghcr.io/ggml-org/llama.cpp:server";
    // vLLM's official CPU release image (x86 AVX-512; first release with
    // Gemma 4 is 0.20). Separate from the GPU image's version on purpose.
    this.vllmCpuImage = options.vllmCpuImage ?? DEFAULT_VLLM_CPU_IMAGE;
    this.awsCredentialsSecretName = options.awsCredentialsSecretName ?? "federis-ai-studio-aws-credentials";
  }

  /** Exposes the underlying K8sClient so callers (e.g. resolveDeploymentEndpoint's
   * pre-deploy GPU capability check) can query real cluster GPU inventory
   * without this provider needing to own that concern itself. */
  public get k8sClient(): K8sClient {
    return this.client;
  }

  public async deployMergedModel(input: DeployMergedModelInput): Promise<{ endpointUrl: string }> {
    const s3 = parseS3Uri(input.artifactUri);
    if (!s3) {
      throw new Error(`Only s3:// artifact URIs are supported for a full-weight deploy, got: ${input.artifactUri}`);
    }
    await ensureNamespace(this.client, this.namespace, this.ensuredNamespaces);
    const name = `ai-studio-model-${slug(input.modelId)}`;
    const modelPath = "/models/current";

    const deployment = {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        name,
        namespace: this.namespace,
        labels: { app: name, "federis.ai/component": "ai-studio-served-model", "federis.ai/gpu-admission": "enabled" }
      },
      spec: {
        replicas: 1,
        selector: { matchLabels: { app: name } },
        template: {
          metadata: { labels: { app: name, "federis.ai/component": "ai-studio-served-model", "federis.ai/gpu-admission": "enabled" } },
          spec: {
            // Only claim the GPU runtime class/toleration for deploys that
            // actually request a GPU — a CPU-only deploy (gpuCount: 0)
            // would otherwise be forced to tolerate and prefer the single
            // GPU-tainted node, competing for hardware it doesn't need.
            ...(input.gpuCount > 0
              ? {
                  runtimeClassName: "nvidia",
                  tolerations: [{ key: "nvidia.com/gpu", operator: "Exists", effect: "NoSchedule" }]
                }
              : {}),
            // No pod-level runAsNonRoot here: the vllm container below runs
            // vllm/vllm-openai, which has no non-root user baked into the
            // image (no USER directive) — runAsNonRoot:true against it is a
            // hard admission-time rejection (CreateContainerConfigError),
            // not a soft restriction. Matches the known-working vllm-gemma
            // deployment, which also runs with no securityContext.
            volumes: [{ name: "model-weights", emptyDir: {} }],
            // Downloads and extracts the trainer's artifact.tar.gz onto a
            // volume the vLLM container then serves directly from — no
            // separate artifact-sync sidecar needed for this path, unlike
            // the multi-LoRA attach path's disclosed prerequisite.
            initContainers: [
              {
                name: "fetch-weights",
                image: "amazon/aws-cli:2.17.62",
                command: [
                  "sh",
                  "-c",
                  // amazon/aws-cli:2.17.62 (Amazon Linux 2) ships neither
                  // `tar` nor python3 — only python2.7 — so extraction goes
                  // through python2's stdlib tarfile module instead of a
                  // `tar` binary that doesn't exist in this image.
                  `aws s3 cp s3://${s3.bucket}/${s3.key} /tmp/artifact.tar.gz && python2 -c "
import tarfile
t = tarfile.open('/tmp/artifact.tar.gz')
for m in t.getmembers():
    parts = m.name.split('/', 1)
    if len(parts) == 2 and parts[1]:
        m.name = parts[1]
        t.extract(m, '${modelPath}')
"`
                ],
                env: [
                  { name: "AWS_ACCESS_KEY_ID", valueFrom: { secretKeyRef: { name: this.awsCredentialsSecretName, key: "access-key-id", optional: true } } },
                  { name: "AWS_SECRET_ACCESS_KEY", valueFrom: { secretKeyRef: { name: this.awsCredentialsSecretName, key: "secret-access-key", optional: true } } },
                  { name: "AWS_SESSION_TOKEN", valueFrom: { secretKeyRef: { name: this.awsCredentialsSecretName, key: "session-token", optional: true } } }
                ],
                volumeMounts: [{ name: "model-weights", mountPath: modelPath }],
                // NOT runAsNonRoot: confirmed live this is a fatal,
                // permanently-unrecoverable combination — amazon/aws-cli's
                // image has no non-root user baked in, so
                // runAsNonRoot:true makes kubelet reject the container
                // outright ("container has runAsNonRoot and image will run
                // as root"), on every single (re)start, forever. This
                // pattern was copied into attachStaticLoraModule's
                // lora-sync init container below from this exact spot,
                // which had never actually been exercised live either —
                // both had the same latent bug.
                securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } }
              }
            ],
            containers: [
              {
                name: "vllm",
                image: this.vllmImage,
                imagePullPolicy: "IfNotPresent",
                // vllm/vllm-openai's ENTRYPOINT is ["vllm", "serve"] as of
                // v0.14.0 — the model id is a positional arg here, not a
                // --model flag (that flag still works with a deprecation
                // warning through v0.13.x but is slated for removal).
                args: [modelPath, "--served-model-name", input.modelId],
                ports: [{ containerPort: 8000 }],
                volumeMounts: [{ name: "model-weights", mountPath: modelPath }],
                // Without an explicit probe, kubelet marks a container
                // "ready" the instant its process starts — not when vLLM's
                // HTTP server is actually listening. waitForServedPodReady
                // below trusts containerStatuses[].ready, so without this
                // it could report success (and hand back endpointUrl, sync
                // the gateway) while the model is still loading, and the
                // first real request would get connection-refused —
                // exactly what that function's own comment says it exists
                // to prevent. Matches vllm-gemma's real, working probes.
                readinessProbe: {
                  httpGet: { path: "/health", port: 8000, scheme: "HTTP" },
                  initialDelaySeconds: 120,
                  periodSeconds: 10,
                  timeoutSeconds: 5,
                  failureThreshold: 3,
                  successThreshold: 1
                },
                // Model load (weight download + engine init) can outlast the liveness
                // window below — FLUX.2-klein-4B took ~5 min and failed liveness twice
                // before loading, live. Liveness starts only once this passes; up to
                // 15 min for the first start.
                startupProbe: {
                  httpGet: { path: "/health", port: 8000, scheme: "HTTP" },
                  periodSeconds: 10,
                  timeoutSeconds: 5,
                  failureThreshold: 90
                },
                livenessProbe: {
                  httpGet: { path: "/health", port: 8000, scheme: "HTTP" },
                  initialDelaySeconds: 300,
                  periodSeconds: 30,
                  timeoutSeconds: 5,
                  failureThreshold: 3,
                  successThreshold: 1
                },
                resources: {
                  requests: {
                    cpu: String(input.cpuCores),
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

    return applyServingResources(this.client, this.namespace, name, deployment);
  }

  /**
   * See {@link DeployBaseModelInput}'s doc comment — this is the real
   * implementation behind the Model Factory's "Pull & Deploy Model Weights"
   * UI/route for `runtimeTarget: "vllm"`. No initContainer, no S3: vLLM's
   * own `--model` flag does a real live pull from Hugging Face Hub at pod
   * startup, same as statefulset-vllm-router.yaml. Unlike that manifest's
   * dedicated 500Gi PVC, this uses an `emptyDir` cache per model — simpler,
   * genuinely correct, but means a pod restart re-downloads the weights;
   * a real, disclosed tradeoff for a per-model deploy path, not hidden.
   *
   * `input.gpuCount === 0` (the admin UI's "CPU Fallback (llama.cpp)" GPU
   * profile) branches to a genuinely different container spec instead of
   * just omitting the `nvidia.com/gpu` resource request from the vllm one:
   * `vllm/vllm-openai` has no CPU inference path at all — it initializes
   * CUDA unconditionally at process start and crashes immediately with no
   * GPU visible, confirmed by this cluster's actual node taints (a
   * gpuCount: 0 pod can't even schedule onto the tainted GPU node, so it
   * would land on a plain worker with zero GPUs to find). The official
   * llama.cpp server image ships a real CPU build and can pull a
   * Hugging-Face-hosted GGUF directly via its own `-hf` flag, the same
   * "let the serving runtime do its own real pull" pattern as the vLLM
   * path above — no separate conversion step invented here. This is a
   * real, disclosed constraint of the CPU path, not silently papered
   * over: `sourceModelId` must be a GGUF-format repo (e.g.
   * "Qwen/Qwen2.5-1.5B-Instruct-GGUF"), since llama.cpp can't load raw
   * safetensors — a plain fp16 HF repo id that works for the GPU/vLLM
   * path will not work here.
   */
  public async deployBaseModelFromHuggingFace(
    input: DeployBaseModelInput
  ): Promise<{ endpointUrl: string; vllmImage?: string; vllmFallbackReason?: string }> {
    const gpuVllm = input.gpuCount > 0;
    const image = gpuVllm ? input.vllmImage ?? this.vllmImage : undefined;
    try {
      const { endpointUrl } = await this.deployBaseModelWithImage(input, image);
      return { endpointUrl, ...(image ? { vllmImage: image } : {}) };
    } catch (error) {
      // A newer vLLM release that didn't come up: once more on the release
      // already proven on this cluster (the failed attempt's resources are
      // removed by applyServingResources).
      if (!gpuVllm || !input.vllmFallbackImage || input.vllmFallbackImage === image) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      const { endpointUrl } = await this.deployBaseModelWithImage(input, input.vllmFallbackImage);
      return { endpointUrl, vllmImage: input.vllmFallbackImage, vllmFallbackReason: `${image} didn't start (${reason})` };
    }
  }

  private async deployBaseModelWithImage(input: DeployBaseModelInput, gpuVllmImage: string | undefined): Promise<{ endpointUrl: string }> {
    await ensureNamespace(this.client, this.namespace, this.ensuredNamespaces);
    const name = `model-factory-${slug(input.modelId)}`;
    const isVllmCpu = input.gpuCount === 0 && input.cpuEngine === "vllm_cpu";
    const isCpuFallback = input.gpuCount === 0 && !isVllmCpu;
    const port = isCpuFallback ? 8080 : 8000;

    const container = isVllmCpu
      ? {
          // An ordinary Hugging Face repo on CPU: vLLM's CPU build loads the
          // same safetensors the GPU path does (bf16 on AVX-512/AMX nodes).
          name: "vllm",
          image: this.vllmCpuImage,
          imagePullPolicy: "IfNotPresent" as const,
          command: ["vllm", "serve"],
          args: [
            input.sourceModelId,
            "--served-model-name", input.modelId,
            "--max-model-len", String(input.contextLength),
            "--download-dir", "/models/cache",
            "--dtype", "bfloat16",
            ...(input.task === "embed" ? ["--runner", "pooling"] : []),
            ...(input.toolCallParser && input.task !== "embed" ? ["--enable-auto-tool-choice", "--tool-call-parser", input.toolCallParser] : []),
            ...(input.reasoningParser && input.task !== "embed" ? ["--reasoning-parser", input.reasoningParser] : []),
            ...(input.chatTemplateKwargs && input.task !== "embed" ? ["--default-chat-template-kwargs", JSON.stringify(input.chatTemplateKwargs)] : []),
            ...(input.inputModalities?.includes("image") || input.inputModalities?.includes("video")
              ? [
                  // JSON: vLLM parses dict-valued flags with json.loads
                  // (v0.14 through v0.31) — "image=4" fails to parse.
                  "--limit-mm-per-prompt",
                  JSON.stringify({
                    ...(input.inputModalities.includes("image") ? { image: 4 } : {}),
                    ...(input.inputModalities.includes("video") ? { video: 1 } : {})
                  }),
                  "--trust-remote-code"
                ]
              : [])
          ],
          ports: [{ containerPort: port }],
          volumeMounts: [
            { name: "model-cache", mountPath: "/models/cache" },
            { name: "dshm", mountPath: "/dev/shm" }
          ],
          env: [
            {
              name: "HF_TOKEN",
              valueFrom: { secretKeyRef: { name: input.hfTokenSecretName ?? "vllm-hf-token", key: "token", optional: true } }
            },
            { name: "HF_HOME", value: "/models/cache/huggingface" },
            { name: "VLLM_CPU_KVCACHE_SPACE", value: String(input.cpuKvCacheGiB ?? 2) }
          ],
          readinessProbe: {
            httpGet: { path: "/health", port, scheme: "HTTP" },
            initialDelaySeconds: 120,
            periodSeconds: 10,
            timeoutSeconds: 5,
            failureThreshold: 3,
            successThreshold: 1
          },
          // Download + load on CPU is slower than on a GPU: up to 25 min (CPU_READY_TIMEOUT_MS).
          startupProbe: {
            httpGet: { path: "/health", port, scheme: "HTTP" },
            periodSeconds: 10,
            timeoutSeconds: 5,
            failureThreshold: 150
          },
          livenessProbe: {
            httpGet: { path: "/health", port, scheme: "HTTP" },
            initialDelaySeconds: 300,
            periodSeconds: 30,
            timeoutSeconds: 5,
            failureThreshold: 3,
            successThreshold: 1
          },
          resources: {
            requests: { cpu: String(input.cpuCores), memory: `${input.memoryGiB}Gi` },
            limits: { cpu: String(input.cpuCores), memory: `${input.memoryGiB}Gi` }
          }
        }
      : isCpuFallback
      ? {
          name: "llama-cpp",
          image: this.cpuServingImage,
          imagePullPolicy: "IfNotPresent" as const,
          // llama.cpp's own `-hf` downloader — same real-pull-at-startup
          // convention as vLLM's `--model`, just for GGUF instead of
          // safetensors. `--cache-reuse 0` avoids depending on any state
          // surviving pod restarts, matching the emptyDir tradeoff below.
          args: [
            "-hf", input.sourceModelId,
            "--host", "0.0.0.0",
            "--port", String(port),
            "--ctx-size", String(input.contextLength),
            "--alias", input.modelId,
            // llama.cpp's server only exposes POST /embedding (and the
            // OpenAI-compatible /v1/embeddings alias) when started with
            // this flag — without it, an embedding-task deploy would come
            // up healthy (the /health probe below doesn't touch this) but
            // 501 on every actual embedding request.
            ...(input.task === "embed" ? ["--embedding"] : [])
          ],
          ports: [{ containerPort: port }],
          volumeMounts: [{ name: "model-cache", mountPath: "/root/.cache" }],
          env: [
            {
              name: "HF_TOKEN",
              valueFrom: { secretKeyRef: { name: input.hfTokenSecretName ?? "vllm-hf-token", key: "token", optional: true } }
            }
          ],
          readinessProbe: {
            httpGet: { path: "/health", port, scheme: "HTTP" },
            initialDelaySeconds: 60,
            periodSeconds: 10,
            timeoutSeconds: 5,
            failureThreshold: 3,
            successThreshold: 1
          },
          // Model load (weight download + engine init) can outlast the liveness
          // window below — FLUX.2-klein-4B took ~5 min and failed liveness twice
          // before loading, live. Liveness starts only once this passes; up to
          // 25 min for the first start on CPU (CPU_READY_TIMEOUT_MS).
          startupProbe: {
            httpGet: { path: "/health", port, scheme: "HTTP" },
            periodSeconds: 10,
            timeoutSeconds: 5,
            failureThreshold: 150
          },
          livenessProbe: {
            httpGet: { path: "/health", port, scheme: "HTTP" },
            initialDelaySeconds: 180,
            periodSeconds: 30,
            timeoutSeconds: 5,
            failureThreshold: 3,
            successThreshold: 1
          },
          resources: {
            requests: { cpu: String(input.cpuCores), memory: `${input.memoryGiB}Gi` },
            limits: { cpu: String(input.cpuCores), memory: `${input.memoryGiB}Gi` }
          }
        }
      : {
          name: "vllm",
          image: gpuVllmImage ?? this.vllmImage,
          imagePullPolicy: "IfNotPresent" as const,
          // Explicit, not the image's ENTRYPOINT: release variants differ
          // (e.g. a non-root build's wrapper script).
          command: ["vllm", "serve"],
          args: [
            // vllm/vllm-openai's ENTRYPOINT is ["vllm", "serve"] as of
            // v0.14.0 — the model id is a positional arg, not a --model
            // flag (that flag still works with a deprecation warning
            // through v0.13.x but is slated for removal).
            input.sourceModelId,
            "--served-model-name", input.modelId,
            "--tensor-parallel-size", String(input.tensorParallelSize),
            "--max-model-len", String(input.contextLength),
            "--download-dir", "/models/cache",
            // vLLM defaults to "generate" (chat/completions) when --runner is
            // omitted, so a plain chat deploy (the only case that existed
            // before this field) passes nothing here, unchanged. "pooling"
            // switches the engine into pooling mode and serves POST
            // /v1/embeddings — an encoder model started without this flag
            // fails at load time (vLLM can't run text generation forward
            // passes against a pooling-only architecture), not gracefully.
            // NOTE: this flag was named --task through v0.13.x and renamed
            // to --runner (with values auto/draft/generate/pooling) in
            // v0.14.x+ — confirmed live via `vllm serve --help=ModelConfig`
            // against v0.13.0's image; --task is rejected outright as an
            // unrecognized argument on v0.14.0+.
            ...(input.task === "embed" ? ["--runner", "pooling"] : []),
            // LoRA attachment is meaningless for an embedding model (there
            // is no fine-tune-as-adapter serving path for encoders in this
            // platform), so skip it entirely for that task rather than
            // register a capability this deployment can never use. Without
            // these, a *chat* deployment never registers
            // /v1/load_lora_adapter at all — a fine-tune whose base model
            // this deployment serves can never attach as a LoRA adapter
            // (VllmMultiLoraAttachmentService gets a 404 "Not Found",
            // confirmed live). max-loras/max-lora-rank are
            // generous-but-bounded defaults, not unlimited: enough headroom
            // for several concurrently-attached fine-tunes of this base
            // model without letting one runaway request configure
            // something this deployment's GPU memory can't actually hold.
            ...(input.task === "embed"
              ? []
              : ["--enable-lora", "--max-loras", String(MAX_CONCURRENT_LORA_ADAPTERS), "--max-lora-rank", "64"]),
            ...(input.toolCallParser && input.task !== "embed" ? ["--enable-auto-tool-choice", "--tool-call-parser", input.toolCallParser] : []),
            ...(input.reasoningParser && input.task !== "embed" ? ["--reasoning-parser", input.reasoningParser] : []),
            ...(input.chatTemplateKwargs && input.task !== "embed" ? ["--default-chat-template-kwargs", JSON.stringify(input.chatTemplateKwargs)] : []),
            ...(input.quantization ? ["--quantization", input.quantization] : []),
            ...(input.placement?.sharedCardGiB
              ? [
                  "--gpu-memory-utilization", sharedGpuMemoryUtilization(input.placement.gpuMemoryGiB, input.placement.sharedCardGiB),
                  // A share of the card is budgeted for a few concurrent
                  // conversations; vLLM's default 256 concurrent sequences
                  // can't fit it — a hybrid (Mamba) model like Qwen3.5 needs a
                  // fixed cache block per sequence and refused to start (71
                  // blocks at 0.64 of an A10G, live).
                  "--max-num-seqs", String(SHARED_GPU_MAX_NUM_SEQS)
                ]
              : []),
            // Multimodal serving: bounds are deliberately fixed, not admin-
            // configurable, same reasoning as --max-loras above — generous
            // enough for real multi-image prompts without letting a request
            // ask for more than this deployment's GPU memory can hold.
            ...(input.inputModalities?.includes("image") || input.inputModalities?.includes("video")
              ? [
                  // JSON: vLLM parses dict-valued flags with json.loads
                  // (v0.14 through v0.31) — "image=4" fails to parse.
                  "--limit-mm-per-prompt",
                  JSON.stringify({
                    ...(input.inputModalities.includes("image") ? { image: 4 } : {}),
                    ...(input.inputModalities.includes("video") ? { video: 1 } : {})
                  }),
                  "--trust-remote-code"
                ]
              : [])
          ],
          ports: [{ containerPort: port }],
          // "loras" mounted here even though nothing populates it until a
          // fine-tune is actually attached (attachStaticLoraModule adds the
          // lora-sync init container that fills it) — included from deploy
          // time so that first attach only ever needs to patch args/env/
          // initContainers, never volumes/volumeMounts too.
          volumeMounts: [
            { name: "model-cache", mountPath: "/models/cache" },
            { name: "loras", mountPath: "/loras" }
          ],
          env: [
            {
              name: "HF_TOKEN",
              valueFrom: { secretKeyRef: { name: input.hfTokenSecretName ?? "vllm-hf-token", key: "token", optional: true } }
            },
            { name: "HF_HOME", value: "/models/cache/huggingface" }
            // Deliberately NOT setting VLLM_ALLOW_RUNTIME_LORA_UPDATING here
            // — that unlocks vLLM's *dynamic* /v1/load_lora_adapter HTTP
            // endpoint, which vLLM's own startup log calls out as "ONLY
            // [for] local development", and which confirmed live left this
            // exact deployment crash-looping after one real attach/detach
            // cycle. A fine-tune is attached as a static --lora-modules
            // entry instead (attachStaticLoraModule below), which needs a
            // real redeploy but doesn't depend on that unstable feature.
          ],
          // See the matching comment in deployMergedModel above.
          readinessProbe: {
            httpGet: { path: "/health", port, scheme: "HTTP" },
            initialDelaySeconds: 120,
            periodSeconds: 10,
            timeoutSeconds: 5,
            failureThreshold: 3,
            successThreshold: 1
          },
          // Model load (weight download + engine init) can outlast the liveness
          // window below — FLUX.2-klein-4B took ~5 min and failed liveness twice
          // before loading, live. Liveness starts only once this passes; up to
          // 15 min for the first start.
          startupProbe: {
            httpGet: { path: "/health", port, scheme: "HTTP" },
            periodSeconds: 10,
            timeoutSeconds: 5,
            failureThreshold: 90
          },
          livenessProbe: {
            httpGet: { path: "/health", port, scheme: "HTTP" },
            initialDelaySeconds: 300,
            periodSeconds: 30,
            timeoutSeconds: 5,
            failureThreshold: 3,
            successThreshold: 1
          },
          resources: {
            requests: {
              // The GPU does the work: a core per GPU shard requested, bursting
              // to the limit (as Triton GPU pods do), so models can share a
              // small GPU node (a g5.xlarge has 4 vCPUs).
              cpu: String(input.gpuCount > 0 ? Math.max(1, input.tensorParallelSize) : input.cpuCores),
              // A GPU pod's steady state (the limit less its load-time
              // headroom) is what it reserves: two models fit a 16 GB GPU
              // node, each still bursting to its limit while it loads.
              memory: `${input.gpuCount > 0 ? Math.max(4, input.memoryGiB - GPU_LOAD_HEADROOM_GIB) : input.memoryGiB}Gi`,
              ...(input.gpuCount > 0 ? { "nvidia.com/gpu": String(input.gpuCount) } : {})
            },
            limits: {
              cpu: String(input.cpuCores),
              memory: `${input.memoryGiB}Gi`,
              ...(input.gpuCount > 0 ? { "nvidia.com/gpu": String(input.gpuCount) } : {})
            }
          }
        };

    const deployment = {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: {
        name,
        namespace: this.namespace,
        labels: { app: name, "federis.ai/component": "model-factory-served-model", "federis.ai/gpu-admission": "enabled" },
        annotations: {
          [ANNOTATION_MODEL_ID]: input.modelId,
          ...(input.placement ? { [ANNOTATION_GPU_MEMORY_GIB]: String(input.placement.gpuMemoryGiB) } : {}),
          ...(gpuVllmImage ? { "federis.ai/vllm-image": gpuVllmImage } : {})
        }
      },
      spec: {
        replicas: 1,
        // A ReadWriteOnce weights cache can't be mounted by the old and new
        // pod at once.
        ...(input.cacheGiB ? { strategy: { type: "Recreate" } } : {}),
        selector: { matchLabels: { app: name } },
        template: {
          metadata: { labels: { app: name, "federis.ai/component": "model-factory-served-model", "federis.ai/gpu-admission": "enabled" } },
          spec: {
            // Pinned to the GPU its memory was admitted against.
            ...(input.placement ? { nodeSelector: { "kubernetes.io/hostname": input.placement.nodeName } } : {}),
            // See the matching comment in deployMergedModel above — a
            // gpuCount: 0 (CPU fallback) pod omits the toleration, so it
            // can't schedule onto the tainted GPU node at all, only the
            // plain worker nodes — exactly where a CPU-only container
            // belongs.
            ...(input.gpuCount > 0
              ? {
                  runtimeClassName: "nvidia",
                  tolerations: [{ key: "nvidia.com/gpu", operator: "Exists", effect: "NoSchedule" }]
                }
              : {}),
            // See the matching comment in deployMergedModel above — no
            // pod-level runAsNonRoot here for the same reason (neither
            // vllm-openai nor the llama.cpp server image ship a non-root
            // user).
            volumes: [
              input.cacheGiB
                ? { name: "model-cache", persistentVolumeClaim: { claimName: modelCacheClaimName(name) } }
                : { name: "model-cache", emptyDir: {} },
              // vLLM on GPU only (LoRA attach has no meaning on the CPU
              // paths) — see the matching volumeMount comment above.
              ...(input.gpuCount > 0 ? [{ name: "loras", emptyDir: {} }] : []),
              // vLLM's CPU engine works through shared memory; counted in
              // the pod's memory request (model-builds.ts sizing).
              ...(isVllmCpu ? [{ name: "dshm", emptyDir: { medium: "Memory", sizeLimit: "512Mi" } }] : [])
            ],
            containers: [container]
          }
        }
      }
    };

    return applyServingResources(this.client, this.namespace, name, deployment, port, {
      ...(input.cacheGiB ? { cacheGiB: input.cacheGiB } : {}),
      // Download + load on CPU is slower than on a GPU (see the startup probes).
      ...(input.gpuCount === 0 ? { readyTimeoutMs: CPU_READY_TIMEOUT_MS } : {})
    });
  }

  /**
   * Registers a fine-tune as a *static* LoRA module on an already-running
   * base model's vLLM deployment (`--lora-modules name=path ...`), instead
   * of vLLM's dynamic /v1/load_lora_adapter HTTP endpoint —
   * VllmMultiLoraAttachmentService used to call that directly, but vLLM's
   * own startup log is explicit that dynamic runtime LoRA loading "should
   * ONLY be used for local development", and confirmed live: using it left
   * a real base-model deployment crash-looping (stuck "Address already in
   * use" on every restart) after one real attach/detach cycle. The static
   * path trades instant hot-attach for an actual redeploy (a real, brief
   * restart of the base model, unavoidable on this cluster's single GPU —
   * see the old-pod-deletion step below), but doesn't depend on a feature
   * vLLM itself says isn't production-safe.
   *
   * Also confirmed live (a second real bug, on top of the first): getting
   * this far still wasn't enough — vLLM crash-looped again even with the
   * static flag, because `--lora-modules` pointed at `/loras/<id>` and
   * *nothing on this Deployment ever put anything there*. The
   * `lora-adapter-sync` sidecar this design originally assumed only exists
   * in a separate, never-actually-deployed manifest
   * (rayservice-federis-vllm.yaml, since removed). This method now also (re)builds a
   * `lora-sync` init container — same recipe as deployMergedModel's
   * `fetch-weights` init container above — that downloads and extracts
   * every currently-attached adapter's staged S3 artifact onto the shared
   * `loras` volume before vLLM starts, every pod start (so a crash-restart
   * re-populates it fresh rather than trusting emptyDir contents to
   * survive).
   */
  public async attachStaticLoraModule(input: {
    baseModelId: string;
    loraName: string;
    loraPath: string;
    /** Bucket the artifact was staged to (VllmLoraArtifactStager.stage's destination) — same bucket for every adapter today, by convention (see that class's own doc comment). */
    artifactBucket: string;
  }): Promise<void> {
    const name = `model-factory-${slug(input.baseModelId)}`;
    const before = (await this.client.listNamespacedPod(this.namespace, `app=${name}`)) as {
      items: Array<{ metadata: { name: string } }>;
    };
    const oldPodNames = new Set(before.items.map((pod) => pod.metadata.name));

    const current = (await this.client.readNamespacedDeployment(this.namespace, name)) as {
      spec: { template: { spec: { containers: Array<{ name: string; args?: string[] }> } } };
    };
    const container = current.spec.template.spec.containers.find((c) => c.name === "vllm");
    if (!container) {
      throw new Error(`Deployment ${name} has no "vllm" container — is base model ${input.baseModelId} a vLLM (not CPU-fallback) deployment?`);
    }

    // Parse any existing --lora-modules entries (vLLM 0.6.x CLI: the flag
    // takes one or more "name=path" tokens, terminated by the next --flag or
    // end of args) so re-attaching preserves every previously-attached
    // adapter, not just the one being added now. This same map is also the
    // single source of truth for which adapters the sync init container
    // below needs to fetch — loraPath is always loraPathFor(loraName)
    // (`/loras/<loraName>`) and the S3 key is always the same
    // `lora-adapters/<loraName>/artifact.tar.gz` convention
    // VllmLoraArtifactStager.stage stages to, so no separate persisted
    // adapter registry is needed.
    const args = [...(container.args ?? [])];
    const flagIndex = args.indexOf("--lora-modules");
    const modules = new Map<string, string>();
    if (flagIndex >= 0) {
      let i = flagIndex + 1;
      while (i < args.length && !args[i]!.startsWith("--")) {
        const [moduleName, modulePath] = args[i]!.split("=");
        if (moduleName && modulePath) modules.set(moduleName, modulePath);
        i++;
      }
      args.splice(flagIndex, i - flagIndex);
    }
    // Re-attaching an adapter that's already registered at the same path
    // produces a byte-identical Deployment patch — Kubernetes then never
    // creates a new ReplicaSet/pod (the template hash is unchanged), so
    // waitForReplacementPodReady below would wait the full timeout for a
    // new pod that will never appear and fail with a misleading "did not
    // become ready" error, even though the adapter is already serving.
    // Confirmed live: a re-click of "Attach as LoRA" on an already-attached
    // model failed exactly this way. Short-circuit once the currently
    // running pod(s) are actually healthy.
    if (modules.get(input.loraName) === input.loraPath && before.items.length > 0) {
      const alreadyHealthy = await anyPodHealthy(this.client, this.namespace, name);
      if (alreadyHealthy) return;
    }

    const updatedModules = withLoraModuleAttached(modules, input.loraName, input.loraPath, MAX_CONCURRENT_LORA_ADAPTERS);
    args.push("--lora-modules", ...[...updatedModules.entries()].map(([moduleName, modulePath]) => `${moduleName}=${modulePath}`));

    // amazon/aws-cli:2.17.62 (Amazon Linux 2) ships neither `tar` nor
    // python3 — only python2.7 — so extraction goes through python2's
    // stdlib tarfile module instead of a `tar` binary that doesn't exist
    // in this image (confirmed live: "sh: tar: command not found").
    const syncCommands = [...updatedModules.keys()].map((loraName) => {
      const path = loraPathFor(loraName);
      return `mkdir -p ${path} && aws s3 cp s3://${input.artifactBucket}/lora-adapters/${loraName}/artifact.tar.gz /tmp/${loraName}.tar.gz && python2 -c "
import tarfile
t = tarfile.open('/tmp/${loraName}.tar.gz')
for m in t.getmembers():
    parts = m.name.split('/', 1)
    if len(parts) == 2 and parts[1]:
        m.name = parts[1]
        t.extract(m, '${path}')
"`;
    });

    await this.client.patchNamespacedDeployment(this.namespace, name, {
      spec: {
        template: {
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
                volumeMounts: [{ name: "loras", mountPath: "/loras" }],
                // NOT runAsNonRoot: confirmed live this is a fatal,
                // permanently-unrecoverable combination — amazon/aws-cli's
                // image has no non-root user baked in, so
                // runAsNonRoot:true makes kubelet reject the container
                // outright ("container has runAsNonRoot and image will run
                // as root"), on every single (re)start, forever. This
                // pattern was copied into attachStaticLoraModule's
                // lora-sync init container below from this exact spot,
                // which had never actually been exercised live either —
                // both had the same latent bug.
                securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } }
              }
            ],
            containers: [
              {
                name: "vllm",
                args,
                volumeMounts: [{ name: "loras", mountPath: "/loras" }],
                // Strategic-merge "delete by key" directive — removes the
                // dynamic-loading toggle if a previous attach left it set,
                // rather than leaving a footgun vLLM itself warns against.
                env: [{ name: "VLLM_ALLOW_RUNTIME_LORA_UPDATING", $patch: "delete" }]
              }
            ]
          }
        }
      }
    });

    await waitForReplacementPodReady(this.client, this.namespace, name, oldPodNames);
  }

  public async removeMergedModel(modelId: string): Promise<void> {
    await removeServedResource(this.client, this.namespace, `ai-studio-model-${slug(modelId)}`);
  }

  public async removeBaseModelFromHuggingFace(modelId: string): Promise<void> {
    await removeServedResource(this.client, this.namespace, `model-factory-${slug(modelId)}`);
  }
}
