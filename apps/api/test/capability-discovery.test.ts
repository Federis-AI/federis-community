import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  detectModalitiesFromSourceModelId,
  detectCapabilityConflicts,
  detectCapabilityConflictsViaDiscovery,
  discoverHuggingFaceCapabilityEvidence,
  discoverBedrockCapabilityEvidence,
  discoverAzureOpenAiCapabilityEvidence,
  discoverAnthropicCapabilityEvidence,
  discoverTritonCapabilityEvidence,
  probeRuntimeMultimodalSupport,
  buildCapabilityProfile,
  buildProviderCapabilityProfile,
  resolveCapability,
  recordCapabilityEvidence,
  resolveEffectiveCapability,
  resolveChatModalitySupport,
  type CapabilityEvidenceItem
} from "../src/infrastructure/capability-discovery.js";

const databaseUrl = process.env.FEDERIS_POSTGRES_TEST_URL;

// ── Mock HF fetcher ─────────────────────────────────────────────────────
// Maps filename -> JSON body, or a sentinel string for a failure mode.
// Mirrors the real raw-content URL shape (.../{repo}/raw/{revision}/{file}).
type MockFile = Record<string, unknown> | "404" | "timeout" | "malformed";

const mockHfFetcher = (files: Record<string, MockFile>, hubMetadata?: { pipeline_tag?: string } | "404"): typeof fetch =>
  (async (input: RequestInfo | URL) => {
    const url = new URL(input.toString());
    if (url.pathname.includes("/api/models/")) {
      if (!hubMetadata || hubMetadata === "404") return { ok: false, status: 404 } as Response;
      return { ok: true, json: async () => hubMetadata } as unknown as Response;
    }
    const filename = url.pathname.split("/").pop()!;
    const entry = files[filename];
    if (entry === undefined || entry === "404") {
      return { ok: false, status: 404 } as Response;
    }
    if (entry === "timeout") {
      const error = new DOMException("The operation was aborted.", "AbortError");
      throw error;
    }
    if (entry === "malformed") {
      return { ok: true, text: async () => "{not valid json" } as unknown as Response;
    }
    return { ok: true, text: async () => JSON.stringify(entry) } as unknown as Response;
  }) as unknown as typeof fetch;

const TEXT_ONLY_CONFIG = { architectures: ["Qwen2ForCausalLM"], model_type: "qwen2" };
const QWEN2_VL_CONFIG = { architectures: ["Qwen2VLForConditionalGeneration"], model_type: "qwen2_vl", vision_config: { hidden_size: 1024 } };
const QWEN2_5_VL_CONFIG = { architectures: ["Qwen2_5_VLForConditionalGeneration"], model_type: "qwen2_5_vl", vision_config: {}, video_config: {} };
const EMBEDDING_CONFIG = { architectures: ["BertModel"], model_type: "bert" };
const UNKNOWN_ARCH_CONFIG = { architectures: ["SomeBrandNewArchitectureForCausalLM"], model_type: "some_brand_new" };

describe("detectModalitiesFromSourceModelId (regex heuristic — LOW confidence only)", () => {
  it("detects a known vision-language model naming convention as LOW confidence, not VERIFIED", () => {
    const result = detectModalitiesFromSourceModelId("Qwen/Qwen2-VL-7B-Instruct");
    expect(result).toHaveLength(1);
    expect(result[0]?.modality).toBe("image");
    expect(result[0]?.confidence).toBe("LOW");
  });

  it("detects llava-family naming", () => {
    const result = detectModalitiesFromSourceModelId("llava-hf/llava-1.5-7b-hf");
    expect(result.some((r) => r.modality === "image" && r.confidence === "LOW")).toBe(true);
  });

  it("detects paligemma naming", () => {
    const result = detectModalitiesFromSourceModelId("google/paligemma-3b-mix-224");
    expect(result.some((r) => r.modality === "image")).toBe(true);
  });

  it("detects pixtral naming", () => {
    const result = detectModalitiesFromSourceModelId("mistralai/Pixtral-12B-2409");
    expect(result.some((r) => r.modality === "image")).toBe(true);
  });

  it("returns no detections for a plain text model", () => {
    const result = detectModalitiesFromSourceModelId("Qwen/Qwen2.5-7B-Instruct");
    expect(result).toHaveLength(0);
  });
});

describe("detectCapabilityConflicts (sync, backward-compatible, zero-network fallback)", () => {
  it("warns when a vision model is deployed without declaring image input, and labels itself LOW confidence/heuristic", () => {
    const warning = detectCapabilityConflicts("Qwen/Qwen2-VL-7B-Instruct", undefined);
    expect(warning).toContain("image");
    expect(warning).toContain("LOW confidence");
    expect(warning).not.toContain("VERIFIED");
  });

  it("returns undefined when the admin already declared the detected modality", () => {
    const warning = detectCapabilityConflicts("Qwen/Qwen2-VL-7B-Instruct", ["text", "image"]);
    expect(warning).toBeUndefined();
  });

  it("returns undefined for a plain text model with no declared modalities", () => {
    const warning = detectCapabilityConflicts("Qwen/Qwen2.5-7B-Instruct", undefined);
    expect(warning).toBeUndefined();
  });
});

describe("discoverHuggingFaceCapabilityEvidence — config.json analysis", () => {
  it("a text-only model: text SUPPORTED, image/audio/video UNSUPPORTED, all HIGH confidence via the architecture_registry table", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("Qwen/Qwen2.5-7B-Instruct", {
      fetcher: mockHfFetcher({ "config.json": TEXT_ONLY_CONFIG })
    });
    expect(result.error).toBeUndefined();
    const image = result.evidence.find((e) => e.capability === "image_input");
    expect(image?.status).toBe("UNSUPPORTED");
    expect(image?.confidence).toBe("HIGH");
    expect(image?.source).toBe("architecture_registry");
    const text = result.evidence.find((e) => e.capability === "text_input");
    expect(text?.status).toBe("SUPPORTED");
  });

  it("a known vision-language model: image SUPPORTED HIGH via the architecture_registry table + vision_config block (hf_config)", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("Qwen/Qwen2-VL-7B-Instruct", {
      fetcher: mockHfFetcher({ "config.json": QWEN2_VL_CONFIG })
    });
    const imageEvidence = result.evidence.filter((e) => e.capability === "image_input" && e.status === "SUPPORTED");
    expect(imageEvidence.length).toBeGreaterThanOrEqual(1);
    expect(imageEvidence.every((e) => e.confidence === "HIGH" && (e.source === "architecture_registry" || e.source === "hf_config"))).toBe(true);
    // the vision_config block specifically is genuine structural evidence, sourced as hf_config
    expect(imageEvidence.some((e) => e.source === "hf_config")).toBe(true);
    // video should be UNSUPPORTED for Qwen2-VL (not Qwen2.5-VL)
    const video = result.evidence.find((e) => e.capability === "video_input" && e.origin?.includes("architectures"));
    expect(video?.status).toBe("UNSUPPORTED");
  });

  it("an image+video model (Qwen2.5-VL): both image and video SUPPORTED", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("Qwen/Qwen2.5-VL-7B-Instruct", {
      fetcher: mockHfFetcher({ "config.json": QWEN2_5_VL_CONFIG })
    });
    expect(result.evidence.some((e) => e.capability === "image_input" && e.status === "SUPPORTED")).toBe(true);
    expect(result.evidence.some((e) => e.capability === "video_input" && e.status === "SUPPORTED")).toBe(true);
  });

  it("an embedding model: task_embed SUPPORTED, task_generate UNSUPPORTED", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("BAAI/bge-m3", {
      fetcher: mockHfFetcher({ "config.json": EMBEDDING_CONFIG })
    });
    const embed = result.evidence.find((e) => e.capability === "task_embed");
    const generate = result.evidence.find((e) => e.capability === "task_generate");
    expect(embed?.status).toBe("SUPPORTED");
    expect(generate?.status).toBe("UNSUPPORTED");
  });

  it("an unknown architecture: UNKNOWN status, MEDIUM confidence, no wrong guess", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("some-org/brand-new-model", {
      fetcher: mockHfFetcher({ "config.json": UNKNOWN_ARCH_CONFIG })
    });
    const image = result.evidence.find((e) => e.capability === "image_input");
    expect(image?.status).toBe("UNKNOWN");
    expect(image?.confidence).toBe("MEDIUM");
  });
});

describe("discoverHuggingFaceCapabilityEvidence — Hub metadata (pipeline_tag)", () => {
  it("maps pipeline_tag=text-generation to task_generate SUPPORTED, hf_metadata source, HIGH confidence", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("Qwen/Qwen2.5-7B-Instruct", {
      fetcher: mockHfFetcher({}, { pipeline_tag: "text-generation" })
    });
    const generate = result.evidence.find((e) => e.capability === "task_generate");
    expect(generate?.status).toBe("SUPPORTED");
    expect(generate?.source).toBe("hf_metadata");
    expect(generate?.confidence).toBe("HIGH");
  });

  it("maps pipeline_tag=feature-extraction to task_embed SUPPORTED", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("BAAI/bge-m3", {
      fetcher: mockHfFetcher({}, { pipeline_tag: "feature-extraction" })
    });
    const embed = result.evidence.find((e) => e.capability === "task_embed");
    expect(embed?.status).toBe("SUPPORTED");
    expect(embed?.source).toBe("hf_metadata");
  });

  it("a vision-language model writes text: image-text-to-text and the other text-out tags are task_generate", async () => {
    for (const tag of ["image-text-to-text", "visual-question-answering", "image-to-text", "video-text-to-text", "audio-text-to-text"]) {
      const result = await discoverHuggingFaceCapabilityEvidence("Qwen/Qwen3.5-2B", { fetcher: mockHfFetcher({}, { pipeline_tag: tag }) });
      expect(result.evidence.find((e) => e.capability === "task_generate")?.status).toBe("SUPPORTED");
    }
    // The whole profile resolves to one task, so the form needs no manual choice.
    const profile = await buildCapabilityProfile("Qwen/Qwen3.5-2B", { fetcher: mockHfFetcher({}, { pipeline_tag: "image-text-to-text" }) });
    expect(profile.tasks.generate).toBe("SUPPORTED");
    expect(profile.tasks.embed).not.toBe("SUPPORTED");
  });

  it("maps pipeline_tag=image-text-to-text to image_input SUPPORTED", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("some/vlm", {
      fetcher: mockHfFetcher({}, { pipeline_tag: "image-text-to-text" })
    });
    const image = result.evidence.find((e) => e.capability === "image_input");
    expect(image?.status).toBe("SUPPORTED");
    expect(image?.source).toBe("hf_metadata");
  });

  it("maps pipeline_tag=text-to-image to image_output SUPPORTED", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("some/image-gen", {
      fetcher: mockHfFetcher({}, { pipeline_tag: "text-to-image" })
    });
    const imageOutput = result.evidence.find((e) => e.capability === "image_output");
    expect(imageOutput?.status).toBe("SUPPORTED");
    expect(imageOutput?.source).toBe("hf_metadata");
  });

  it("maps pipeline_tag=image-to-image to both image_input (a reference) and image_output", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("black-forest-labs/FLUX.2-klein-4B", {
      fetcher: mockHfFetcher({}, { pipeline_tag: "image-to-image" })
    });
    expect(result.evidence.find((e) => e.capability === "image_input")?.status).toBe("SUPPORTED");
    expect(result.evidence.find((e) => e.capability === "image_output")?.status).toBe("SUPPORTED");
  });

  it("an unrecognized pipeline_tag produces no evidence, never a guess", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("some/repo", {
      fetcher: mockHfFetcher({}, { pipeline_tag: "some-future-pipeline-tag" })
    });
    expect(result.evidence.filter((e) => e.source === "hf_metadata")).toEqual([]);
  });

  it("Hub metadata unreachable (404) degrades to no evidence from this source, other sources unaffected", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("Qwen/Qwen2.5-7B-Instruct", {
      fetcher: mockHfFetcher({ "config.json": TEXT_ONLY_CONFIG }, "404")
    });
    expect(result.evidence.some((e) => e.source === "hf_metadata")).toBe(false);
    expect(result.evidence.some((e) => e.source === "architecture_registry")).toBe(true);
  });

  it("pipeline_tag (hf_metadata) outranks the hardcoded architecture_registry table when both disagree", async () => {
    // config.json says an architecture this platform doesn't recognize (falls
    // to architecture_registry UNKNOWN/MEDIUM); the Hub's own pipeline_tag
    // says text-generation — real curated data should win.
    const result = await discoverHuggingFaceCapabilityEvidence("some-org/brand-new-model", {
      fetcher: mockHfFetcher({ "config.json": UNKNOWN_ARCH_CONFIG }, { pipeline_tag: "text-generation" })
    });
    const generateEvidence = result.evidence.filter((e) => e.capability === "task_generate");
    const resolved = resolveCapability("task_generate", generateEvidence);
    expect(resolved.status).toBe("SUPPORTED");
    expect(resolved.confidence).toBe("HIGH");
    expect(resolved.evidence[0]?.source).toBe("hf_metadata");
    // the weaker architecture_registry evidence is retained, not discarded
    expect(generateEvidence.some((e) => e.source === "architecture_registry")).toBe(true);
  });
});

describe("discoverHuggingFaceCapabilityEvidence — processor/preprocessor analysis", () => {
  it("detects an image processor", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("some/vlm", {
      fetcher: mockHfFetcher({ "config.json": TEXT_ONLY_CONFIG, "preprocessor_config.json": { image_processor_type: "Qwen2VLImageProcessor" } })
    });
    const image = result.evidence.find((e) => e.capability === "image_input" && e.source === "hf_processor");
    expect(image?.status).toBe("SUPPORTED");
    expect(image?.confidence).toBe("HIGH");
  });

  it("detects a video processor", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("some/vlm", {
      fetcher: mockHfFetcher({ "config.json": TEXT_ONLY_CONFIG, "processor_config.json": { video_processor_type: "Qwen2VLVideoProcessor" } })
    });
    const video = result.evidence.find((e) => e.capability === "video_input" && e.source === "hf_processor");
    expect(video?.status).toBe("SUPPORTED");
  });

  it("detects an audio feature extractor", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("some/audio-model", {
      fetcher: mockHfFetcher({ "config.json": TEXT_ONLY_CONFIG, "preprocessor_config.json": { feature_extractor_type: "WhisperFeatureExtractor" } })
    });
    const audio = result.evidence.find((e) => e.capability === "audio_input" && e.source === "hf_processor");
    expect(audio?.status).toBe("SUPPORTED");
  });

  it("produces no processor evidence when processor files are missing (404)", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("some/text-model", {
      fetcher: mockHfFetcher({ "config.json": TEXT_ONLY_CONFIG })
    });
    expect(result.evidence.some((e) => e.source === "hf_processor")).toBe(false);
    // config.json alone is still enough to succeed overall
    expect(result.error).toBeUndefined();
  });
});

describe("buildCapabilityProfile — heuristic fallback when no HF files are reachable", () => {
  for (const [repo, modality] of [
    ["Qwen/Qwen2-VL-7B-Instruct", "image"],
    ["llava-hf/llava-1.5-7b-hf", "image"],
    ["google/paligemma-3b-mix-224", "image"],
    ["mistralai/Pixtral-12B-2409", "image"]
  ] as const) {
    it(`${repo}: falls back to LOW-confidence heuristic evidence when HF is unreachable`, async () => {
      const profile = await buildCapabilityProfile(repo, { fetcher: mockHfFetcher({}) });
      expect(profile.discoveryError).toBeDefined();
      expect(profile.inputModalities[modality]).toBe("SUPPORTED");
      const winningEvidence = profile.evidence.filter((e) => e.capability === `${modality}_input`);
      expect(winningEvidence.every((e) => e.confidence === "LOW" && e.source === "heuristic")).toBe(true);
    });
  }
});

describe("buildCapabilityProfile — outputModalities aggregation (bug fix: real output evidence was previously discarded)", () => {
  it("defaults to text=SUPPORTED, everything else UNKNOWN when no output evidence exists at all (preserves prior default behavior)", async () => {
    const profile = await buildCapabilityProfile("meta-llama/Llama-3.2-3B-Instruct", { fetcher: mockHfFetcher({}) });
    expect(profile.outputModalities).toEqual({ text: "SUPPORTED", image: "UNKNOWN", audio: "UNKNOWN", video: "UNKNOWN" });
  });

  it("surfaces real image-output evidence from pipeline_tag=text-to-image, and no longer defaults text to SUPPORTED once other output evidence exists", async () => {
    const profile = await buildCapabilityProfile("stabilityai/stable-diffusion-xl-base-1.0", {
      fetcher: mockHfFetcher({}, { pipeline_tag: "text-to-image" })
    });
    expect(profile.outputModalities.image).toBe("SUPPORTED");
    expect(profile.outputModalities.text).toBe("UNKNOWN");
  });

  it("surfaces real video-output evidence from pipeline_tag=text-to-video", async () => {
    const profile = await buildCapabilityProfile("damo-vilab/text-to-video-ms-1.7b", {
      fetcher: mockHfFetcher({}, { pipeline_tag: "text-to-video" })
    });
    expect(profile.outputModalities.video).toBe("SUPPORTED");
  });

  it("architecture_registry now contributes real output-modality evidence (was previously dead data — rule.outputModalities was declared but never read)", async () => {
    const profile = await buildCapabilityProfile("some-org/llama-based-model", {
      fetcher: mockHfFetcher({ "config.json": { architectures: ["LlamaForCausalLM"] } })
    });
    expect(profile.outputModalities.text).toBe("SUPPORTED");
    const textOutputEvidence = profile.evidence.find((e) => e.capability === "text_output" && e.source === "architecture_registry");
    expect(textOutputEvidence?.status).toBe("SUPPORTED");
  });

  it("an embedding-only architecture (BertModel) is correctly marked as NOT producing text output", async () => {
    const profile = await buildCapabilityProfile("some-org/bert-embedder", {
      fetcher: mockHfFetcher({ "config.json": { architectures: ["BertModel"] } })
    });
    expect(profile.outputModalities.text).toBe("UNSUPPORTED");
  });
});

describe("HF discovery failure handling", () => {
  it("404 on every file degrades to a discoveryError, never throws", async () => {
    const profile = await buildCapabilityProfile("nonexistent/repo-that-does-not-exist", { fetcher: mockHfFetcher({}) });
    expect(profile.discoveryError).toBeTruthy();
    expect(profile.inspectedFiles).toEqual([]);
  });

  it("a network timeout/abort on config.json degrades to no evidence from that file, not a thrown error", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("some/repo", { fetcher: mockHfFetcher({ "config.json": "timeout" }) });
    expect(result.evidence).toEqual([]);
    expect(result.error).toBeDefined();
  });

  it("malformed JSON in config.json is treated as no evidence from that file", async () => {
    const result = await discoverHuggingFaceCapabilityEvidence("some/repo", { fetcher: mockHfFetcher({ "config.json": "malformed" }) });
    expect(result.evidence).toEqual([]);
  });

  it("an unreachable/network-error repository never throws — buildCapabilityProfile still returns a safe UNKNOWN-shaped profile", async () => {
    const failingFetcher = (async () => {
      throw new Error("getaddrinfo ENOTFOUND huggingface.co");
    }) as unknown as typeof fetch;
    await expect(buildCapabilityProfile("some/repo", { fetcher: failingFetcher })).resolves.toBeDefined();
    const profile = await buildCapabilityProfile("some/repo", { fetcher: failingFetcher });
    expect(profile.inputModalities.image).toBe("UNKNOWN");
  });

  it("egress policy blocking huggingface.co (sovereign profile) is respected and never attempts the request", async () => {
    let called = false;
    const fetcher = (async () => {
      called = true;
      return { ok: true, text: async () => JSON.stringify(TEXT_ONLY_CONFIG) } as unknown as Response;
    }) as unknown as typeof fetch;
    const egressPolicyEngine = { check: () => ({ allowed: false, reason: "Model downloads — blocked in sovereign profiles." }) };
    const result = await discoverHuggingFaceCapabilityEvidence("some/repo", { fetcher, egressPolicyEngine });
    expect(called).toBe(false);
    expect(result.error).toContain("egress policy");
  });

  it("provider is not Hugging Face — detectCapabilityConflictsViaDiscovery still degrades safely (no HF signal expected)", async () => {
    const { warning, profile } = await detectCapabilityConflictsViaDiscovery("bedrock-opaque-model-id", undefined, { fetcher: mockHfFetcher({}) });
    expect(warning).toBeUndefined();
    expect(profile.inputModalities.image).toBe("UNKNOWN");
  });
});

describe("resolveCapability — evidence merging / precedence / conflict handling", () => {
  it("hf_config (HIGH) outranks a contradictory heuristic (LOW) — both retained, config wins", () => {
    const items: CapabilityEvidenceItem[] = [
      { capability: "image_input", source: "heuristic", confidence: "LOW", status: "SUPPORTED", reason: "repo name looks like a VLM" },
      { capability: "image_input", source: "hf_config", confidence: "HIGH", status: "UNSUPPORTED", reason: "architecture is text-only" }
    ];
    const result = resolveCapability("image_input", items);
    expect(result.status).toBe("UNSUPPORTED");
    expect(result.confidence).toBe("HIGH");
    expect(result.evidence).toHaveLength(2); // nothing silently deleted
    expect(result.evidence.some((e) => e.source === "heuristic")).toBe(true);
  });

  it("hf_processor outranks hf_metadata", () => {
    const items: CapabilityEvidenceItem[] = [
      { capability: "text_input", source: "hf_metadata", confidence: "MEDIUM", status: "SUPPORTED", reason: "tokenizer present" },
      { capability: "text_input", source: "hf_processor", confidence: "HIGH", status: "UNSUPPORTED", reason: "no text processor found" }
    ];
    const result = resolveCapability("text_input", items);
    expect(result.status).toBe("UNSUPPORTED");
  });

  it("admin_declared is excluded from discovery precedence by default (includeDeclared: false)", () => {
    const items: CapabilityEvidenceItem[] = [
      { capability: "image_input", source: "admin_declared", confidence: "MEDIUM", status: "SUPPORTED", reason: "admin checked the box" },
      { capability: "image_input", source: "heuristic", confidence: "LOW", status: "SUPPORTED", reason: "regex match" }
    ];
    const result = resolveCapability("image_input", items, { includeDeclared: false });
    expect(result.evidence.every((e) => e.source !== "admin_declared")).toBe(true);
  });

  it("no evidence at all resolves to UNKNOWN, never a guess", () => {
    const result = resolveCapability("audio_input", []);
    expect(result.status).toBe("UNKNOWN");
    expect(result.confidence).toBe("UNKNOWN");
  });
});

describe("detectCapabilityConflictsViaDiscovery — never mutates deploy configuration", () => {
  it("real HF evidence confirms a declared modality: no warning", async () => {
    const { warning } = await detectCapabilityConflictsViaDiscovery("Qwen/Qwen2-VL-7B-Instruct", ["text", "image"], {
      fetcher: mockHfFetcher({ "config.json": QWEN2_VL_CONFIG })
    });
    expect(warning).toBeUndefined();
  });

  it("real HF evidence finds an undeclared capability: warns with real evidence detail, HIGH confidence", async () => {
    const { warning } = await detectCapabilityConflictsViaDiscovery("Qwen/Qwen2-VL-7B-Instruct", undefined, {
      fetcher: mockHfFetcher({ "config.json": QWEN2_VL_CONFIG })
    });
    expect(warning).toContain("HIGH confidence");
    expect(warning).toContain("hf_config");
  });

  it("only returns a warning/evidence — the function's return type carries no deployment configuration to mutate", async () => {
    const result = await detectCapabilityConflictsViaDiscovery("Qwen/Qwen2-VL-7B-Instruct", undefined, {
      fetcher: mockHfFetcher({ "config.json": QWEN2_VL_CONFIG })
    });
    expect(Object.keys(result).sort()).toEqual(["profile", "warning"]);
  });
});

// ── Provider adapters ─────────────────────────────────────────────────────

const jsonResponse = (body: unknown, ok = true, status = 200): Response =>
  ({ ok, status, json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response);

describe("discoverBedrockCapabilityEvidence", () => {
  const credentials = { region: "us-east-1", accessKeyId: "AKIA_TEST", secretAccessKey: "secret" };

  it("maps real GetFoundationModel inputModalities/outputModalities to evidence", async () => {
    const fetcher = (async () =>
      jsonResponse({ modelDetails: { inputModalities: ["TEXT", "IMAGE"], outputModalities: ["TEXT"] } })) as unknown as typeof fetch;
    const result = await discoverBedrockCapabilityEvidence("anthropic.claude-3-sonnet", credentials, { fetcher });
    const image = result.evidence.find((e) => e.capability === "image_input");
    expect(image?.status).toBe("SUPPORTED");
    expect(image?.confidence).toBe("HIGH");
    expect(image?.source).toBe("provider_metadata");
    const audio = result.evidence.find((e) => e.capability === "audio_input");
    expect(audio?.status).toBe("UNSUPPORTED");
  });

  it("degrades safely without throwing when credentials are missing", async () => {
    const result = await discoverBedrockCapabilityEvidence("anthropic.claude-3-sonnet", { region: "us-east-1", accessKeyId: "", secretAccessKey: "" });
    expect(result.evidence).toEqual([]);
    expect(result.error).toBeTruthy();
  });

  it("degrades safely on a non-ok HTTP response", async () => {
    const fetcher = (async () => jsonResponse({}, false, 404)) as unknown as typeof fetch;
    const result = await discoverBedrockCapabilityEvidence("nonexistent-model", credentials, { fetcher });
    expect(result.evidence).toEqual([]);
    expect(result.error).toContain("404");
  });

  it("respects egress policy and never attempts the request when denied", async () => {
    let called = false;
    const fetcher = (async () => {
      called = true;
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const result = await discoverBedrockCapabilityEvidence("anthropic.claude-3-sonnet", credentials, {
      fetcher,
      egressPolicyEngine: { check: () => ({ allowed: false, reason: "AWS blocked" }) }
    });
    expect(called).toBe(false);
    expect(result.error).toContain("egress policy");
  });
});

describe("discoverAzureOpenAiCapabilityEvidence", () => {
  it("maps real Models List capabilities.chat_completion/embeddings to task evidence", async () => {
    const fetcher = (async () =>
      jsonResponse({ data: [{ id: "gpt-4o", capabilities: { chat_completion: true, embeddings: false } }] })) as unknown as typeof fetch;
    const result = await discoverAzureOpenAiCapabilityEvidence("https://my-resource.openai.azure.com", "gpt-4o", "key123", { fetcher });
    const generate = result.evidence.find((e) => e.capability === "task_generate");
    const embed = result.evidence.find((e) => e.capability === "task_embed");
    expect(generate?.status).toBe("SUPPORTED");
    expect(embed?.status).toBe("UNSUPPORTED");
    // Azure's schema has no modality field — this adapter must never guess image support from it.
    expect(result.evidence.some((e) => e.capability === "image_input")).toBe(false);
  });

  it("degrades safely when the deployment id has no matching entry", async () => {
    const fetcher = (async () => jsonResponse({ data: [] })) as unknown as typeof fetch;
    const result = await discoverAzureOpenAiCapabilityEvidence("https://my-resource.openai.azure.com", "gpt-4o", "key123", { fetcher });
    expect(result.evidence).toEqual([]);
    expect(result.error).toBeTruthy();
  });
});

describe("discoverAnthropicCapabilityEvidence (static, documented model family — no network)", () => {
  it("Claude 3+ models are marked as supporting image input, MEDIUM confidence", () => {
    const result = discoverAnthropicCapabilityEvidence("claude-3-5-sonnet-20241022");
    expect(result.evidence[0]?.status).toBe("SUPPORTED");
    expect(result.evidence[0]?.confidence).toBe("MEDIUM");
    expect(result.evidence[0]?.source).toBe("provider_metadata");
  });

  it("an unrecognized model id is UNKNOWN, never a guess", () => {
    const result = discoverAnthropicCapabilityEvidence("some-future-model-id");
    expect(result.evidence[0]?.status).toBe("UNKNOWN");
  });
});

describe("discoverTritonCapabilityEvidence", () => {
  it("detects an image-named input tensor as structural evidence", async () => {
    const fetcher = (async () => jsonResponse({ input: [{ name: "IMAGE_INPUT", data_type: "TYPE_UINT8", dims: [3, 224, 224] }] })) as unknown as typeof fetch;
    const result = await discoverTritonCapabilityEvidence("http://triton:8001", "my-vision-model", { fetcher });
    expect(result.evidence[0]?.status).toBe("SUPPORTED");
    expect(result.evidence[0]?.confidence).toBe("MEDIUM");
  });

  it("an optional image-named tensor is a backend parameter, not evidence the model reads images", async () => {
    const fetcher = (async () =>
      jsonResponse({
        input: [
          { name: "text_input", data_type: "TYPE_STRING" },
          { name: "reference_image", data_type: "TYPE_STRING", optional: true }
        ]
      })) as unknown as typeof fetch;
    const result = await discoverTritonCapabilityEvidence("http://triton:8001", "sdxl", { fetcher });
    expect(result.evidence[0]?.status).toBe("UNKNOWN");
  });

  it("no image-suggestive tensor is UNKNOWN, not a negative confirmation", async () => {
    const fetcher = (async () => jsonResponse({ input: [{ name: "TEXT_INPUT", data_type: "TYPE_STRING" }] })) as unknown as typeof fetch;
    const result = await discoverTritonCapabilityEvidence("http://triton:8001", "my-text-model", { fetcher });
    expect(result.evidence[0]?.status).toBe("UNKNOWN");
  });

  it("degrades safely when the model config endpoint is unreachable", async () => {
    const fetcher = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const result = await discoverTritonCapabilityEvidence("http://triton:8001", "my-model", { fetcher });
    expect(result.evidence).toEqual([]);
    expect(result.error).toBeTruthy();
  });
});

describe("probeRuntimeMultimodalSupport (real live request, strongest evidence tier)", () => {
  it("a successful OpenAI-shaped probe is HIGH confidence SUPPORTED via runtime_probe", async () => {
    const fetcher = (async () => jsonResponse({ choices: [{ message: { content: "OK" } }] })) as unknown as typeof fetch;
    const result = await probeRuntimeMultimodalSupport("http://vlm.internal/v1", "federis-qwen2-vl", "openai", { fetcher });
    expect(result.evidence[0]?.status).toBe("SUPPORTED");
    expect(result.evidence[0]?.confidence).toBe("HIGH");
    expect(result.evidence[0]?.source).toBe("runtime_probe");
  });

  it("a clear 'unsupported content type' rejection is HIGH confidence UNSUPPORTED", async () => {
    const fetcher = (async () => jsonResponse({ error: "Unsupported content type: image_url is not supported by this model." }, false, 400)) as unknown as typeof fetch;
    const result = await probeRuntimeMultimodalSupport("http://text-only.internal/v1", "text-model", "openai", { fetcher });
    expect(result.evidence[0]?.status).toBe("UNSUPPORTED");
    expect(result.evidence[0]?.confidence).toBe("HIGH");
  });

  it("an unrelated failure (auth, rate limit) is inconclusive — no evidence, never a wrong guess", async () => {
    const fetcher = (async () => jsonResponse({ error: "Invalid API key" }, false, 401)) as unknown as typeof fetch;
    const result = await probeRuntimeMultimodalSupport("http://vlm.internal/v1", "federis-qwen2-vl", "openai", { fetcher });
    expect(result.evidence).toEqual([]);
    expect(result.error).toBeTruthy();
  });

  it("an Anthropic-shaped probe sends the correct headers and content block shape", async () => {
    let capturedInit: RequestInit | undefined;
    const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return jsonResponse({ content: [{ type: "text", text: "OK" }] });
    }) as unknown as typeof fetch;
    await probeRuntimeMultimodalSupport("https://api.anthropic.com/v1", "claude-3-5-sonnet-20241022", "anthropic", {
      fetcher,
      apiKey: "sk-ant-test"
    });
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-ant-test");
    expect(headers["anthropic-version"]).toBeTruthy();
    const body = JSON.parse(capturedInit?.body as string);
    expect(body.messages[0].content[1].type).toBe("image");
  });

  it("respects egress policy and never attempts the request when denied", async () => {
    let called = false;
    const fetcher = (async () => {
      called = true;
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const result = await probeRuntimeMultimodalSupport("http://vlm.internal/v1", "model", "openai", {
      fetcher,
      egressPolicyEngine: { check: () => ({ allowed: false, reason: "blocked" }) }
    });
    expect(called).toBe(false);
    expect(result.error).toContain("egress policy");
  });
});

describe("buildProviderCapabilityProfile — orchestration across providers", () => {
  it("dispatches to Bedrock when runtimeTarget is bedrock with credentials", async () => {
    const fetcher = (async () => jsonResponse({ modelDetails: { inputModalities: ["TEXT", "IMAGE"] } })) as unknown as typeof fetch;
    const profile = await buildProviderCapabilityProfile(
      {
        runtimeTarget: "bedrock",
        providerModelId: "anthropic.claude-3-sonnet",
        awsCredentials: { region: "us-east-1", accessKeyId: "a", secretAccessKey: "b" }
      },
      { fetcher }
    );
    expect(profile.inputModalities.image).toBe("SUPPORTED");
  });

  it("dispatches to Anthropic's static table when runtimeTarget is external_anthropic — no network call made", async () => {
    let called = false;
    const fetcher = (async () => {
      called = true;
      return jsonResponse({});
    }) as unknown as typeof fetch;
    const profile = await buildProviderCapabilityProfile(
      { runtimeTarget: "external_anthropic", providerModelId: "claude-3-5-sonnet-20241022" },
      { fetcher }
    );
    expect(called).toBe(false);
    expect(profile.inputModalities.image).toBe("SUPPORTED");
  });

  it("ray_serve with no HF evidence reachable and no runtime probe requested stays UNKNOWN — never a guess", async () => {
    const profile = await buildProviderCapabilityProfile(
      { runtimeTarget: "ray_serve", providerModelId: "some-model", endpointUrl: "http://ray:8000" },
      { fetcher: mockHfFetcher({}) }
    );
    expect(profile.inputModalities.image).toBe("UNKNOWN");
  });

  it("triton and ray_serve serve HF weights in this platform — dispatches real HF config/Hub discovery, not just a Triton-specific guess", async () => {
    for (const runtimeTarget of ["triton", "ray_serve"] as const) {
      const profile = await buildProviderCapabilityProfile(
        { runtimeTarget, providerModelId: "Qwen/Qwen2-VL-7B-Instruct" },
        { fetcher: mockHfFetcher({ "config.json": QWEN2_VL_CONFIG }) }
      );
      expect(profile.inputModalities.image).toBe("SUPPORTED");
      expect(profile.evidence.some((e) => e.source === "hf_config")).toBe(true);
    }
  });

  it("for triton, real hf_config structural evidence (rank 1) outranks its own live tensor-name evidence (provider_metadata, rank 2) when both are reachable", async () => {
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(input.toString());
      if (url.pathname.includes("/v2/models/")) {
        // Triton's own check finds no image-looking tensor — inconclusive
        // (UNKNOWN), not a contradiction, but still weaker-ranked evidence.
        return jsonResponse({ input: [{ name: "TEXT_INPUT", data_type: "TYPE_STRING" }] });
      }
      return mockHfFetcher({ "config.json": QWEN2_VL_CONFIG })(input as never);
    }) as unknown as typeof fetch;
    const profile = await buildProviderCapabilityProfile(
      { runtimeTarget: "triton", providerModelId: "Qwen/Qwen2-VL-7B-Instruct", endpointUrl: "http://triton:8001" },
      { fetcher }
    );
    // Real config.json vision_config block (hf_config, rank 1, HIGH
    // confidence, SUPPORTED) wins over Triton's own inconclusive tensor
    // check (provider_metadata, rank 2) — both retained as evidence.
    expect(profile.inputModalities.image).toBe("SUPPORTED");
    const imageEvidence = profile.evidence.filter((e) => e.capability === "image_input");
    expect(imageEvidence.some((e) => e.source === "provider_metadata")).toBe(true);
    expect(imageEvidence.some((e) => e.source === "hf_config")).toBe(true);
    const resolved = resolveCapability("image_input", imageEvidence);
    expect(resolved.evidence[0]?.source).toBe("hf_config");
  });

  it("ray_serve WITH includeRuntimeProbe opted in gets real runtime_probe evidence", async () => {
    const fetcher = (async () => jsonResponse({ choices: [{ message: { content: "OK" } }] })) as unknown as typeof fetch;
    const profile = await buildProviderCapabilityProfile(
      { runtimeTarget: "ray_serve", providerModelId: "some-model", endpointUrl: "http://ray:8000", includeRuntimeProbe: true },
      { fetcher }
    );
    expect(profile.inputModalities.image).toBe("SUPPORTED");
    expect(profile.evidence.some((e) => e.source === "runtime_probe")).toBe(true);
  });

  it("runtime_probe outranks a contradictory provider_metadata result", async () => {
    // Bedrock says text-only, but a live probe (opted in) actually succeeds
    // with an image — runtime_probe must win, both evidence items retained.
    let call = 0;
    const fetcher = (async () => {
      call += 1;
      return call === 1
        ? jsonResponse({ modelDetails: { inputModalities: ["TEXT"] } })
        : jsonResponse({ choices: [{ message: { content: "OK" } }] });
    }) as unknown as typeof fetch;
    const profile = await buildProviderCapabilityProfile(
      {
        runtimeTarget: "bedrock",
        providerModelId: "some.model",
        endpointUrl: "http://bedrock-runtime.internal/v1",
        awsCredentials: { region: "us-east-1", accessKeyId: "a", secretAccessKey: "b" },
        includeRuntimeProbe: true
      },
      { fetcher }
    );
    expect(profile.inputModalities.image).toBe("SUPPORTED");
    const evidenceForImage = profile.evidence.filter((e) => e.capability === "image_input");
    expect(evidenceForImage.length).toBeGreaterThanOrEqual(2);
    expect(evidenceForImage.some((e) => e.source === "provider_metadata" && e.status === "UNSUPPORTED")).toBe(true);
  });
});

describe.runIf(Boolean(databaseUrl))("recordCapabilityEvidence / resolveEffectiveCapability against PostgreSQL", () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  afterAll(async () => {
    await pool.end();
  });

  it("resolves UNKNOWN when no evidence has ever been recorded for a model", async () => {
    const result = await resolveEffectiveCapability(pool, `no-evidence-${Date.now()}`, "image_input");
    expect(result.status).toBe("UNKNOWN");
    expect(result.confidence).toBe("UNKNOWN");
  });

  it("persists a full discovered profile and resolves it back with hf_config as the winning source", async () => {
    const modelId = `vlm-evidence-${Date.now()}`;
    const profile = await buildCapabilityProfile("Qwen/Qwen2-VL-7B-Instruct", {
      fetcher: mockHfFetcher({ "config.json": QWEN2_VL_CONFIG })
    });
    await recordCapabilityEvidence(pool, modelId, profile, "abc123sha");
    const result = await resolveEffectiveCapability(pool, modelId, "image_input");
    expect(result.status).toBe("SUPPORTED");
    expect(result.confidence).toBe("HIGH");
    expect(result.evidence.some((e) => e.source === "hf_config")).toBe(true);
  });

  it("falls back to heuristic-only LOW confidence when only regex evidence was recorded", async () => {
    const modelId = `heuristic-only-${Date.now()}`;
    const profile = await buildCapabilityProfile("Qwen/Qwen2-VL-7B-Instruct", { fetcher: mockHfFetcher({}) });
    await recordCapabilityEvidence(pool, modelId, profile);
    const result = await resolveEffectiveCapability(pool, modelId, "image_input");
    expect(result.status).toBe("SUPPORTED");
    expect(result.confidence).toBe("LOW");
    expect(result.evidence.every((e) => e.source === "heuristic")).toBe(true);
  });

  describe("resolveChatModalitySupport — per-conversation chat UI gate", () => {
    it("catalog-declared inputModalities is enough, no DB lookup needed", async () => {
      const support = await resolveChatModalitySupport(pool, { id: "any-model", runtimeTarget: "vllm", inputModalities: ["text", "image"] }, "image", "input");
      expect(support.supported).toBe(true);
      expect(support.source).toBe("catalog_declared");
    });

    it("falls through to persisted discovery evidence when not catalog-declared", async () => {
      const modelId = `discovered-only-${Date.now()}`;
      const profile = await buildCapabilityProfile("Qwen/Qwen2-VL-7B-Instruct", { fetcher: mockHfFetcher({ "config.json": QWEN2_VL_CONFIG }) });
      await recordCapabilityEvidence(pool, modelId, profile);
      const support = await resolveChatModalitySupport(pool, { id: modelId, runtimeTarget: "vllm" }, "image", "input");
      expect(support.supported).toBe(true);
      expect(support.source).toBe("discovery");
    });

    it("a real (non-mock) runtime model with neither declaration nor discovery is not supported", async () => {
      const support = await resolveChatModalitySupport(pool, { id: `undeclared-${Date.now()}`, runtimeTarget: "vllm" }, "image", "input");
      expect(support.supported).toBe(false);
      expect(support.source).toBe("none");
    });

    it("a mock-runtime model (demo/governance-only fixture) is always treated as supported — no real deployment to assess", async () => {
      const support = await resolveChatModalitySupport(pool, { id: "demo-model", runtimeTarget: "mock" }, "image", "input");
      expect(support.supported).toBe(true);
      expect(support.source).toBe("mock_runtime");
    });

    it("degrades to not-supported (never throws) when no pool is available and nothing is catalog-declared", async () => {
      const support = await resolveChatModalitySupport(undefined, { id: "some-model", runtimeTarget: "vllm" }, "image", "input");
      expect(support.supported).toBe(false);
    });

    it("degrades to not-supported when no model is given at all", async () => {
      const support = await resolveChatModalitySupport(pool, undefined, "image", "input");
      expect(support.supported).toBe(false);
    });
  });
});

describe("resolveChatModalitySupport — serving runtime ceiling", () => {
  it.each([
    [{ runtimeTarget: "triton", tritonBackend: "vllm" as const }, "image", "input", true],
    [{ runtimeTarget: "triton" }, "image", "input", true],
    [{ runtimeTarget: "triton", tritonBackend: "pytorch" as const }, "image", "input", false],
    [{ runtimeTarget: "triton", tritonBackend: "pytorch_diffusion" as const }, "image", "input", false],
    [{ runtimeTarget: "triton", tritonBackend: "pytorch_diffusion" as const }, "image", "output", true],
    [{ runtimeTarget: "triton", tritonBackend: "vllm" as const }, "image", "output", false],
    [{ runtimeTarget: "vllm" }, "image", "output", false],
    [{ runtimeTarget: "vllm" }, "image", "input", true],
    [{ runtimeTarget: "external_openai" }, "image", "output", true]
  ] as const)("%o declared with %s %s -> supported=%s", async (target, modality, direction, expected) => {
    const support = await resolveChatModalitySupport(
      undefined,
      { id: "m", ...target, inputModalities: ["text", "image"], outputModalities: ["text", "image"] },
      modality,
      direction
    );
    expect(support.supported).toBe(expected);
    if (!expected) expect(support.source).toBe("runtime_unsupported");
  });
});
