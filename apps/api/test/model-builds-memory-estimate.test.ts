import { describe, expect, it } from "vitest";

import { estimateMemoryGiBFromModelId } from "../src/routes/model-builds.js";

describe("estimateMemoryGiBFromModelId", () => {
  it("estimates from a parsed parameter count for a named chat model", () => {
    expect(estimateMemoryGiBFromModelId("meta-llama/Meta-Llama-3-8B-Instruct", 2, undefined)).toBe(12);
  });

  it("falls back to a flat 16Gi floor for an unparseable chat model id (task omitted/generate)", () => {
    expect(estimateMemoryGiBFromModelId("BAAI/bge-m3", 1, undefined)).toBe(16);
    expect(estimateMemoryGiBFromModelId("BAAI/bge-m3", 1, undefined, "generate")).toBe(16);
  });

  // Confirmed live: this cluster's only GPU node has ~15.4Gi allocatable
  // memory — the flat 16Gi chat-model fallback exceeds that, so every
  // unparseable-size embedding deploy (e.g. BAAI/bge-m3, which has no
  // parameter count in its repo id) permanently stuck in Pending with
  // "Insufficient memory" until this task-aware fallback was added.
  it("falls back to a much smaller default for an unparseable embedding model id", () => {
    expect(estimateMemoryGiBFromModelId("BAAI/bge-m3", 1, undefined, "embed")).toBe(6);
  });
});
