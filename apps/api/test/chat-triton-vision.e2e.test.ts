import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { ChatCapabilityStatusSchema, ChatConversationDetailSchema, ChatConversationSchema, GenerateChatImageResponseSchema, type ImageIntent } from "@federis/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import type { ApprovedModelUpsertInput } from "../src/infrastructure/admin-registry.js";

// Chat vision and image generation against a Triton-served conversation
// model, end to end through the API routes: a local HTTP server speaks
// Triton's KServe v2 /infer protocol the way the Triton serving image's
// backends do (text_output tensor).

const config = {
  FEDERIS_API_HOST: "0.0.0.0",
  FEDERIS_API_PORT: 4000,
  FEDERIS_RATE_LIMIT_WINDOW_MS: 60_000,
  FEDERIS_RATE_LIMIT_MAX: 50,
  FEDERIS_ALLOWED_ORIGINS: "*",
  FEDERIS_ENABLE_DEMO_FAILURES: false,
  FEDERIS_REQUIRE_SECURE_BOOTSTRAP: true,
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
  FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local",
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file" as const,
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true,
  FEDERIS_MRMF_GATE_MODE: "shadow" as const,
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

// No multimodal gateway: whatever works below is served by the model.
const chatCapabilityConfig = {
  FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE: "disabled",
  FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE: "disabled",
  FEDERIS_CHAT_ARTIFACT_STORE_MODE: "memory",
  FEDERIS_CHAT_MAX_UPLOAD_BYTES: 1_048_576
};

const MODEL = "federis-secure-mini";
const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

type InferCall = { path: string; inputs: Array<{ name: string; data: unknown[] }> };

let triton: Server;
let tritonBase: string;
let calls: InferCall[];
let respond: (call: InferCall) => { status: number; body: unknown };
// The model config the fake Triton reports (GET .../config) — a current
// diffusion deployment declares the optional edit/size inputs.
let configInputs: string[];

const textOutput = (text: string) => ({ status: 200, body: { outputs: [{ name: "text_output", datatype: "BYTES", shape: [1], data: [text] }] } });
const input = (call: InferCall, name: string) => call.inputs.find((i) => i.name === name)?.data[0];

beforeEach(async () => {
  calls = [];
  respond = () => textOutput("");
  configInputs = ["text_input", "reference_image", "aspect_ratio"];
  triton = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      if (request.method === "GET" && (request.url ?? "").endsWith("/config")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ input: configInputs.map((name) => ({ name, optional: name !== "text_input" })) }));
        return;
      }
      // Triton's per-model readiness — what the chat's model status (and so Auto) probes.
      if (request.method === "GET" && (request.url ?? "").endsWith("/ready")) {
        response.writeHead(200);
        response.end();
        return;
      }
      const call = { path: request.url ?? "", inputs: (JSON.parse(raw) as { inputs: InferCall["inputs"] }).inputs };
      calls.push(call);
      const { status, body } = respond(call);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => triton.listen(0, "127.0.0.1", resolve));
  tritonBase = `http://127.0.0.1:${(triton.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => triton.close(() => resolve()));
});

const setup = async (serving: Partial<ApprovedModelUpsertInput>) => {
  const app = createApp({ config, chatCapabilityConfig });
  const catalog = await app.platform.adminRegistry.getModelCatalog();
  const existing = catalog.models.find((m) => m.id === MODEL)!;
  await app.platform.adminRegistry.upsertModel({
    ...(existing as unknown as ApprovedModelUpsertInput),
    runtimeTarget: "triton",
    endpointUrl: `${tritonBase}/v2/models/${MODEL}`,
    // Each test states its own serving shape; nothing carries over.
    task: "generate",
    inputModalities: ["text"],
    outputModalities: ["text"],
    ...serving
  });
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "employee", password: "employee-test-password" } });
  const headers = { authorization: `Bearer ${(login.json() as { accessToken: string }).accessToken}` };
  // Detection and transcription models aren't chat models: no conversation for them.
  const servesChat = serving.task === undefined || serving.task === "generate";
  const conversation = servesChat
    ? ChatConversationSchema.parse(
        (await app.inject({ method: "POST", url: "/api/chat/conversations", headers, payload: { title: "Vision", model: MODEL } })).json()
      )
    : (undefined as unknown as ReturnType<typeof ChatConversationSchema.parse>);
  const capabilities = ChatCapabilityStatusSchema.parse(
    (await app.inject({ method: "GET", url: `/api/chat/capabilities?model=${MODEL}`, headers })).json()
  );
  const uploadImage = () =>
    app.inject({
      method: "POST",
      url: "/api/chat/artifacts",
      headers,
      payload: { conversationId: conversation.id, name: "chart.png", mediaType: "image/png", dataBase64: ONE_PIXEL_PNG, classification: "CONFIDENTIAL" }
    });
  return { app, headers, conversation, capabilities, uploadImage };
};

// These tests exercise routing/serving, not MRMF governance: the bundled
// catalog's HIGH/CRITICAL models carry no hallucination evidence, so the
// MRMF runtime gate runs in shadow mode here. Enforce mode is covered by the
// mrmf-runtime-eligibility and mrmf-gate-routes suites.
describe("chat vision on a Triton-served model", () => {
  it("advertises image input and sends an upload to the model's /infer as an image part of messages", async () => {
    respond = () => textOutput("A single white pixel.");
    const { app, capabilities, uploadImage } = await setup({ tritonBackend: "vllm", inputModalities: ["text", "image"], outputModalities: ["text"] });
    try {
      expect(capabilities).toMatchObject({ modelImageInput: true, modelImageOutput: false });

      const upload = await uploadImage();

      expect(upload.statusCode).toBe(201);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.path).toBe(`/v2/models/${MODEL}/infer`);
      const messages = JSON.parse(String(input(calls[0]!, "messages"))) as Array<{ content: Array<{ type: string; image_url?: { url: string } }> }>;
      expect(messages[0]!.content.find((part) => part.type === "image_url")!.image_url!.url).toBe(`data:image/png;base64,${ONE_PIXEL_PNG}`);
    } finally {
      await app.close();
    }
  });

  it("keeps a follow-up about an uploaded image at the conversation's classification (no silent PUBLIC downgrade)", async () => {
    // Live: "mujhe iss diagram k bareme aaur khuch bata sakte ho?" after an
    // image upload was downgraded to PUBLIC, then refused because the
    // SECRET image rides along as context.
    respond = () => textOutput("A flowchart of an approval workflow.");
    const { app, headers, conversation, uploadImage } = await setup({ tritonBackend: "vllm", inputModalities: ["text", "image"] });
    try {
      // The governed pipeline's model: intent routing reads the follow-up
      // as a standalone general question, exactly as the live router did.
      Object.assign(app.platform.queryService as unknown as Record<string, unknown>, {
        inferenceProvider: {
          generate: async (call: { task?: string; requestedModel: string; retrieval: { citations: unknown[] } }) => ({
            provider: "test",
            model: call.requestedModel,
            answer:
              call.task === "instruction"
                ? JSON.stringify({
                    route: "GENERAL_KNOWLEDGE",
                    requires_grounding: false,
                    is_follow_up: false,
                    standalone_query: "tell me more about the diagram",
                    language: "hi",
                    romanized: true,
                    confidence: 0.8,
                    reason: "general question"
                  })
                : "Yeh diagram ek approval workflow dikhata hai.",
            confidence: 0.9,
            citations: call.retrieval.citations,
            notes: [],
            latencyMs: 1,
            degraded: false
          })
        }
      });
      const upload = await uploadImage();
      expect(upload.statusCode).toBe(201);
      const artifactId = (upload.json() as { artifact: { id: string } }).artifact.id;
      const send = (content: string, extra: Record<string, unknown> = {}) =>
        app.inject({
          method: "POST",
          url: `/api/chat/conversations/${conversation.id}/messages`,
          headers,
          payload: { content, model: MODEL, classification: "CONFIDENTIAL", ...extra }
        });

      const first = await send("What is this diagram about?", { artifactReferences: [{ artifactId }] });
      expect(first.statusCode).toBe(200);

      const followUp = await send("mujhe iss diagram k bareme aaur khuch bata sakte ho?");
      expect(followUp.statusCode, followUp.body).toBe(200);
      expect((followUp.json() as { userMessage: { classification: string } }).userMessage.classification).toBe("CONFIDENTIAL");
    } finally {
      await app.close();
    }
  });

  it("fails the upload with the model's real error instead of silently substituting another analyzer", async () => {
    respond = () => ({ status: 400, body: { error: "This model was deployed without image input" } });
    const { app, uploadImage } = await setup({ tritonBackend: "vllm", inputModalities: ["text", "image"] });
    try {
      const upload = await uploadImage();

      expect(upload.statusCode).toBe(502);
      expect((upload.json() as { error: string }).error).toContain("deployed without image input");
    } finally {
      await app.close();
    }
  });

  it("does not advertise or accept images for a model declared as vision on Triton's text-only pytorch backend", async () => {
    const { app, capabilities, uploadImage } = await setup({ tritonBackend: "pytorch", inputModalities: ["text", "image"] });
    try {
      expect(capabilities.modelImageInput).toBe(false);
      expect((await uploadImage()).statusCode).toBe(422);
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});

describe("OpenAI-compatible images on a Triton-served vision model", () => {
  it("reads the image with the caller's question and grounds the answer in that reading", async () => {
    respond = (call) =>
      String(input(call, "messages") ?? "").includes("image_url") ? textOutput("The chart's revenue bar reads 42 crore.") : textOutput("Revenue is 42 crore.");
    const { app, headers } = await setup({ tritonBackend: "vllm", inputModalities: ["text", "image"], outputModalities: ["text"] });
    try {
      const execute = vi.spyOn(app.platform.queryService, "execute");
      const classify = vi.spyOn(app.platform.queryService, "classifyChatIntent");

      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers,
        payload: {
          model: MODEL,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "What revenue does this chart show?" },
                { type: "image_url", image_url: { url: `data:image/png;base64,${ONE_PIXEL_PNG}` } }
              ]
            }
          ]
        }
      });

      expect(response.statusCode).toBe(200);
      const visionCall = calls.find((call) => String(input(call, "messages") ?? "").includes("image_url"))!;
      expect(String(input(visionCall, "messages"))).toContain("What revenue does this chart show?");
      expect(classify.mock.calls[0]![0]).toMatchObject({ conversationAttachments: ["image-1.png (image) — attached to the latest message"] });
      const request = execute.mock.calls[0]![0] as { question: string; attachmentEvidence?: Array<{ name: string; text: string }> };
      expect(request.attachmentEvidence).toEqual([{ name: "image-1.png", text: "The chart's revenue bar reads 42 crore." }]);
      expect(request.question).toContain("[attachment: image-1.png]\nThe chart's revenue bar reads 42 crore.");
      expect(request.question).toContain("[user] What revenue does this chart show?");
      // The answering model reads images itself, so it gets the image too.
      expect(execute.mock.calls[0]![1]).toMatchObject({ images: [{ mediaType: "image/png", dataBase64: ONE_PIXEL_PNG }] });
    } finally {
      await app.close();
    }
  });
});

describe("one-word answers about an image", () => {
  it("answers when the model's reading and reply are a single word", async () => {
    respond = () => textOutput("Red");
    const { app, headers } = await setup({ tritonBackend: "vllm", inputModalities: ["text", "image"], outputModalities: ["text"] });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers,
        payload: {
          model: MODEL,
          messages: [{ role: "user", content: [{ type: "text", text: "What single colour fills this image? One word." }, { type: "image_url", image_url: { url: `data:image/png;base64,${ONE_PIXEL_PNG}` } }] }]
        }
      });
      expect(response.statusCode, response.body).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe("OpenAI-compatible image_url forms", () => {
  it("accepts image_url as a plain string, as the Responses API sends it", async () => {
    respond = (call) => (String(input(call, "messages") ?? "").includes("image_url") ? textOutput("A white pixel.") : textOutput("It is a white pixel."));
    const { app, headers } = await setup({ tritonBackend: "vllm", inputModalities: ["text", "image"], outputModalities: ["text"] });
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers,
        payload: {
          model: MODEL,
          messages: [{ role: "user", content: [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: `data:image/png;base64,${ONE_PIXEL_PNG}` }] }]
        }
      });
      expect(response.statusCode).toBe(200);
      expect(calls.some((call) => String(input(call, "messages") ?? "").includes(ONE_PIXEL_PNG))).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe("object detection on a Triton owlv2 model (/v1/detections)", () => {
  const detectorServing = { task: "detect" as const, tritonBackend: "owlv2" as const, inputModalities: ["text", "image"] as Array<"text" | "image">, outputModalities: ["text"] as Array<"text"> };

  it("governs the request, sends the image and labels to the detector, and returns its detections", async () => {
    respond = () =>
      textOutput(JSON.stringify({ detections: [{ label: "logo", score: 0.81, box: [1, 2, 30, 40] }], image_size: [64, 48] }));
    const { app, headers } = await setup(detectorServing);
    try {
      const execute = vi.spyOn(app.platform.queryService, "execute");
      const response = await app.inject({
        method: "POST",
        url: "/v1/detections",
        headers,
        payload: { model: MODEL, image: `data:image/png;base64,${ONE_PIXEL_PNG}`, labels: ["logo", "signature"], threshold: 0.3 }
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        object: "detection.result",
        model: MODEL,
        detections: [{ label: "logo", score: 0.81, box: [1, 2, 30, 40] }],
        image_size: [64, 48]
      });
      expect(execute.mock.calls[0]![1]).toMatchObject({ governanceOnly: true });
      expect((execute.mock.calls[0]![0] as { question: string }).question).toBe("[detection] Find in the attached image: logo, signature");
      expect(JSON.parse(String(input(calls[0]!, "text_input")))).toEqual({
        image: `data:image/png;base64,${ONE_PIXEL_PNG}`,
        labels: ["logo", "signature"],
        threshold: 0.3
      });
      const audit = app.platform.auditVault.listAll().filter((event) => event.type === "inference_executed").at(-1);
      expect(audit?.detail).toMatchObject({ route: "/v1/detections", labels: ["logo", "signature"], detections: 1 });
    } finally {
      await app.close();
    }
  });

  it("keeps a detection model out of chat, and chat models out of /v1/detections", async () => {
    const { app, headers } = await setup(detectorServing);
    try {
      const chat = await app.inject({
        method: "POST",
        url: "/v1/chat/completions",
        headers,
        payload: { model: MODEL, messages: [{ role: "user", content: "Hello there" }] }
      });
      expect(chat.statusCode).toBe(400);
      expect(chat.json()).toMatchObject({ error: { code: "model_not_chat" } });
    } finally {
      await app.close();
    }

    const { app: chatApp, headers: chatHeaders } = await setup({ task: "generate", tritonBackend: "vllm", inputModalities: ["text", "image"], outputModalities: ["text"] });
    try {
      const detect = await chatApp.inject({
        method: "POST",
        url: "/v1/detections",
        headers: chatHeaders,
        payload: { model: MODEL, image: `data:image/png;base64,${ONE_PIXEL_PNG}`, labels: ["logo"] }
      });
      expect(detect.statusCode).toBe(400);
      expect(detect.json()).toMatchObject({ error: { code: "model_not_detection" } });
    } finally {
      await chatApp.close();
    }
  });

  it("reports a detector failure as a 502, not an empty result", async () => {
    respond = () => ({ status: 500, body: { error: "CUDA out of memory" } });
    const { app, headers } = await setup(detectorServing);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/v1/detections",
        headers,
        payload: { model: MODEL, image: `data:image/png;base64,${ONE_PIXEL_PNG}`, labels: ["logo"] }
      });
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({ error: { code: "model_unavailable", message: expect.stringContaining("CUDA out of memory") } });
    } finally {
      await app.close();
    }
  });
});

describe("speech to text on a Triton whisper model (/v1/audio/*)", () => {
  const whisperServing = { task: "transcribe" as const, tritonBackend: "whisper" as const, inputModalities: ["audio"] as Array<"audio">, outputModalities: ["text"] as Array<"text"> };
  const WAV = Buffer.from("RIFF0000WAVEfmt fake-pcm");
  const transcript = { text: "The quarterly report is due on Friday.", language: "en", duration: 4.5, segments: [{ start: 0, end: 4.5, text: "The quarterly report is due on Friday." }] };
  const multipart = (fields: Record<string, string>, file?: { name: string; type: string; bytes: Buffer }) => {
    const boundary = "----federis-test-boundary";
    const parts = Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    const head = Buffer.from(parts.join(""));
    const filePart = file
      ? Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`),
          file.bytes,
          Buffer.from("\r\n")
        ])
      : Buffer.alloc(0);
    return { payload: Buffer.concat([head, filePart, Buffer.from(`--${boundary}--\r\n`)]), contentType: `multipart/form-data; boundary=${boundary}` };
  };

  it("transcribes a multipart upload the way OpenAI clients send it, governed and audited", async () => {
    respond = () => textOutput(JSON.stringify(transcript));
    const { app, headers } = await setup(whisperServing);
    try {
      const execute = vi.spyOn(app.platform.queryService, "execute");
      const form = multipart({ model: MODEL, language: "en", response_format: "verbose_json" }, { name: "memo.wav", type: "audio/wav", bytes: WAV });
      const response = await app.inject({
        method: "POST",
        url: "/v1/audio/transcriptions",
        headers: { ...headers, "content-type": form.contentType },
        payload: form.payload
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ task: "transcribe", language: "en", duration: 4.5, text: transcript.text, segments: [{ id: 0, ...transcript.segments[0] }] });
      expect(execute.mock.calls[0]![1]).toMatchObject({ governanceOnly: true });
      expect(JSON.parse(String(input(calls[0]!, "text_input")))).toEqual({
        audio: `data:audio/wav;base64,${WAV.toString("base64")}`,
        language: "en",
        task: "transcribe"
      });
      // Perception models declare only text_input.
      expect(calls[0]!.inputs.map((tensor) => tensor.name)).toEqual(["text_input"]);
      const audit = app.platform.auditVault.listAll().filter((event) => event.type === "inference_executed").at(-1);
      expect(audit?.detail).toMatchObject({ route: "/v1/audio/transcriptions", durationSeconds: 4.5, language: "en" });
    } finally {
      await app.close();
    }
  });

  it("answers plain text, translates, and takes a JSON body with a data URI", async () => {
    respond = () => textOutput(JSON.stringify(transcript));
    const { app, headers } = await setup(whisperServing);
    try {
      const text = multipart({ model: MODEL, response_format: "text" }, { name: "memo.mp3", type: "application/octet-stream", bytes: WAV });
      const plain = await app.inject({ method: "POST", url: "/v1/audio/transcriptions", headers: { ...headers, "content-type": text.contentType }, payload: text.payload });
      expect(plain.statusCode).toBe(200);
      expect(plain.headers["content-type"]).toContain("text/plain");
      expect(plain.body).toBe(transcript.text);
      // The format comes from the file name when the declared type is generic.
      expect(JSON.parse(String(input(calls[0]!, "text_input"))).audio).toMatch(/^data:audio\/mpeg;base64,/u);

      const translated = await app.inject({
        method: "POST",
        url: "/v1/audio/translations",
        headers,
        payload: { model: MODEL, file: `data:audio/wav;base64,${WAV.toString("base64")}` }
      });
      expect(translated.statusCode).toBe(200);
      expect(translated.json()).toEqual({ text: transcript.text });
      expect(JSON.parse(String(input(calls[1]!, "text_input"))).task).toBe("translate");
    } finally {
      await app.close();
    }
  });

  it("refuses unsupported formats and keeps the transcription model out of chat", async () => {
    const { app, headers } = await setup(whisperServing);
    try {
      const webm = multipart({ model: MODEL }, { name: "clip.webm", type: "audio/webm", bytes: WAV });
      const unsupported = await app.inject({ method: "POST", url: "/v1/audio/transcriptions", headers: { ...headers, "content-type": webm.contentType }, payload: webm.payload });
      expect(unsupported.statusCode).toBe(400);
      expect(unsupported.json()).toMatchObject({ error: { code: "invalid_audio" } });
      expect(calls).toHaveLength(0);

      const chat = await app.inject({ method: "POST", url: "/v1/chat/completions", headers, payload: { model: MODEL, messages: [{ role: "user", content: "Hello there" }] } });
      expect(chat.json()).toMatchObject({ error: { code: "model_not_chat", message: expect.stringContaining("/v1/audio/transcriptions") } });
    } finally {
      await app.close();
    }
  });
});

describe("chat image generation on a Triton diffusion model", () => {
  it("governs the prompt without running the model, then renders the sanitized prompt on it", async () => {
    respond = () => textOutput(`data:image/png;base64,${ONE_PIXEL_PNG}`);
    const { app, headers, conversation, capabilities } = await setup({
      tritonBackend: "pytorch_diffusion",
      inputModalities: ["text"],
      outputModalities: ["image"]
    });
    try {
      // Available with no multimodal gateway configured.
      expect(capabilities).toMatchObject({ modelImageOutput: true, imageGeneration: true, modelTextOutput: false });

      const response = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/images`,
        headers,
        payload: { prompt: "A lighthouse at dusk for customer 9876543210", classification: "CONFIDENTIAL", aspectRatio: "1:1" }
      });

      expect(response.statusCode).toBe(201);
      // Exactly one model call: the render. Governance didn't run the model.
      expect(calls).toHaveLength(1);
      const prompt = String(input(calls[0]!, "text_input"));
      expect(prompt).toContain("A lighthouse at dusk");
      expect(prompt).not.toContain("9876543210");
      // Only the diffusion config.pbtxt's declared inputs — Triton 400s any other.
      expect(calls[0]!.inputs.map((i) => i.name)).toEqual(["text_input", "aspect_ratio"]);
      expect(input(calls[0]!, "aspect_ratio")).toBe("1:1");
      const exchange = GenerateChatImageResponseSchema.parse(response.json());
      expect(exchange.assistantMessage.model).toBe(MODEL);
      expect(exchange.assistantMessage.attachments[0]).toMatchObject({ kind: "GENERATED_IMAGE", mediaType: "image/png" });
    } finally {
      await app.close();
    }
  });

  it("serves /v1/images/generations: governs the prompt, renders the sanitized one, returns base64", async () => {
    respond = () => textOutput(`data:image/png;base64,${ONE_PIXEL_PNG}`);
    const { app, headers } = await setup({ tritonBackend: "pytorch_diffusion", inputModalities: ["text"], outputModalities: ["image"] });
    try {
      const execute = vi.spyOn(app.platform.queryService, "execute");
      const response = await app.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers,
        payload: { model: MODEL, prompt: "A lighthouse at dusk for customer 9876543210", size: "1792x1024" }
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ data: [{ b64_json: ONE_PIXEL_PNG }] });
      expect(execute.mock.calls[0]![1]).toMatchObject({ governanceOnly: true });
      expect(calls).toHaveLength(1);
      expect(String(input(calls[0]!, "text_input"))).not.toContain("9876543210");
      expect(input(calls[0]!, "aspect_ratio")).toBe("16:9");

      const chatModel = await app.inject({ method: "POST", url: "/v1/images/generations", headers, payload: { model: "federis-not-a-generator", prompt: "x" } });
      expect(chatModel.json()).toMatchObject({ error: { code: "model_not_image_generation" } });
    } finally {
      await app.close();
    }
  });

  it("refuses a text message with a clear error instead of running it", async () => {
    const { app, headers, conversation } = await setup({ tritonBackend: "pytorch_diffusion", outputModalities: ["image"] });
    try {
      const response = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/messages`,
        headers,
        payload: { content: "hello", model: MODEL, classification: "CONFIDENTIAL" }
      });

      expect(response.statusCode).toBe(422);
      expect((response.json() as { error: string }).error).toContain("cannot write text replies");
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("reports the model's failure", async () => {
    respond = () => textOutput("data:video/mp4;base64,AAAA");
    const { app, headers, conversation } = await setup({ tritonBackend: "pytorch_diffusion", outputModalities: ["image"] });
    try {
      const response = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/images`,
        headers,
        payload: { prompt: "A lighthouse at dusk", classification: "CONFIDENTIAL", aspectRatio: "1:1" }
      });

      expect(response.statusCode).toBe(502);
      expect((response.json() as { error: string }).error).toContain("generates video");
    } finally {
      await app.close();
    }
  });

  it("refuses image generation on a Triton text model even when it's tagged with image output", async () => {
    const { app, headers, conversation, capabilities } = await setup({ tritonBackend: "vllm", outputModalities: ["text", "image"] });
    try {
      expect(capabilities.modelImageOutput).toBe(false);
      const response = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/images`,
        headers,
        payload: { prompt: "A lighthouse at dusk", classification: "CONFIDENTIAL", aspectRatio: "1:1" }
      });
      expect(response.statusCode).toBe(422);
      expect(calls).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});

describe("models chat can't talk to", () => {
  it("leaves an embedding model out of the chat's model list and refuses it for a conversation", async () => {
    const app = createApp({ config, chatCapabilityConfig });
    try {
      const existing = (await app.platform.adminRegistry.getModelCatalog()).models.find((m) => m.id === MODEL)!;
      await app.platform.adminRegistry.upsertModel({
        ...(existing as unknown as ApprovedModelUpsertInput),
        runtimeTarget: "vllm",
        endpointUrl: "http://bge-m3.inference-services.svc.cluster.local:8000/v1",
        task: "embed",
        inputModalities: ["text"],
        outputModalities: ["text"]
      });
      const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "employee", password: "employee-test-password" } });
      const headers = { authorization: `Bearer ${(login.json() as { accessToken: string }).accessToken}` };

      const session = (await app.inject({ method: "GET", url: "/api/chat/session", headers })).json() as { models: string[] };
      expect(session.models).not.toContain(MODEL);
      expect(session.models).toContain("federis-strategic-review");

      const created = await app.inject({ method: "POST", url: "/api/chat/conversations", headers, payload: { title: "Embed", model: MODEL } });
      expect(created.statusCode).toBe(400);
      expect(created.json().error).toContain("embed model");

      const chat = ChatConversationSchema.parse(
        (await app.inject({ method: "POST", url: "/api/chat/conversations", headers, payload: { title: "Text", model: "federis-strategic-review" } })).json()
      );
      const switched = await app.inject({ method: "PATCH", url: `/api/chat/conversations/${chat.id}`, headers, payload: { model: MODEL, version: chat.version } });
      expect(switched.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe("Auto model: smart pairing across chat and the OpenAI-compatible API", () => {
  // The employee's models: federis-secure-mini (re-registered below as a
  // Triton vision model) and federis-strategic-review (Mistral-7B, text).
  const TEXT_MODEL = "federis-strategic-review";

  it("reads an uploaded image with the vision model and answers with the text model, keeping the conversation on auto", async () => {
    respond = () => textOutput("A bar chart of quarterly deposits.");
    const { app, headers } = await setup({ tritonBackend: "vllm", inputModalities: ["text", "image"] });
    try {
      const session = (await app.inject({ method: "GET", url: "/api/chat/session", headers })).json() as { models: string[] };
      expect(session.models[0]).toBe("auto");

      const conversation = ChatConversationSchema.parse(
        (await app.inject({ method: "POST", url: "/api/chat/conversations", headers, payload: { title: "Auto", model: "auto" } })).json()
      );
      const capabilities = ChatCapabilityStatusSchema.parse(
        (await app.inject({ method: "GET", url: "/api/chat/capabilities?model=auto", headers })).json()
      );
      expect(capabilities.modelImageInput).toBe(true);

      const upload = await app.inject({
        method: "POST",
        url: "/api/chat/artifacts",
        headers,
        payload: { conversationId: conversation.id, name: "chart.png", mediaType: "image/png", dataBase64: ONE_PIXEL_PNG, classification: "CONFIDENTIAL" }
      });
      expect(upload.statusCode).toBe(201);
      expect(calls[0]!.path).toBe(`/v2/models/${MODEL}/infer`);

      const message = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/messages`,
        headers,
        payload: {
          content: "What does this chart show?",
          model: "auto",
          classification: "CONFIDENTIAL",
          artifactReferences: [{ artifactId: (upload.json() as { artifact: { id: string } }).artifact.id }]
        }
      });
      expect(message.statusCode, message.body).toBe(200);
      const exchange = message.json() as { conversation: { model: string }; userMessage: { model: string }; assistantMessage: { model: string } };
      expect(exchange.assistantMessage.model).toBe(TEXT_MODEL);
      expect(exchange.userMessage.model).toBe("auto");
      expect(exchange.conversation.model).toBe("auto");
    } finally {
      await app.close();
    }
  });

  it("OpenAI-compatible: auto describes image_url parts with the vision model and answers with the text model", async () => {
    respond = () => textOutput("A bar chart of quarterly deposits.");
    const { app, headers } = await setup({ tritonBackend: "vllm", inputModalities: ["text", "image"] });
    try {
      const models = (await app.inject({ method: "GET", url: "/v1/models", headers })).json() as { data: Array<{ id: string }> };
      expect(models.data[0]!.id).toBe("auto");

      const completion = (model: string, url = `data:image/png;base64,${ONE_PIXEL_PNG}`) =>
        app.inject({
          method: "POST",
          url: "/v1/chat/completions",
          headers,
          payload: {
            model,
            messages: [{ role: "user", content: [{ type: "text", text: "What does this chart show?" }, { type: "image_url", image_url: { url } }] }]
          }
        });

      const auto = await completion("auto");
      expect(auto.statusCode, auto.body).toBe(200);
      expect(auto.headers["x-federis-auto-vision-model"]).toBe(MODEL);
      expect(auto.headers["x-federis-auto-answer-model"]).toBe(TEXT_MODEL);
      expect((auto.json() as { model: string }).model).toBe(TEXT_MODEL);
      expect(calls.some((call) => call.path === `/v2/models/${MODEL}/infer`)).toBe(true);

      // A specific model handles everything itself — or refuses what it can't.
      const textOnly = await completion(TEXT_MODEL);
      expect(textOnly.statusCode).toBe(400);
      expect((textOnly.json() as { error: { code: string } }).error.code).toBe("image_input_not_supported");

      const remote = await completion("auto", "http://169.254.169.254/latest/meta-data");
      expect(remote.statusCode).toBe(400);
      expect((remote.json() as { error: { code: string } }).error.code).toBe("invalid_image");
    } finally {
      await app.close();
    }
  });
});

describe("follow-up image prompts on a Triton diffusion model", () => {
  // A real 16x9 PNG, so an edit's "keep the previous shape" is read from the image itself.
  const WIDE_PNG = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAFUlEQVR4nGP4z8BAEiJN9agGWmkAACRlj3GqMTmoAAAAAElFTkSuQmCC";
  const intent = (value: Partial<ImageIntent>): ImageIntent => ({
    mode: "NEW",
    prompt: "A castle on a cliff",
    confidence: 0.9,
    source: "llm",
    reasons: [],
    ...value
  });
  const generate = (app: Awaited<ReturnType<typeof setup>>["app"], headers: Record<string, string>, conversationId: string, prompt: string) =>
    app.inject({
      method: "POST",
      url: `/api/chat/conversations/${conversationId}/images`,
      headers,
      payload: { prompt, classification: "CONFIDENTIAL" }
    });

  it("renders an edit from the previous image, at the ratio the prompt asked for", async () => {
    respond = () => textOutput(`data:image/png;base64,${WIDE_PNG}`);
    const { app, headers, conversation } = await setup({
      tritonBackend: "pytorch_diffusion",
      inputModalities: ["text", "image"],
      outputModalities: ["image"]
    });
    try {
      const classify = vi.spyOn(app.platform.queryService, "classifyImageIntent");
      expect((await generate(app, headers, conversation.id, "A castle on a cliff at dusk")).statusCode).toBe(201);
      classify.mockResolvedValueOnce(intent({ mode: "EDIT", aspectRatio: "9:16", prompt: "Change the sky to a storm; keep everything else." }));
      const response = await generate(app, headers, conversation.id, "isme toofan wala aasmaan kar do, aur vertical bana do");

      expect(response.statusCode).toBe(201);
      const exchange = GenerateChatImageResponseSchema.parse(response.json());
      expect(classify).toHaveBeenLastCalledWith(expect.objectContaining({ question: expect.stringContaining("toofan") }), { hasPreviousImage: true });
      expect(exchange.plan).toMatchObject({ mode: "EDIT", aspectRatio: "9:16", intentSource: "llm" });
      expect(input(calls[1]!, "reference_image")).toBe(`data:image/png;base64,${WIDE_PNG}`);
      expect(input(calls[1]!, "aspect_ratio")).toBe("9:16");
      expect(String(input(calls[1]!, "text_input"))).toContain("Change the sky to a storm");
      expect(exchange.assistantMessage.content).toMatch(/^Image edited by/u);
      expect(exchange.plan?.referenceArtifactId).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it("keeps the previous image's shape when an edit asks for none", async () => {
    respond = () => textOutput(`data:image/png;base64,${WIDE_PNG}`);
    const { app, headers, conversation } = await setup({ tritonBackend: "pytorch_diffusion", inputModalities: ["text", "image"], outputModalities: ["image"] });
    try {
      const classify = vi.spyOn(app.platform.queryService, "classifyImageIntent");
      await generate(app, headers, conversation.id, "A castle on a cliff at dusk");
      classify.mockResolvedValueOnce(intent({ mode: "EDIT", prompt: "Make the castle red." }));
      const exchange = GenerateChatImageResponseSchema.parse((await generate(app, headers, conversation.id, "make the castle red")).json());

      expect(exchange.plan).toMatchObject({ mode: "EDIT", aspectRatio: "16:9" });
      expect(input(calls[1]!, "aspect_ratio")).toBe("16:9");
    } finally {
      await app.close();
    }
  });

  it("renders a new image, prompt only, on a deployment from before the edit inputs existed", async () => {
    respond = () => textOutput(`data:image/png;base64,${WIDE_PNG}`);
    configInputs = ["text_input"];
    const { app, headers, conversation } = await setup({ tritonBackend: "pytorch_diffusion", inputModalities: ["text", "image"], outputModalities: ["image"] });
    try {
      const classify = vi.spyOn(app.platform.queryService, "classifyImageIntent");
      await generate(app, headers, conversation.id, "A castle on a cliff at dusk");
      classify.mockResolvedValueOnce(intent({ mode: "NEW", prompt: "A red castle on a cliff at dusk." }));
      const response = await generate(app, headers, conversation.id, "make the castle red");

      expect(response.statusCode).toBe(201);
      expect(classify).toHaveBeenLastCalledWith(expect.anything(), { hasPreviousImage: false });
      expect(calls.map((call) => call.inputs.map((i) => i.name))).toEqual([["text_input"], ["text_input"]]);
    } finally {
      await app.close();
    }
  });

  it("renders a new image when the model can't take a reference, whatever the prompt asked", async () => {
    respond = () => textOutput(`data:image/png;base64,${ONE_PIXEL_PNG}`);
    // A text-to-image model: no declared image input, no discovery evidence.
    const { app, headers, conversation } = await setup({ tritonBackend: "pytorch_diffusion", inputModalities: ["text"], outputModalities: ["image"] });
    try {
      const classify = vi.spyOn(app.platform.queryService, "classifyImageIntent");
      await generate(app, headers, conversation.id, "A castle on a cliff at dusk");
      classify.mockResolvedValueOnce(intent({ mode: "NEW", prompt: "A red castle on a cliff at dusk." }));
      const exchange = GenerateChatImageResponseSchema.parse((await generate(app, headers, conversation.id, "make the castle red")).json());

      expect(classify).toHaveBeenLastCalledWith(expect.anything(), { hasPreviousImage: false });
      expect(exchange.plan?.mode).toBe("NEW");
      expect(input(calls[1]!, "reference_image")).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("streams the plan before the finished image, and keeps the prompt above the image", async () => {
    respond = () => textOutput(`data:image/png;base64,${ONE_PIXEL_PNG}`);
    const { app, headers, conversation } = await setup({ tritonBackend: "pytorch_diffusion", outputModalities: ["image"] });
    try {
      vi.spyOn(app.platform.queryService, "classifyImageIntent").mockResolvedValueOnce(intent({ aspectRatio: "16:9" }));
      const response = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/images/stream`,
        headers,
        payload: { prompt: "A castle on a cliff, widescreen", classification: "CONFIDENTIAL" }
      });
      const events = response.body
        .split("\n\n")
        .filter((chunk) => chunk.startsWith("data:"))
        .map((chunk) => JSON.parse(chunk.slice(5)) as { type: string; plan?: { aspectRatio: string } });

      expect(events.map((event) => event.type)).toEqual(["plan", "done"]);
      expect(events[0]!.plan?.aspectRatio).toBe("16:9");
      const detail = ChatConversationDetailSchema.parse(
        (await app.inject({ method: "GET", url: `/api/chat/conversations/${conversation.id}`, headers })).json()
      );
      expect(detail.messages.map((message) => message.role)).toEqual(["USER", "ASSISTANT"]);
      expect(detail.messages[0]!.createdAt <= detail.messages[1]!.createdAt).toBe(true);
    } finally {
      await app.close();
    }
  });
});
