import { normalizeCatalogModelId } from "@federis/contracts";
import { describe, expect, it } from "vitest";

describe("normalizeCatalogModelId", () => {
  it("turns every run of symbols into one hyphen and drops hyphens at the ends", () => {
    expect(normalizeCatalogModelId("federis-qwen3.5-4b")).toBe("federis-qwen3-5-4b");
    expect(normalizeCatalogModelId("org/Model_v1.2 (fp8)")).toBe("org-Model-v1-2-fp8");
    expect(normalizeCatalogModelId("--a..b__c--")).toBe("a-b-c");
    expect(normalizeCatalogModelId("federis-llama-3b-finance")).toBe("federis-llama-3b-finance");
  });

  it("keeps a trailing hyphen while the id is being typed", () => {
    expect(normalizeCatalogModelId("federis.", { typing: true })).toBe("federis-");
    expect(normalizeCatalogModelId(".federis", { typing: true })).toBe("federis");
  });
});
