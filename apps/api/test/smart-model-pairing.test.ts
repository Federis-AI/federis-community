import { describe, expect, it } from "vitest";

import { autoCandidates, resolveModelPairing, type PairingModel } from "../src/application/smart-model-pairing.js";

const llama1b: PairingModel = { id: "federis-llama-1b", runtimeTarget: "triton", tritonBackend: "vllm", providerModelId: "meta-llama/Llama-3.2-1B-Instruct" };
const llama8b: PairingModel = { id: "federis-llama-8b", runtimeTarget: "vllm", providerModelId: "meta-llama/Llama-3.1-8B-Instruct" };
const qwenVl: PairingModel = {
  id: "federis-qwen-vl-2b",
  runtimeTarget: "triton",
  tritonBackend: "vllm",
  providerModelId: "Qwen/Qwen2-VL-2B-Instruct",
  inputModalities: ["text", "image"]
};
const sd: PairingModel = {
  id: "federis-sd",
  runtimeTarget: "triton",
  tritonBackend: "pytorch_diffusion",
  providerModelId: "nota-ai/bk-sdm-tiny",
  outputModalities: ["image"]
};
const embed: PairingModel = { id: "federis-bge-m3", runtimeTarget: "vllm", providerModelId: "BAAI/bge-m3", task: "embed" };

// Support as the platform resolves it: declared modality, capped by runtime.
const supports = async (model: PairingModel, modality: "image", direction: "input" | "output") =>
  (direction === "input" ? model.inputModalities : model.outputModalities)?.includes(modality) ?? false;

describe("resolveModelPairing (Auto)", () => {
  it("answers with a text specialist, reads images with the vision model, renders with the diffusion model", async () => {
    expect(await resolveModelPairing([qwenVl, llama1b, sd, embed], supports)).toEqual({
      answerModel: "federis-llama-1b",
      visionModel: "federis-qwen-vl-2b",
      imageModel: "federis-sd"
    });
  });

  it("prefers the larger text model when several can answer", async () => {
    expect((await resolveModelPairing([llama1b, llama8b, qwenVl], supports)).answerModel).toBe("federis-llama-8b");
  });

  it("prefers a loaded model over an equally capable one on a GPU that would have to switch", async () => {
    // llama-8b would win on size, but it isn't loaded on its exclusive GPU.
    expect((await resolveModelPairing([llama1b, llama8b, qwenVl], supports, new Set(["federis-llama-8b"]))).answerModel).toBe("federis-llama-1b");
    // Availability never makes a less capable model take a part: an unloaded vision model still reads images.
    expect((await resolveModelPairing([llama1b, qwenVl], supports, new Set(["federis-qwen-vl-2b"]))).visionModel).toBe("federis-qwen-vl-2b");
  });

  it("lets a vision model answer when it's the only text-capable model", async () => {
    expect(await resolveModelPairing([qwenVl, embed], supports)).toEqual({
      answerModel: "federis-qwen-vl-2b",
      visionModel: "federis-qwen-vl-2b"
    });
  });

  it("never answers with an embedding or image-generation model", async () => {
    expect(await resolveModelPairing([sd, embed], supports)).toEqual({ imageModel: "federis-sd" });
  });

  it("finds no vision model when none can read images", async () => {
    expect((await resolveModelPairing([llama1b, llama8b], supports)).visionModel).toBeUndefined();
  });
});

describe("autoCandidates (what Auto may pair from)", () => {
  const guardian: PairingModel = { id: "federis-granite-guardian", runtimeTarget: "vllm", providerModelId: "ibm-granite/granite-guardian-3.1-2b" };
  const whisper: PairingModel = { id: "federis-whisper", runtimeTarget: "triton", providerModelId: "openai/whisper-small", task: "transcribe" };

  it("leaves out embedding, transcription and guard models", () => {
    const { candidates } = autoCandidates([llama8b, embed, whisper, guardian, qwenVl, sd], new Set([guardian.id]), {});
    expect(candidates.map((model) => model.id)).toEqual([llama8b.id, qwenVl.id, sd.id]);
  });

  it("leaves out models that are down or turned off, and ranks not-ready ones after ready ones", async () => {
    const { candidates, notReady } = autoCandidates([llama1b, llama8b, qwenVl], new Set(), {
      [llama8b.id]: { state: "DOWN" },
      [qwenVl.id]: { state: "LOADING", etaSeconds: 30 },
      [llama1b.id]: { state: "READY" }
    });
    expect(candidates.map((model) => model.id)).toEqual([llama1b.id, qwenVl.id]);
    expect([...notReady]).toEqual([qwenVl.id]);
    expect(autoCandidates([llama8b], new Set(), { [llama8b.id]: { state: "SCALED_DOWN" } }).candidates).toEqual([]);
  });

  it("the live case: a text-only guard model no longer outranks the vision chat model as the answerer", async () => {
    const chat3: PairingModel = { id: "federis-qwen3-5-chat3", runtimeTarget: "vllm", providerModelId: "Qwen/Qwen3.5-4B", inputModalities: ["text", "image"] };
    expect((await resolveModelPairing([chat3, guardian], supports)).answerModel).toBe(guardian.id);
    const { candidates } = autoCandidates([chat3, guardian], new Set([guardian.id]), {});
    expect(await resolveModelPairing(candidates, supports)).toEqual({ answerModel: chat3.id, visionModel: chat3.id });
  });
});
