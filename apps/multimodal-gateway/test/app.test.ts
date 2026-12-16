import { describe, expect, it, vi } from "vitest";

import { buildGateway, CAPABILITIES, loadGatewayConfig } from "../src/app.js";

const config = { tikaUrl: "http://tika.test", tikaTimeoutMs: 1_000, maxBytes: 1_000_000 };
const tikaAnswering = (status: number, text = "") =>
  vi.fn<typeof fetch>(async () => new Response(text, { status }));
const artifact = (name: string, mediaType: string, data: string | Buffer) => ({
  name,
  mediaType,
  dataBase64: Buffer.from(data).toString("base64"),
  classification: "CONFIDENTIAL"
});

describe("multimodal gateway", () => {
  it("reports only what it serves", async () => {
    const app = buildGateway(config, tikaAnswering(200) as unknown as typeof fetch);
    const response = await app.inject({ method: "GET", url: "/v1/capabilities" });
    expect(response.json()).toEqual(CAPABILITIES);
    expect(CAPABILITIES).toMatchObject({ binaryDocuments: true, voiceInput: false, voiceOutput: false, imageGeneration: false });
  });

  it("reads documents and images through the extraction service, text in-process", async () => {
    const fetcher = tikaAnswering(200, "\n\n\n\nQuarterly review\n\n\n\nNet margin 4.7 percent\n");
    const app = buildGateway(config, fetcher as unknown as typeof fetch);
    const deck = await app.inject({
      method: "POST",
      url: "/v1/artifacts/process",
      payload: artifact("deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", "PK\u0003\u0004deck")
    });
    expect(deck.statusCode).toBe(200);
    expect(deck.json()).toMatchObject({ verdict: "CLEAN", derivedText: "Quarterly review\n\nNet margin 4.7 percent" });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("http://tika.test/tika");
    expect(init?.method).toBe("PUT");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/vnd.openxmlformats-officedocument.presentationml.presentation");

    const scan = await app.inject({ method: "POST", url: "/v1/artifacts/process", payload: artifact("receipt.png", "image/png", "png-bytes") });
    expect(scan.json().summary).toContain("OCR");

    const note = await app.inject({ method: "POST", url: "/v1/artifacts/process", payload: artifact("note.md", "text/markdown", "# Codename BLUEHERON") });
    expect(note.json().derivedText).toBe("# Codename BLUEHERON");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("says why a file can't be read", async () => {
    const empty = buildGateway(config, tikaAnswering(200, "\n\n") as unknown as typeof fetch);
    const blank = await empty.inject({ method: "POST", url: "/v1/artifacts/process", payload: artifact("scan.pdf", "application/pdf", "%PDF-1.4") });
    expect(blank.statusCode).toBe(422);
    expect(blank.json().error).toContain("scan.pdf");

    const unsupported = buildGateway(config, tikaAnswering(415) as unknown as typeof fetch);
    expect((await unsupported.inject({ method: "POST", url: "/v1/artifacts/process", payload: artifact("x.bin", "application/x-thing", "abc") })).statusCode).toBe(415);

    const down = buildGateway(config, vi.fn(async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch);
    const unreachable = await down.inject({ method: "POST", url: "/v1/artifacts/process", payload: artifact("a.pdf", "application/pdf", "%PDF") });
    expect(unreachable.statusCode).toBe(502);
    expect(unreachable.json().error).toContain("unreachable");

    const voice = await down.inject({ method: "POST", url: "/v1/artifacts/process", payload: artifact("v.wav", "audio/wav", "RIFF") });
    expect(voice.statusCode).toBe(501);
    for (const url of ["/v1/audio/speech", "/v1/images/generate", "/v1/search"]) {
      expect((await down.inject({ method: "POST", url, payload: {} })).statusCode).toBe(501);
    }
  });

  it("requires the bearer token on a percent-encoded or query-string path too", async () => {
    // The router decodes the path ("/%761/capabilities" reaches "/v1/capabilities"),
    // so the token check must look at the routed path, not the raw URL.
    const app = buildGateway({ ...config, token: "a-long-gateway-token" }, tikaAnswering(200) as unknown as typeof fetch);
    for (const url of ["/%761/capabilities", "/v%31/capabilities", "/v1/%63apabilities", "/v1/capabilities?x=1"]) {
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(401);
    }
    const processed = await app.inject({
      method: "POST",
      url: "/%761/artifacts/process",
      payload: artifact("note.md", "text/markdown", "# hello")
    });
    expect(processed.statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/%761/capabilities", headers: { authorization: "Bearer a-long-gateway-token" } })).statusCode).toBe(200);
  });

  it("requires the bearer token when one is configured", async () => {
    const app = buildGateway({ ...config, token: "a-long-gateway-token" }, tikaAnswering(200) as unknown as typeof fetch);
    expect((await app.inject({ method: "GET", url: "/v1/capabilities" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/v1/capabilities", headers: { authorization: "Bearer a-long-gateway-token" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
  });

  it("is ready only when the extraction service answers", async () => {
    expect((await buildGateway(config, tikaAnswering(200, "Apache Tika 4.1.0") as unknown as typeof fetch).inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
    expect((await buildGateway(config, vi.fn(async () => { throw new Error("down"); }) as unknown as typeof fetch).inject({ method: "GET", url: "/readyz" })).statusCode).toBe(503);
  });

  it("needs the extraction service URL", () => {
    expect(() => loadGatewayConfig({})).toThrow();
    expect(loadGatewayConfig({ MULTIMODAL_GATEWAY_TIKA_URL: "http://ingestion-connectors.data-services.svc.cluster.local/" }).tikaUrl).toBe(
      "http://ingestion-connectors.data-services.svc.cluster.local"
    );
  });
});
