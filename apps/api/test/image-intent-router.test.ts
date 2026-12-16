import type { User } from "@federis/contracts";
import { describe, expect, it } from "vitest";

import { buildImageIntentPrompt, ImageIntentRouter } from "../src/application/image-intent-router.js";
import type { InferenceProvider } from "../src/domain/ports.js";

const user = { id: "employee" } as unknown as User;
const answering = (answer: string, extra: Record<string, unknown> = {}): InferenceProvider =>
  ({ generate: async () => ({ answer, provider: "triton", model: "federis-llama", confidence: 0.9, ...extra }) }) as unknown as InferenceProvider;
const classify = (provider: InferenceProvider, hasPreviousImage = true) =>
  new ImageIntentRouter(provider).classify({ currentTurn: "make it 16:9", history: [], hasPreviousImage, user, model: "federis-llama" });

describe("ImageIntentRouter", () => {
  it("reads an edit and the aspect ratio the prompt asks for", async () => {
    const intent = await classify(
      answering(JSON.stringify({ mode: "EDIT", aspect_ratio: "16:9", prompt: "Keep the same scene, recomposed to fit the new frame.", confidence: 0.92, reason: "reframe" }))
    );
    expect(intent).toMatchObject({ mode: "EDIT", aspectRatio: "16:9", source: "llm", classifierModel: "federis-llama" });
  });

  it("an unspecified ratio stays unset", async () => {
    const intent = await classify(answering(JSON.stringify({ mode: "EDIT", aspect_ratio: "unspecified", prompt: "Make it red.", confidence: 0.8, reason: "x" })));
    expect(intent.aspectRatio).toBeUndefined();
  });

  it("never edits when the conversation has no image to edit", async () => {
    const intent = await classify(answering(JSON.stringify({ mode: "EDIT", aspect_ratio: "1:1", prompt: "A red car.", confidence: 0.8, reason: "x" })), false);
    expect(intent.mode).toBe("NEW");
  });

  it("falls back to a new image from the prompt as written on malformed or degraded output", async () => {
    expect(await classify(answering("EDIT please"))).toMatchObject({ mode: "NEW", prompt: "make it 16:9", source: "fallback" });
    expect(await classify(answering("{}", { degraded: true }))).toMatchObject({ mode: "NEW", source: "fallback" });
  });

  it("tells the model whether there is an image to edit", () => {
    expect(buildImageIntentPrompt("x", [], true)).toContain("already has a generated image");
    expect(buildImageIntentPrompt("x", [], false)).toContain("has no generated image yet");
  });
});
