import { ChatArtifactUploadResponseSchema, ChatConversationSchema, type ChatIntent } from "@federis/contracts";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import type { ApprovedModelUpsertInput } from "../src/infrastructure/admin-registry.js";

// Whether a chat turn is answered with the conversation or on its own is
// the intent model's call (ChatIntent.isFollowUp): a standalone turn gets
// no conversation history and no earlier attachments. Live, a "hello" after
// an image prompt was answered in character from that prompt.

const config = {
  FEDERIS_API_HOST: "0.0.0.0",
  FEDERIS_API_PORT: 4000,
  FEDERIS_RATE_LIMIT_WINDOW_MS: 60_000,
  FEDERIS_RATE_LIMIT_MAX: 50,
  FEDERIS_ALLOWED_ORIGINS: "*",
  FEDERIS_ENABLE_DEMO_FAILURES: true,
  FEDERIS_REQUIRE_SECURE_BOOTSTRAP: true,
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
  FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local",
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file" as const,
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true,
  FEDERIS_AUDIT_VAULT_MODE: "memory" as const,
  FEDERIS_AUDIT_VAULT_DIR: ".federis/test-audit",
  FEDERIS_AUDIT_VAULT_ANCHOR_INTERVAL: 1,
  FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "disabled" as const,
  FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: "disabled" as const,
  FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE: "absent" as const,
  FEDERIS_POLICY_ENGINE_MODE: "local" as const,
  FEDERIS_OPA_URL: "http://localhost:8181",
  FEDERIS_OPA_POLICY_PATH: "/v1/data/federis/control_plane/decision",
  FEDERIS_OPA_TIMEOUT_MS: 750,
  FEDERIS_LLM_OBSERVABILITY_MODE: "disabled" as const,
  FEDERIS_LLM_OBSERVABILITY_TIMEOUT_MS: 750,
  FEDERIS_AUTH_MODE: "disabled" as const,
  FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
  FEDERIS_DEMO_ANALYST_USERNAME: "employee",
  FEDERIS_DEMO_ANALYST_PASSWORD: "employee-test-password",
  FEDERIS_DEMO_ADMIN_USERNAME: "manager",
  FEDERIS_DEMO_ADMIN_PASSWORD: "manager-test-password"
};

const login = async (
  app: ReturnType<typeof createApp>,
  username: string,
  password: string
): Promise<string> => {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username, password }
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { accessToken: string }).accessToken;
};

const MODEL = "federis-secure-mini";
const intent = (value: Partial<ChatIntent>): ChatIntent => ({
  route: "GENERAL_KNOWLEDGE",
  requiresGrounding: false,
  isFollowUp: false,
  standaloneQuery: "hello",
  confidence: 0.9,
  source: "llm",
  reasons: [],
  ...value
});

describe("the answer prompt knows what this conversation's model can do", () => {
  it("lists image analysis for a vision model and not for a text-only one", async () => {
    const app = createApp({
      config,
      chatCapabilityConfig: {
        FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE: "disabled",
        FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE: "disabled",
        FEDERIS_CHAT_ARTIFACT_STORE_MODE: "memory",
        FEDERIS_CHAT_MAX_UPLOAD_BYTES: 1_048_576
      }
    });
    try {
      const headers = { authorization: `Bearer ${await login(app, "employee", "employee-test-password")}` };
      const catalog = await app.platform.adminRegistry.getModelCatalog();
      const record = catalog.models.find((m) => m.id === MODEL)!;
      const execute = vi.spyOn(app.platform.queryService, "execute");
      const capabilitiesFor = async (inputModalities: Array<"text" | "image">) => {
        // A real runtime shape (a mock runtime supports every modality by design).
        await app.platform.adminRegistry.upsertModel({
          ...(record as unknown as ApprovedModelUpsertInput),
          runtimeTarget: "triton",
          tritonBackend: "vllm",
          endpointUrl: "http://127.0.0.1:9/v2/models/federis-secure-mini",
          inputModalities
        });
        const conversation = ChatConversationSchema.parse(
          (await app.inject({ method: "POST", url: "/api/chat/conversations", headers, payload: { title: "Caps", model: MODEL } })).json()
        );
        await app.inject({
          method: "POST",
          url: `/api/chat/conversations/${conversation.id}/messages`,
          headers,
          payload: { content: "can you do image analysis?", model: MODEL, classification: "CONFIDENTIAL" }
        });
        return execute.mock.calls.at(-1)![0] as { assistantCapabilities: string[]; assistantLimitations: string[] };
      };

      const vision = await capabilitiesFor(["text", "image"]);
      expect(vision.assistantCapabilities).toContain("read and describe images the user attaches (image analysis)");
      expect(vision.assistantLimitations.some((limit) => limit.includes("any image"))).toBe(false);
      const textOnly = await capabilitiesFor(["text"]);
      expect(textOnly.assistantCapabilities.some((capability) => capability.includes("image analysis"))).toBe(false);
      expect(textOnly.assistantCapabilities).not.toContain("search the public web for current information when the user turns on Web");
      // What it can't do is said outright — and no model opens a pasted link.
      expect(textOnly.assistantLimitations.some((limit) => limit.startsWith("see, read or describe any image"))).toBe(true);
      expect(textOnly.assistantLimitations.some((limit) => limit.startsWith("search the web"))).toBe(true);
      expect(vision.assistantLimitations.some((limit) => limit.startsWith("open links"))).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe("chat turns use the conversation only when they build on it", () => {
  it("answers a standalone turn on its own, and a follow-up with the conversation and its attachments", async () => {
    const app = createApp({
      config,
      chatCapabilityConfig: {
        FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE: "demo",
        FEDERIS_CHAT_ARTIFACT_STORE_MODE: "memory",
        FEDERIS_CHAT_MAX_UPLOAD_BYTES: 1_048_576
      }
    });
    try {
      const headers = { authorization: `Bearer ${await login(app, "employee", "employee-test-password")}` };
      const conversation = ChatConversationSchema.parse(
        (await app.inject({ method: "POST", url: "/api/chat/conversations", headers, payload: { title: "Context", model: MODEL } })).json()
      );
      const upload = ChatArtifactUploadResponseSchema.parse(
        (
          await app.inject({
            method: "POST",
            url: "/api/chat/artifacts",
            headers,
            payload: {
              conversationId: conversation.id,
              name: "latveria.txt",
              mediaType: "text/plain",
              dataBase64: Buffer.from("Doctor Doom rules Latveria from a grand courtyard.").toString("base64"),
              classification: "CONFIDENTIAL"
            }
          })
        ).json()
      );
      const send = (content: string, extra: Record<string, unknown> = {}) =>
        app.inject({
          method: "POST",
          url: `/api/chat/conversations/${conversation.id}/messages`,
          headers,
          payload: { content, model: MODEL, classification: "CONFIDENTIAL", ...extra }
        });
      const classify = vi.spyOn(app.platform.queryService, "classifyChatIntent");
      const execute = vi.spyOn(app.platform.queryService, "execute");
      const answered = () => execute.mock.calls.at(-1)![0] as { question: string; conversationHistory: unknown[] };

      classify.mockResolvedValueOnce(intent({ standaloneQuery: "Summarize the Latveria notes" }));
      expect((await send("Summarize these notes please.", { artifactReferences: [{ artifactId: upload.artifact.id }] })).statusCode).toBe(200);
      // The turn that carries the attachment always gets it.
      expect(answered().question).toContain("Latveria");

      classify.mockResolvedValueOnce(intent({ route: "CONVERSATIONAL", isFollowUp: false }));
      expect((await send("hello")).statusCode).toBe(200);
      expect(answered().question).not.toContain("Latveria");
      expect(answered().conversationHistory).toEqual([]);

      classify.mockResolvedValueOnce(intent({ isFollowUp: true, standaloneQuery: "Who rules Latveria according to the notes?" }));
      expect((await send("and who rules it?")).statusCode).toBe(200);
      expect(answered().question).toContain("Latveria");
      expect(answered().conversationHistory.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });
});

describe("a turn about an image reads that image again for its question", () => {
  const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  it("finds the image however far up the conversation, and only when the turn is about it", async () => {
    const app = createApp({
      config,
      chatCapabilityConfig: {
        FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE: "demo",
        FEDERIS_CHAT_ARTIFACT_STORE_MODE: "memory",
        FEDERIS_CHAT_MAX_UPLOAD_BYTES: 1_048_576
      }
    });
    try {
      const headers = { authorization: `Bearer ${await login(app, "employee", "employee-test-password")}` };
      // A model that reads images.
      const record = (await app.platform.adminRegistry.getModelCatalog()).models.find((m) => m.id === MODEL)!;
      await app.platform.adminRegistry.upsertModel({ ...(record as unknown as ApprovedModelUpsertInput), inputModalities: ["text", "image"] });
      const conversation = ChatConversationSchema.parse(
        (await app.inject({ method: "POST", url: "/api/chat/conversations", headers, payload: { title: "Image", model: MODEL } })).json()
      );
      vi.spyOn(app.chatMultimodalProvider, "processArtifact").mockResolvedValue({
        verdict: "CLEAN",
        derivedText: "A screenshot of a form.",
        summary: "screenshot.png analyzed."
      });
      const readImage = vi.fn(async () => "FORM KYC-12 — Customer name, PAN, address.");
      app.chatMultimodalProvider.readImage = readImage;
      const upload = ChatArtifactUploadResponseSchema.parse(
        (
          await app.inject({
            method: "POST",
            url: "/api/chat/artifacts",
            headers,
            payload: {
              conversationId: conversation.id,
              name: "screenshot.png",
              mediaType: "image/png",
              dataBase64: ONE_PIXEL_PNG,
              classification: "CONFIDENTIAL"
            }
          })
        ).json()
      );
      const send = (content: string, extra: Record<string, unknown> = {}) =>
        app.inject({
          method: "POST",
          url: `/api/chat/conversations/${conversation.id}/messages`,
          headers,
          payload: { content, model: MODEL, classification: "CONFIDENTIAL", ...extra }
        });
      const classify = vi.spyOn(app.platform.queryService, "classifyChatIntent");
      const execute = vi.spyOn(app.platform.queryService, "execute");
      const answered = () => execute.mock.calls.at(-1)![0] as { question: string; conversationHistory: Array<{ content: string }> };

      // The turn carrying the image reads it with that turn's question.
      classify.mockResolvedValueOnce(intent({ aboutAttachment: true }));
      expect((await send("what is this image about?", { artifactReferences: [{ artifactId: upload.artifact.id }] })).statusCode).toBe(200);
      expect(readImage).toHaveBeenLastCalledWith(expect.objectContaining({ name: "screenshot.png", question: "what is this image about?" }));
      expect(answered().question).toContain("FORM KYC-12");

      // Enough turns to push it out of the recent-attachment window.
      for (const content of ["hello there", "how are you today", "tell me a joke", "thanks a lot", "good evening"]) {
        classify.mockResolvedValueOnce(intent({ route: "CONVERSATIONAL" }));
        expect((await send(content)).statusCode).toBe(200);
      }
      expect(readImage).toHaveBeenCalledTimes(1);

      // A follow-up not about the image doesn't read it again.
      classify.mockResolvedValueOnce(intent({ isFollowUp: true, aboutAttachment: false }));
      expect((await send("and one more joke please")).statusCode).toBe(200);
      expect(readImage).toHaveBeenCalledTimes(1);

      classify.mockResolvedValueOnce(intent({ isFollowUp: true, aboutAttachment: true, standaloneQuery: "Extract the text in the screenshot" }));
      expect((await send("extract the text in that image")).statusCode).toBe(200);
      expect(readImage).toHaveBeenCalledTimes(2);
      expect(readImage).toHaveBeenLastCalledWith(
        expect.objectContaining({ name: "screenshot.png", mediaType: "image/png", question: "extract the text in that image" })
      );
      expect(answered().question).toContain("FORM KYC-12");
      // The classifier was told which files the conversation holds.
      expect(classify.mock.calls.at(-1)![0]).toMatchObject({ conversationAttachments: ["screenshot.png (image)"] });
      // History shows where it was attached.
      expect(answered().conversationHistory.some((turn) => turn.content.includes("[attached: screenshot.png (image)]"))).toBe(true);
    } finally {
      await app.close();
    }
  });
});
