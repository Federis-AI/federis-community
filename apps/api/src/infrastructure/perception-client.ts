import {
  buildTritonInferRequestBody,
  DetectionSchema,
  readTritonTextOutput,
  resolveTritonInferUrl,
  type Detection
} from "@federis/contracts";
import { z } from "zod/v3";

// Calls perception models deployed on federis-triton-serve's perception
// image: the JSON request goes in text_input and the JSON result comes back
// in text_output (owlv2_backend: detection, whisper_backend: transcription —
// see each backend's docstring).

export class PerceptionModelError extends Error {
  constructor(modelId: string, detail: string) {
    super(`The model ${modelId} could not process the input: ${detail}`);
    this.name = "PerceptionModelError";
  }
}

type PerceptionTarget = { endpointUrl: string; modelId: string; fetcher: typeof fetch; timeoutMs: number };

const invokePerceptionModel = async <T>(target: PerceptionTarget, request: unknown, schema: z.ZodType<T>): Promise<T> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), target.timeoutMs);
  try {
    const response = await target.fetcher(resolveTritonInferUrl(target.endpointUrl, target.modelId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildTritonInferRequestBody({ prompt: JSON.stringify(request), textInputOnly: true })),
      signal: controller.signal
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new PerceptionModelError(target.modelId, `the model endpoint returned ${response.status}${detail ? `: ${detail}` : ""}.`);
    }
    const text = readTritonTextOutput(await response.json());
    if (!text) throw new PerceptionModelError(target.modelId, "the model returned no output.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PerceptionModelError(target.modelId, "the model's output is not JSON.");
    }
    const result = schema.safeParse(parsed);
    if (!result.success) throw new PerceptionModelError(target.modelId, "the model's output has an unexpected shape.");
    return result.data;
  } catch (error) {
    if (error instanceof PerceptionModelError) throw error;
    throw new PerceptionModelError(target.modelId, error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timeout);
  }
};

const DetectionResultSchema = z.object({
  detections: z.array(DetectionSchema),
  image_size: z.tuple([z.number().int().positive(), z.number().int().positive()])
});

/** Objects matching `labels` in an image (owlv2_backend). */
export const detectObjects = async (
  input: PerceptionTarget & { imageDataUri: string; labels: string[]; threshold?: number }
): Promise<{ detections: Detection[]; imageSize: [number, number] }> => {
  const result = await invokePerceptionModel(
    input,
    { image: input.imageDataUri, labels: input.labels, ...(input.threshold !== undefined ? { threshold: input.threshold } : {}) },
    DetectionResultSchema
  );
  return { detections: result.detections, imageSize: result.image_size };
};

const TranscriptionResultSchema = z.object({
  text: z.string(),
  language: z.string(),
  duration: z.number().nonnegative(),
  segments: z.array(z.object({ start: z.number(), end: z.number(), text: z.string() }))
});
export type Transcription = z.infer<typeof TranscriptionResultSchema>;

/** Speech to text (whisper_backend); `task: "translate"` renders it in English. */
export const transcribeAudio = async (
  input: PerceptionTarget & { audioDataUri: string; language?: string; task?: "transcribe" | "translate" }
): Promise<Transcription> =>
  invokePerceptionModel(
    input,
    { audio: input.audioDataUri, ...(input.language ? { language: input.language } : {}), ...(input.task ? { task: input.task } : {}) },
    TranscriptionResultSchema
  );
