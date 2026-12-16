import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { LlmProvidersPanel } from "../src/components/llm-providers/LlmProvidersPanel.js";
import { engineHealth, LICENSE_POLICY_LABEL } from "../src/lib/llm-provider-labels.js";

// The Inference Providers page. BDD: bdd-specs/inference-providers.feature.

describe("Model health on a runtime engine", () => {
  it("names each measured state and gives it a tone", () => {
    expect(engineHealth("READY")).toEqual({ label: "Ready", tone: "success" });
    expect(engineHealth("STARTING").tone).toBe("warning");
    expect(engineHealth("SCALED_DOWN").label).toBe("Scaled down");
    expect(engineHealth("DOWN").tone).toBe("danger");
    expect(engineHealth(undefined).label).toBe("Not checked");
  });

  it("labels the licence policies", () => {
    expect(LICENSE_POLICY_LABEL.EXTERNAL_ONLY).toBe("External only");
  });
});

describe("Providers panel", () => {
  it("offers to register an engine and says it is loading before the list arrives", () => {
    const html = renderToStaticMarkup(createElement(LlmProvidersPanel, { currentActorId: "admin", showToast: () => undefined, setError: () => undefined }));
    expect(html).toContain("Register inference engine");
    expect(html).toContain("Refresh");
    expect(html).toContain("Loading providers");
  });
});

describe("Nothing of the page is left in the old screen", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const configPages = read("../src/components/ConfigPages.tsx");
  const app = read("../src/App.tsx");

  it("no longer renders or loads the inference providers", () => {
    expect(configPages).not.toContain('view === "llm-providers"');
    expect(configPages).not.toContain("fetchLlmProviders");
    expect(configPages).not.toContain("createLlmProviderProfile");
    expect(configPages).not.toContain("GpuSchedulingPanel");
  });

  it("is routed to its own page", () => {
    expect(app).toContain('activeTab === "llm-providers" && (');
    expect(app).toContain("<LlmProvidersPage");
    const configPagesList = app.slice(app.indexOf("<ConfigPages") - 700, app.indexOf("<ConfigPages"));
    expect(configPagesList).not.toContain('"llm-providers"');
  });
});
