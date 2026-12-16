// The document types the institution evidence register accepts (RBI MRMF
// requirement matrix, "bank evidence"). A deployment chooses which of the
// supported types it allows (FEDERIS_MRMF_INSTITUTION_EVIDENCE_CONTENT_TYPES);
// the server enforces the choice on the declared type and on the bytes
// themselves, so a renamed file of another kind is refused. A type with no
// byte check here cannot be allowed: the configuration is refused at startup.

type EvidenceDocumentType = {
  label: string;
  extensions: readonly string[];
  /** True when the bytes are of this type. */
  matches: (bytes: Buffer) => boolean;
};

const startsWith = (bytes: Buffer, signature: readonly number[]): boolean =>
  bytes.length >= signature.length && signature.every((byte, index) => bytes[index] === byte);

const isUtf8Text = (bytes: Buffer): boolean => {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
};

// OOXML documents are ZIP containers.
const isZip = (bytes: Buffer): boolean => startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]);

const SUPPORTED: Readonly<Record<string, EvidenceDocumentType>> = {
  "application/pdf": { label: "PDF", extensions: [".pdf"], matches: (bytes) => startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]) },
  "image/png": { label: "PNG image", extensions: [".png"], matches: (bytes) => startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  "image/jpeg": { label: "JPEG image", extensions: [".jpg", ".jpeg"], matches: (bytes) => startsWith(bytes, [0xff, 0xd8, 0xff]) },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": { label: "Word document", extensions: [".docx"], matches: isZip },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { label: "Excel workbook", extensions: [".xlsx"], matches: isZip },
  "text/csv": { label: "CSV file", extensions: [".csv"], matches: isUtf8Text },
  "text/plain": { label: "Text file", extensions: [".txt"], matches: isUtf8Text }
};

export const SUPPORTED_EVIDENCE_CONTENT_TYPES: readonly string[] = Object.keys(SUPPORTED);

/** The media type without parameters, lower-cased: "Application/PDF; charset=x" is "application/pdf". */
export const normalizeContentType = (value: string): string => value.split(";")[0]!.trim().toLowerCase();

/** Parses a comma-separated allow-list; throws naming every type that is not supported. */
export const parseAllowedEvidenceContentTypes = (value: string): string[] => {
  const types = [...new Set(value.split(",").map(normalizeContentType).filter((type) => type.length > 0))];
  if (types.length === 0) throw new Error("at least one document type must be allowed");
  const unsupported = types.filter((type) => !(type in SUPPORTED));
  if (unsupported.length > 0) {
    throw new Error(`not supported: ${unsupported.join(", ")} (supported: ${SUPPORTED_EVIDENCE_CONTENT_TYPES.join(", ")})`);
  }
  return types;
};

export type EvidenceContentTypeOption = { contentType: string; label: string; extensions: readonly string[] };

export const describeEvidenceContentTypes = (allowed: readonly string[]): EvidenceContentTypeOption[] =>
  allowed.map((contentType) => ({ contentType, label: SUPPORTED[contentType]!.label, extensions: SUPPORTED[contentType]!.extensions }));

/** Why a document is refused, or null when its declared type is allowed and its bytes are of that type. */
export const evidenceContentRefusal = (declaredType: string, bytes: Buffer, allowed: readonly string[]): string | null => {
  const type = normalizeContentType(declaredType);
  if (!allowed.includes(type)) return `Documents of type ${type} are not accepted. Allowed: ${allowed.join(", ")}`;
  if (!SUPPORTED[type]!.matches(bytes)) return `The document is not a valid ${SUPPORTED[type]!.label}`;
  return null;
};
