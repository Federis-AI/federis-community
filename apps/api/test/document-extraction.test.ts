import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { HttpChatMultimodalProvider } from "../src/infrastructure/chat-capabilities.js";
import {
  builtInDocumentTextExtractor,
  DocumentTextExtractionError,
  extractDocumentText,
  resolveDocumentMimeType,
  TikaDocumentTextExtractor,
  UnsupportedDocumentFormatError,
  useDocumentTextExtractor
} from "../src/infrastructure/document-text-extraction.js";
import { fetchFromLocalDirectory } from "../src/infrastructure/remote-source-fetchers.js";

const fixture = (ext: string) => readFileSync(new URL(`./fixtures/sample-document.${ext}`, import.meta.url));
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
// A PDF with a page and no text layer — what a scan looks like to the built-in reader.
const SCAN = Buffer.from(
  "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF",
  "ascii"
);

const tikaAnswering = (status: number, text = "") =>
  vi.fn<typeof fetch>(async () => new Response(text, { status }));
const tika = (fetcher: ReturnType<typeof vi.fn>) =>
  new TikaDocumentTextExtractor({ endpoint: "http://ingestion-connectors.test/", timeoutMs: 1_000, fetcher: fetcher as unknown as typeof fetch });

afterEach(() => useDocumentTextExtractor(builtInDocumentTextExtractor));

describe("TikaDocumentTextExtractor", () => {
  it("keeps the built-in reader for text, PDF and Word", async () => {
    const fetcher = tikaAnswering(200, "from tika");
    const extractor = tika(fetcher);
    expect((await extractor.extract("memo.pdf", fixture("pdf"))).text).toContain("XZQ-4471");
    expect((await extractor.extract("memo.docx", fixture("docx"))).text).toContain("XZQ-4471");
    expect((await extractor.extract("note.md", Buffer.from("# BLUEHERON"))).text).toBe("# BLUEHERON");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("sends other formats, and a PDF with no text layer, to the Tika server", async () => {
    const fetcher = tikaAnswering(200, "\n\n\n\nQuarterly review\n\n\n\nNet margin 4.7 percent\n");
    const extractor = tika(fetcher);
    expect(await extractor.extract("deck.pptx", Buffer.from("PK"))).toEqual({
      text: "Quarterly review\n\nNet margin 4.7 percent",
      mimeType: PPTX
    });
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("http://ingestion-connectors.test/tika");
    expect(init?.method).toBe("PUT");
    expect(new Headers(init?.headers).get("content-type")).toBe(PPTX);

    expect((await extractor.extract("scan.pdf", SCAN)).text).toContain("Quarterly review");
    expect(new Headers(fetcher.mock.calls[1]![1]?.headers).get("content-type")).toBe("application/pdf");
  });

  it("knows the extra formats by extension and declared type", () => {
    const extractor = tika(tikaAnswering(200));
    expect(extractor.resolveMimeType("sheet.xlsx", undefined)).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(extractor.resolveMimeType("receipt.jpg", undefined)).toBe("image/jpeg");
    expect(extractor.resolveMimeType("upload", "application/rtf")).toBe("application/rtf");
    expect(extractor.resolveMimeType("archive.zip", undefined)).toBeUndefined();
    expect(builtInDocumentTextExtractor.resolveMimeType("deck.pptx", undefined)).toBeUndefined();
  });

  it("reports an unreadable format, a failure and an unreachable service as upload errors", async () => {
    await expect(tika(tikaAnswering(415)).extract("deck.pptx", Buffer.from("PK"))).rejects.toBeInstanceOf(UnsupportedDocumentFormatError);
    await expect(tika(tikaAnswering(422)).extract("deck.pptx", Buffer.from("PK"))).rejects.toBeInstanceOf(DocumentTextExtractionError);
    const down = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(tika(down).extract("deck.pptx", Buffer.from("PK"))).rejects.toThrow(/unreachable/u);
    await expect(tika(tikaAnswering(200)).extract("archive.zip", Buffer.from("PK"))).rejects.toBeInstanceOf(UnsupportedDocumentFormatError);
  });

  it("is what every upload path uses once selected", async () => {
    expect(resolveDocumentMimeType("deck.pptx", undefined)).toBeUndefined();
    useDocumentTextExtractor(tika(tikaAnswering(200, "Slide text")));
    expect(resolveDocumentMimeType("deck.pptx", undefined)).toBe(PPTX);
    expect((await extractDocumentText("deck.pptx", Buffer.from("PK"))).text).toBe("Slide text");

    const dir = mkdtempSync(join(tmpdir(), "extraction-"));
    try {
      writeFileSync(join(dir, "deck.pptx"), "PK");
      writeFileSync(join(dir, "skip.zip"), "PK");
      const fetched = await fetchFromLocalDirectory(dir, [dir]);
      expect(fetched.parts).toEqual([{ fileName: "deck.pptx", text: "Slide text" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("HttpChatMultimodalProvider capabilities", () => {
  const provider = (fetcher: ReturnType<typeof vi.fn>) =>
    new HttpChatMultimodalProvider({ endpoint: "http://multimodal-gateway.test", timeoutMs: 1_000, fetcher: fetcher as unknown as typeof fetch });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const served = { binaryDocuments: true, imageAnalysis: true, voiceInput: false, voiceOutput: false, publicWebSearch: false, imageGeneration: false };

  it("offers what the gateway reports it serves", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json(served));
    const gateway = provider(fetcher);
    await gateway.refreshCapabilities();
    expect(fetcher.mock.calls[0]![0]).toBe("http://multimodal-gateway.test/v1/capabilities");
    expect(gateway.capabilities).toEqual(served);
  });

  it("keeps the full contract for a gateway without /v1/capabilities, and the last known when unreachable", async () => {
    const legacy = provider(vi.fn(async () => json({ error: "not found" }, 404)));
    await legacy.refreshCapabilities();
    expect(legacy.capabilities.voiceInput).toBe(true);

    const fetcher = vi.fn<typeof fetch>(async () => json(served));
    const gateway = provider(fetcher);
    await gateway.refreshCapabilities();
    fetcher.mockImplementation(async () => {
      throw new Error("ECONNREFUSED");
    });
    await gateway.refreshCapabilities();
    expect(gateway.capabilities).toEqual(served);
  });

  it("passes on the gateway's reason when it can't read a file", async () => {
    const gateway = provider(vi.fn(async () => json({ error: "No text could be read from scan.pdf — it may be an empty or unreadable scan." }, 422)));
    await expect(
      gateway.processArtifact({ name: "scan.pdf", mediaType: "application/pdf", bytes: SCAN, classification: "CONFIDENTIAL" })
    ).rejects.toThrow(/No text could be read from scan\.pdf/u);
  });
});
