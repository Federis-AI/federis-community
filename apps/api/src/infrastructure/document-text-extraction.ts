import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";

/**
 * Server-side text extraction for uploaded document sources. This is the
 * real implementation behind the ingestion UI's file-upload wizard, which
 * previously accepted .pdf/.docx/.txt/.json/.csv but silently discarded
 * whatever was selected (see admin console's "direct_upload" flow) — nothing
 * in the codebase ever parsed those bytes into indexable text before this.
 */

export const SUPPORTED_DOCUMENT_MIME_TYPES = [
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
] as const;

export type SupportedDocumentMimeType =
  (typeof SUPPORTED_DOCUMENT_MIME_TYPES)[number];

const extensionMimeFallback: Record<string, SupportedDocumentMimeType> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
};

/**
 * Formats the external extraction service (ingestion-connectors: Apache
 * Tika server, run as its own service) adds
 * when FEDERIS_DOCUMENT_EXTRACTION_MODE=tika. Images are read by OCR.
 */
const EXTERNAL_EXTENSION_MIME: Record<string, string> = {
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
  ".rtf": "application/rtf",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".html": "text/html",
  ".htm": "text/html",
  ".eml": "message/rfc822",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".tif": "image/tiff",
  ".tiff": "image/tiff"
};

const extensionOf = (fileName: string): string =>
  fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".")).toLowerCase() : "";

/**
 * Where document text comes from. The built-in extractor reads text, PDF
 * and Word in-process; the Tika extractor sends every other format, and
 * PDFs with no text layer (scans), to the ingestion-connectors service.
 * Config-selected once at startup (useDocumentTextExtractor in app.ts);
 * every upload path — Knowledge Base upload, remote S3/SFTP/directory
 * fetch, chat attachments, /v1/files — goes through the active one.
 */
export interface DocumentTextExtractor {
  readonly id: string;
  /** File extensions (".pdf") this extractor reads. */
  readonly extensions: ReadonlySet<string>;
  resolveMimeType(fileName: string, declaredMimeType: string | undefined): string | undefined;
  extract(fileName: string, bytes: Buffer, declaredMimeType?: string): Promise<{ text: string; mimeType: string }>;
}

/** Best-effort resolution of a usable mime type from either the declared
 * content type or the file's extension — browsers are inconsistent about
 * what they report for .md/.csv, so the extension is a necessary fallback. */
const resolveBuiltInMimeType = (
  fileName: string,
  declaredMimeType: string | undefined
): SupportedDocumentMimeType | undefined => {
  const normalized = declaredMimeType?.toLowerCase().split(";")[0]!.trim();
  if (
    normalized &&
    (SUPPORTED_DOCUMENT_MIME_TYPES as readonly string[]).includes(normalized)
  ) {
    return normalized as SupportedDocumentMimeType;
  }
  return extensionMimeFallback[extensionOf(fileName)];
};

export class UnsupportedDocumentFormatError extends Error {
  constructor(fileName: string, mimeType: string | undefined) {
    super(
      `Unsupported document format for "${fileName}" (${mimeType ?? "unknown mime type"}). ` +
        `Supported formats: ${[...activeExtractor.extensions].join(", ")}.`
    );
    this.name = "UnsupportedDocumentFormatError";
  }
}

export class DocumentTextExtractionError extends Error {
  constructor(fileName: string, cause: unknown) {
    super(
      `Failed to extract text from "${fileName}": ${cause instanceof Error ? cause.message : String(cause)}`
    );
    this.name = "DocumentTextExtractionError";
  }
}

// pdf-parse inserts a "-- N of M --" page-boundary marker between pages,
// which is presentation formatting, not document content — stripping it
// keeps the indexed text free of noise that would otherwise pollute
// keyword/embedding matches.
const stripPageSeparators = (text: string): string =>
  text.replace(/\n*--\s*\d+\s+of\s+\d+\s*--\n*/g, "\n\n").trim();

// getText() emits text items in content-stream order with no table/column
// awareness — a multi-column table (e.g. a two-column acronym/glossary
// table) can come out with every left-column cell run together followed by
// every right-column cell, severing the term<->definition adjacency a
// row actually has on the page (observed: an "OECD | Organisation for
// Economic Co-operation and Development" row became unrecoverable this
// way, so a "what is the full form of OECD?" query had no usable evidence
// even though the PDF plainly contains the answer). getTable() detects
// vector-drawn table grids and returns proper row/cell arrays instead, so
// appending its output preserves that adjacency for retrieval/chunking —
// best-effort: it only finds tables with drawn grid lines, and returns no
// tables (not an error) for anything else, so this never makes a PDF worse.
const extractPdfTables = async (parser: PDFParse): Promise<string> => {
  try {
    const result = await parser.getTable();
    const rows: string[] = [];
    for (const page of result.pages) {
      for (const table of page.tables) {
        for (const row of table) {
          const cells = row.map((cell) => cell.trim()).filter(Boolean);
          if (cells.length >= 2) rows.push(cells.join(" | "));
        }
      }
    }
    return rows.join("\n");
  } catch {
    // Table-grid detection is best-effort — a PDF with no drawn table
    // lines, or one getTable() otherwise can't parse, just yields no extra
    // rows; the plain-text extraction above is unaffected either way.
    return "";
  }
};

const extractPdfText = async (bytes: Buffer): Promise<string> => {
  const parser = new PDFParse({ data: bytes });
  try {
    const result = await parser.getText();
    const text = stripPageSeparators(result.text);
    const tables = await extractPdfTables(parser);
    return tables ? `${text}\n\n[Extracted tables]\n${tables}` : text;
  } finally {
    await parser.destroy();
  }
};

const extractDocxText = async (bytes: Buffer): Promise<string> => {
  const result = await mammoth.extractRawText({ buffer: bytes });
  return result.value.trim();
};

const extractBuiltIn = async (
  fileName: string,
  bytes: Buffer,
  mimeType: SupportedDocumentMimeType
): Promise<string> => {
  try {
    switch (mimeType) {
      case "text/plain":
      case "text/markdown":
      case "text/csv":
      case "application/json":
        return bytes.toString("utf-8");
      case "application/pdf":
        return await extractPdfText(bytes);
      case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        return await extractDocxText(bytes);
    }
  } catch (error) {
    throw new DocumentTextExtractionError(fileName, error);
  }
};

export const builtInDocumentTextExtractor: DocumentTextExtractor = {
  id: "built-in",
  extensions: new Set(Object.keys(extensionMimeFallback)),
  resolveMimeType: resolveBuiltInMimeType,
  async extract(fileName, bytes, declaredMimeType) {
    const mimeType = resolveBuiltInMimeType(fileName, declaredMimeType);
    if (!mimeType) throw new UnsupportedDocumentFormatError(fileName, declaredMimeType);
    return { text: await extractBuiltIn(fileName, bytes, mimeType), mimeType };
  }
};

/**
 * Built-in first — its PDF table handling (extractPdfTables) and Word
 * reading stay exactly as they are — then the Tika server for every other
 * format and for a PDF the built-in reader finds no text in (a scan, read
 * by Tika's OCR).
 */
export class TikaDocumentTextExtractor implements DocumentTextExtractor {
  readonly id = "tika";
  readonly extensions: ReadonlySet<string>;

  constructor(
    private readonly options: { endpoint: string; timeoutMs: number; fetcher: typeof fetch }
  ) {
    this.extensions = new Set([...builtInDocumentTextExtractor.extensions, ...Object.keys(EXTERNAL_EXTENSION_MIME)]);
  }

  resolveMimeType(fileName: string, declaredMimeType: string | undefined): string | undefined {
    const builtIn = resolveBuiltInMimeType(fileName, declaredMimeType);
    if (builtIn) return builtIn;
    const normalized = declaredMimeType?.toLowerCase().split(";")[0]!.trim();
    if (normalized && Object.values(EXTERNAL_EXTENSION_MIME).includes(normalized)) return normalized;
    return EXTERNAL_EXTENSION_MIME[extensionOf(fileName)];
  }

  async extract(fileName: string, bytes: Buffer, declaredMimeType?: string): Promise<{ text: string; mimeType: string }> {
    const mimeType = this.resolveMimeType(fileName, declaredMimeType);
    if (!mimeType) throw new UnsupportedDocumentFormatError(fileName, declaredMimeType);
    const builtIn = resolveBuiltInMimeType(fileName, mimeType);
    if (builtIn) {
      const text = await extractBuiltIn(fileName, bytes, builtIn);
      if (builtIn !== "application/pdf" || text.trim()) return { text, mimeType };
    }
    return { text: await this.tika(fileName, bytes, mimeType), mimeType };
  }

  private async tika(fileName: string, bytes: Buffer, mimeType: string): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
    let response: Response;
    try {
      response = await this.options.fetcher(`${this.options.endpoint.replace(/\/+$/u, "")}/tika`, {
        method: "PUT",
        headers: { accept: "text/plain; charset=utf-8", "content-type": mimeType },
        body: new Uint8Array(bytes),
        signal: controller.signal
      });
    } catch (error) {
      throw new DocumentTextExtractionError(fileName, new Error(`the document extraction service is unreachable (${errorText(error)})`));
    } finally {
      clearTimeout(timeout);
    }
    if (response.status === 415) throw new UnsupportedDocumentFormatError(fileName, mimeType);
    if (!response.ok) {
      throw new DocumentTextExtractionError(fileName, new Error(`the document extraction service answered HTTP ${response.status}`));
    }
    return (await response.text()).replace(/\n{3,}/gu, "\n\n").trim();
  }
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

let activeExtractor: DocumentTextExtractor = builtInDocumentTextExtractor;

/** Selects the extractor every upload path uses (app.ts, from config). */
export const useDocumentTextExtractor = (extractor: DocumentTextExtractor): void => {
  activeExtractor = extractor;
};

export const documentTextExtractor = (): DocumentTextExtractor => activeExtractor;

/** A usable mime type for the file under the active extractor, else undefined. */
export const resolveDocumentMimeType = (
  fileName: string,
  declaredMimeType: string | undefined
): string | undefined => activeExtractor.resolveMimeType(fileName, declaredMimeType);

/**
 * Extracts plain, indexable text from raw uploaded document bytes with the
 * active extractor. Throws `UnsupportedDocumentFormatError` for formats it
 * doesn't read, and `DocumentTextExtractionError` if a supported format
 * fails to parse (corrupt file, password-protected PDF, extraction service
 * down, etc.) — both are safe to surface directly to the caller as 4xx errors.
 */
export const extractDocumentText = (
  fileName: string,
  bytes: Buffer,
  declaredMimeType?: string
): Promise<{ text: string; mimeType: string }> => activeExtractor.extract(fileName, bytes, declaredMimeType);
