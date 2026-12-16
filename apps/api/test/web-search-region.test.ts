import { describe, expect, it, vi } from "vitest";

import { gatherPublicWebEvidence, webSearchRegionFor } from "../src/application/public-web-evidence.js";
import { NativePublicWebSearchProvider, SearXngPublicWebSearchProvider } from "../src/infrastructure/chat-capabilities.js";

// Web search favours the tenant's data-residency country (Federis Bank: IN).
const recorder = (body: unknown) => {
  const urls: URL[] = [];
  const fetcher = vi.fn(async (url: URL | string) => {
    urls.push(new URL(String(url)));
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { urls, fetcher };
};

describe("web search region", () => {
  it("asks SearXNG for the tenant's country (en-IN), and keeps plain en without one", async () => {
    const { urls, fetcher } = recorder({ results: [{ title: "RBI", url: "https://rbi.org.in", content: "Reserve Bank of India" }] });
    const searx = new SearXngPublicWebSearchProvider("http://searxng.search.svc.cluster.local:8080", fetcher);
    await searx.searchPublicWeb({ query: "repo rate", limit: 5, region: "IN" });
    await searx.searchPublicWeb({ query: "repo rate", limit: 5 });
    expect(urls.map((url) => url.searchParams.get("language"))).toEqual(["en-IN", "en"]);
  });

  it("sends Brave the country and DuckDuckGo its region code", async () => {
    const brave = recorder({ web: { results: [{ title: "RBI", url: "https://rbi.org.in", description: "x" }] } });
    await new NativePublicWebSearchProvider(brave.fetcher, "key").searchPublicWeb({ query: "repo rate", limit: 5, region: "IN" });
    expect(brave.urls[0]!.searchParams.get("country")).toBe("IN");

    const ddg = recorder({ AbstractText: "Reserve Bank of India", AbstractURL: "https://rbi.org.in", Heading: "RBI", RelatedTopics: [] });
    await new NativePublicWebSearchProvider(ddg.fetcher).searchPublicWeb({ query: "repo rate", limit: 5, region: "IN" });
    expect(ddg.urls[0]!.searchParams.get("kl")).toBe("in-en");
  });

  it("takes the region from the tenant's data residency; GLOBAL or unknown means none", async () => {
    const registry = { getTenant: async (id: string) => ({ "federis-bank": { dataResidency: "IN" }, global: { dataResidency: "GLOBAL" } })[id] ?? null };
    expect(await webSearchRegionFor(registry, "federis-bank")).toBe("IN");
    expect(await webSearchRegionFor(registry, "global")).toBeUndefined();
    expect(await webSearchRegionFor(registry, "missing")).toBeUndefined();
    expect(await webSearchRegionFor({}, "federis-bank")).toBeUndefined();
    expect(await webSearchRegionFor(registry, undefined)).toBeUndefined();
  });

  it("passes the region through the governed evidence step", async () => {
    const searchPublicWeb = vi.fn(async () => ({ results: [] }));
    await gatherPublicWebEvidence({
      provider: { id: "p", enabled: true, searchPublicWeb },
      region: "IN",
      intent: undefined,
      explicitlyRequested: true,
      classification: "PUBLIC",
      currentTurn: "current repo rate",
      hasPriorConversation: false
    });
    expect(searchPublicWeb).toHaveBeenCalledWith({ query: "current repo rate", limit: 5, region: "IN" });
  });
});
