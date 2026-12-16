import type { TritonBackend } from "./basic-schemas.js";
import { isOpenAiCompatibleEngine } from "./basic-schemas.js";
/**
 * What a model's serving runtime can physically carry, independent of what
 * the model itself is declared or discovered to support. A vision model
 * deployed on a text-only backend still cannot see images, so a declared
 * `inputModalities: ["image"]` must not be advertised for it.
 */

export type ModalityServingTarget = {
  runtimeTarget?: string;
  tritonBackend?: TritonBackend;
};

export type Modality = "image" | "video" | "audio";

/**
 * false when the runtime cannot carry `modality` in `direction`; undefined
 * when the runtime sets no limit (the declared/discovered capability decides).
 *
 * Triton (per backend of the Triton serving image):
 *   - vllm: text + image input (image parts in `messages`), text output
 *   - pytorch: text only
 *   - pytorch_diffusion: text prompt in, image/video out. It also renders
 *     from a reference image (an edit), which is not reading an image the
 *     way a vision model does — see rendersFromReferenceImages.
 * A Triton record without a backend is the vllm flavor (the deploy adapter's
 * default). Standalone vLLM serves text output only.
 */
export const runtimeSupportsModality = (
  model: ModalityServingTarget,
  modality: Modality,
  direction: "input" | "output"
): boolean | undefined => {
  if (model.runtimeTarget === "triton") {
    const backend = model.tritonBackend ?? "vllm";
    if (direction === "input") return modality === "image" && backend === "vllm";
    return (modality === "image" || modality === "video") && backend === "pytorch_diffusion";
  }
  // vLLM and Ollama models answer in text; images are generated on Triton.
  if (isOpenAiCompatibleEngine(model.runtimeTarget) && direction === "output") return false;
  return undefined;
};

/** The model generates images itself, through its own runtime (a Triton
 * diffusion deployment), rather than through a separate multimodal gateway. */
export const generatesImagesInRuntime = (model: ModalityServingTarget): boolean =>
  model.runtimeTarget === "triton" && model.tritonBackend === "pytorch_diffusion";

/**
 * A model that answers in text: generation (not embedding, detection or
 * transcription), not a diffusion runtime, text among its outputs. What an
 * internal text task (reranking, judging, guarding) can be given.
 */
export const writesText = (model: {
  runtimeTarget?: string | undefined;
  tritonBackend?: TritonBackend | undefined;
  task?: string | undefined;
  outputModalities?: readonly string[] | undefined;
}): boolean =>
  (model.task === undefined || model.task === "generate") &&
  !(model.runtimeTarget === "triton" && model.tritonBackend === "pytorch_diffusion") &&
  (model.outputModalities === undefined || model.outputModalities.includes("text"));

/**
 * The runtime can render from a reference image (an edit): a Triton
 * diffusion deployment. Whether the model itself can use one is its
 * declared/discovered image input (e.g. Hugging Face "image-to-image") —
 * resolveReferenceImageSupport in apps/api. Kept apart from
 * runtimeSupportsModality's image input, which means reading images (vision
 * analysis, uploads, Auto's vision model).
 */
export const rendersFromReferenceImages = (model: ModalityServingTarget): boolean => generatesImagesInRuntime(model);

/**
 * The "Auto" chat model: not a catalog entry but a per-turn pairing of real
 * models — a vision model reads images, a text model writes the answer, an
 * image model renders pictures (apps/api/src/application/smart-model-pairing.ts).
 * Selecting a specific model instead means that one model handles
 * everything, and whatever it can't do is refused.
 */
export const AUTO_MODEL_ID = "auto";

export const isAutoModel = (modelId: string | undefined): boolean => modelId === AUTO_MODEL_ID;

export type LicensePolicy = "ALLOWED" | "EXTERNAL_ONLY" | "REVIEW_REQUIRED";

/**
 * A model license id (SPDX-style, as Hugging Face model cards publish it)
 * against the platform's licensing rules (AGENTS.md): Apache-2.0, MIT and BSD
 * are allowed; AGPL and SSPL only as external integrations; anything else —
 * custom community licenses (Llama, Gemma), OpenRAIL, Creative Commons,
 * GPL, or no license at all — needs review.
 */
export const licensePolicyFor = (license: string | undefined): LicensePolicy => {
  const id = (license ?? "").trim().toLowerCase();
  if (/^(apache-2\.0|apache 2\.0|mit|bsd(-[0-9a-z.-]+)?)$/u.test(id)) return "ALLOWED";
  if (/^(agpl|sspl)/u.test(id)) return "EXTERNAL_ONLY";
  return "REVIEW_REQUIRED";
};

const POLICY_RANK: Record<LicensePolicy, number> = { ALLOWED: 0, EXTERNAL_ONLY: 1, REVIEW_REQUIRED: 2 };

/** The strictest policy across a set of licenses (a provider's models). */
export const strictestLicensePolicy = (licenses: Array<string | undefined>): LicensePolicy =>
  licenses.map(licensePolicyFor).reduce<LicensePolicy>((worst, next) => (POLICY_RANK[next] > POLICY_RANK[worst] ? next : worst), "ALLOWED");
