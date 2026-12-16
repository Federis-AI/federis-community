import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PlatformDashboardPage } from "../src/pages/PlatformDashboardPage.js";

// The live platform dashboard: nothing is shown until the control-center API answers.

const snapshot = {
  operations: { requestsTotal: 1190, answeredTotal: 16, deniedTotal: 3, refusedTotal: 0, auditEventsTotal: 1323 },
  posture: { overallStatus: "HEALTHY", secureBootstrap: true, retrievalReady: true, auditIntegrityVerified: false },
  providers: [{ state: "CLOSED" }, { state: "HALF_OPEN" }],
  registeredProviders: [{ id: "p1", label: "vLLM Inference Engine", type: "vLLM engine", modelCount: 1, status: "CONFIGURED" }]
};
const render = (props: Partial<Parameters<typeof PlatformDashboardPage>[0]>) =>
  renderToStaticMarkup(createElement(PlatformDashboardPage, { snapshot: null, error: null, canRead: true, onOpenAssistant: () => undefined, ...props }));

describe("Platform dashboard", () => {
  it("shows the totals, the posture in words and the registered providers", () => {
    const html = render({ snapshot: snapshot as never });
    for (const text of ["1,190", "1,323", "Healthy", "Not verified", "Recovering", "vLLM Inference Engine", "Configured".toUpperCase()]) expect(html).toContain(text);
  });

  it("gives a role without control-center access the assistant, not the numbers", () => {
    const html = render({ snapshot: snapshot as never, canRead: false });
    expect(html).toContain("Your Federis workspace is ready");
    expect(html).toContain("Open AI Assistant");
    expect(html).not.toContain("1,190");
  });

  it("shows its layout while loading and an unavailable notice when the API gave nothing", () => {
    expect(render({})).toContain("Loading platform operations");
    const unavailable = render({ error: "boom" });
    expect(unavailable).toContain("Live control-plane snapshot unavailable");
  });

  it("is a page of its own, not part of App.tsx", () => {
    const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
    expect(app).not.toContain("const LivePlatformDashboard");
    expect(app).toContain("<PlatformDashboardPage");
  });
});
