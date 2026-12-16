import { generatesImagesInRuntime, writesText as writesTextOutput, type ApprovedModelRecord, type ChatModelStatus } from "@federis/contracts";

// Per-turn model pairing for the "Auto" chat model (AUTO_MODEL_ID). Only the
// models this user may use and that are deployable are candidates; which one
// plays which part is decided from each model's real capability data (the
// same declared/discovered modality support + runtime ceiling the chat UI
// gates on), never from a hardcoded list:
//   - answer: a text-generation model. Text specialists rank above vision
//     models — a small vision-language model reads images well but writes
//     other languages poorly (live: Qwen2-VL-2B answered Hinglish in English,
//     and "translated" to Spanish) — then larger models above smaller ones.
//   - vision: a model that can read images, largest first.
//   - image: a model that renders images in its own runtime, largest first.
// A model can hold several parts (a capable VLM with no text specialist
// allowed answers too).

export type PairingModel = Pick<
  ApprovedModelRecord,
  "id" | "runtimeTarget" | "providerModelId" | "task" | "inputModalities" | "outputModalities" | "tritonBackend"
>;

export type ModalitySupportCheck = (
  model: PairingModel,
  modality: "image",
  direction: "input" | "output"
) => Promise<boolean>;

export type ModelPairing = {
  /** Writes the reply. Undefined only when the user has no deployable text model. */
  answerModel?: string;
  /** Describes uploaded images. */
  visionModel?: string;
  /** Renders images in its own runtime (e.g. Triton diffusion). */
  imageModel?: string;
};

const paramsBillion = (model: PairingModel): number => {
  const match = /(\d+(?:\.\d+)?)\s*[Bb](?:illion)?(?:[-_]|$)/u.exec(model.providerModelId || model.id);
  return match?.[1] ? parseFloat(match[1]) : 0;
};

const byParamsDesc = (left: PairingModel, right: PairingModel): number =>
  paramsBillion(right) - paramsBillion(left) || left.id.localeCompare(right.id);

/** A model chat can talk to: generation, not embedding, detection or transcription. */
export const servesChat = (model: { task?: string | undefined }): boolean =>
  model.task === undefined || model.task === "generate";

const writesText = (model: PairingModel): boolean => writesTextOutput(model);

const UNUSABLE: ReadonlySet<ChatModelStatus["state"]> = new Set(["DOWN", "SCALED_DOWN"]);

/**
 * The models Auto may pair from, out of the user's deployable ones: chat
 * models only (no embedding, detection or transcription model), never a
 * guard model (it answers "Yes"/"No" about a risk, not the user), and none
 * that can't serve right now — down, or turned off by an administrator —
 * by the same live status the chat's model picker shows
 * (chat-model-status.ts). A model that is loading, loads on first use or is
 * degraded stays a candidate, ranked after the ready ones.
 */
export const autoCandidates = <M extends PairingModel>(
  models: M[],
  guardModels: ReadonlySet<string>,
  statuses: Readonly<Record<string, ChatModelStatus>>
): { candidates: M[]; notReady: Set<string> } => {
  const candidates = models.filter(
    (model) => servesChat(model) && !guardModels.has(model.id) && !UNUSABLE.has(statuses[model.id]?.state ?? "READY")
  );
  return {
    candidates,
    notReady: new Set(candidates.filter((model) => (statuses[model.id]?.state ?? "READY") !== "READY").map((model) => model.id))
  };
};

export const resolveModelPairing = async (
  candidates: PairingModel[],
  supports: ModalitySupportCheck,
  // Models on a GPU that aren't loaded right now (GPU scheduling): ranked
  // after an equally capable one that is, so Auto doesn't make an exclusive
  // GPU switch models when it doesn't have to.
  unavailable: ReadonlySet<string> = new Set()
): Promise<ModelPairing> => {
  const byAvailability = (left: PairingModel, right: PairingModel): number =>
    Number(unavailable.has(left.id)) - Number(unavailable.has(right.id));
  const withSupport = await Promise.all(
    candidates.map(async (model) => ({
      model,
      imageInput: await supports(model, "image", "input"),
      imageOutput: generatesImagesInRuntime(model) && (await supports(model, "image", "output"))
    }))
  );
  const answer = withSupport
    .filter(({ model }) => writesText(model))
    .sort(
      (left, right) =>
        byAvailability(left.model, right.model) ||
        Number(left.imageInput) - Number(right.imageInput) ||
        byParamsDesc(left.model, right.model)
    )[0];
  const vision = withSupport
    .filter(({ imageInput }) => imageInput)
    .sort((left, right) => byAvailability(left.model, right.model) || byParamsDesc(left.model, right.model))[0];
  const image = withSupport
    .filter(({ imageOutput }) => imageOutput)
    .sort((left, right) => byAvailability(left.model, right.model) || byParamsDesc(left.model, right.model))[0];
  return {
    ...(answer ? { answerModel: answer.model.id } : {}),
    ...(vision ? { visionModel: vision.model.id } : {}),
    ...(image ? { imageModel: image.model.id } : {})
  };
};
