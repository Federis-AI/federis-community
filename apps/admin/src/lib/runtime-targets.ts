import type { RegisteredModel } from "@federis/contracts";

// Mirrors the "Runtime Engine Target" select used for the governed model
// catalog — same value/label pairs, so a model's
// deployment target reads the same way in both places. Used by the Model
// Registry's "Deployed On" field (register form + table column).
export const RUNTIME_TARGET_OPTIONS: Array<[NonNullable<RegisteredModel["runtimeTarget"]>, string]> = [
  ["vllm", "vLLM Inference Engine Runner"],
  ["ollama", "Ollama"],
  ["triton", "Triton Inference Server"],
  ["ray_serve", "Ray Serve Runtime"],
  ["mock", "Controlled Validation Engine"],
  ["external_openai", "External API Wrapper (GPT / OpenAI-compatible)"],
  ["external_anthropic", "External API Wrapper (Claude — Anthropic Messages API)"],
  ["nvidia_nim", "NVIDIA NIM"],
  ["bedrock", "AWS Bedrock"]
];
export const RUNTIME_TARGET_LABELS: Record<string, string> = Object.fromEntries(RUNTIME_TARGET_OPTIONS);
