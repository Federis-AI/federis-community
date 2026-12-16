/**
 * Applies a real, PDF-viewer-verifiable DocMDP Level 1 (NO_CHANGES) Certification
 * Signature to an already-rendered PDF — the actual cryptographic signature over
 * the final PDF bytes that enforces a complete document lock in Adobe Acrobat
 * and standard PDF viewers, as opposed to lifecycle-proof-signing.ts's HMAC
 * (which only a call back to this server's own /verify endpoint can check).
 *
 * Mechanism: PAdES-style detached PKCS#7/CMS (adbe.pkcs7.detached) with DocMDP
 * Certification transform parameters:
 *   1. Signature Dictionary (/Type /Sig) includes a /Reference array configuring
 *      the /DocMDP transform method with P=1 (/TransformParams << /Type /TransformParams /P 1 /V /1.2 >>).
 *   2. Document Catalog (/Root) includes a /Perms dictionary mapping /DocMDP
 *      directly to the indirect object reference of the signature dictionary.
 *   3. Signature placeholder allocation, /ByteRange offset calculation, and
 *      @signpdf/signer-p12 PKCS#7 signing over the complete byte stream.
 *
 * The signature computed by @signpdf/signer-p12 covers the PDF bytes
 * outside the /Contents placeholder — i.e. the complete final rendered
 * PDF content (every visible page, including the printed HMAC/appendix
 * block from lifecycle-proof-pdf.ts and the new /Perms and /Reference structures).
 *
 * In standard PDF readers like Adobe Acrobat, this triggers the certification banner:
 * "Certified by [Issuer]. This document is locked and cannot be edited or modified."
 * Any modification (including adding annotations, form fields, or extra pages)
 * invalidates the signature.
 *
 * Everything here operates on in-memory Buffers only — no temp files are
 * created, so there is nothing to clean up afterward.
 */
import { P12Signer } from "@signpdf/signer-p12";
import { SignPdf } from "@signpdf/signpdf";
import {
  DEFAULT_BYTE_RANGE_PLACEHOLDER,
  DEFAULT_SIGNATURE_LENGTH,
  PDFKitReferenceMock,
  PDFObject,
  removeTrailingNewLine,
  SUBFILTER_ADOBE_PKCS7_DETACHED,
  SIG_FLAGS,
  ANNOTATION_FLAGS
} from "@signpdf/utils";
import readPdfImport from "@signpdf/placeholder-plain/dist/readPdf.js";
import getPageRefImport from "@signpdf/placeholder-plain/dist/getPageRef.js";
import getIndexFromRefImport from "@signpdf/placeholder-plain/dist/getIndexFromRef.js";
import createBufferPageWithAnnotationImport from "@signpdf/placeholder-plain/dist/createBufferPageWithAnnotation.js";
import createBufferTrailerImport from "@signpdf/placeholder-plain/dist/createBufferTrailer.js";

import type { PdfSigningIdentity } from "./pdf-signing-identity.js";

// These are all Babel-CJS-transpiled modules (`exports.default = fn`,
// `exports.__esModule = true`) reached via deep subpath imports rather
// than the package's declared "main" entry — the same class of CJS/ESM
// interop gap already worked around for @signpdf/signpdf's SignPdf above.
// Real Node ESM resolution (dev/test) correctly unwraps `.default`, but
// this project's production esbuild bundle does not apply that
// unwrapping for these specific deep-path imports, binding the whole
// `module.exports` object instead — which then fails with e.g. "readPdf
// is not a function" the moment it's called. Unwrapping explicitly here
// makes this correct in both environments regardless of bundler interop
// behavior.
const unwrapDefault = <T>(mod: T | { default: T }): T =>
  typeof mod === "function" ? (mod as T) : (mod as { default: T }).default;

const readPdf = unwrapDefault(readPdfImport);
const getPageRef = unwrapDefault(getPageRefImport);
const getIndexFromRef = unwrapDefault(getIndexFromRefImport);
const createBufferPageWithAnnotation = unwrapDefault(createBufferPageWithAnnotationImport);
const createBufferTrailer = unwrapDefault(createBufferTrailerImport);

export class PdfSigningFailedError extends Error {}

// Named-export class instead of @signpdf/signpdf's default-exported
// singleton — the default export doesn't survive this project's
// CJS/ESM interop cleanly (resolves to the module namespace object
// rather than the instance), so this constructs it directly instead.
const signPdf = new SignPdf();

/** What the visible signature box shows: a text line per entry, drawn inside `rect` ([x1, y1, x2, y2], PDF points, first page). */
export type SignatureAppearance = {
  rect: [number, number, number, number];
  lines: Array<{ text: string; bold?: boolean; size: number }>;
};

// Standard Helvetica needs no embedded font; text is limited to Latin-1.
const pdfText = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?").replace(/([\\()])/g, "\\$1");

const appearanceStream = ({ rect, lines }: SignatureAppearance): { dict: Record<string, unknown>; content: string } => {
  const width = rect[2] - rect[0];
  const height = rect[3] - rect[1];
  const ops = [
    "q 0.957 0.976 0.965 rg 0 0 " + width + " " + height + " re f Q",
    "q 0.05 0.47 0.28 rg 0 0 5 " + height + " re f Q",
    "q 0.05 0.47 0.28 RG 0.8 w 0.4 0.4 " + (width - 0.8) + " " + (height - 0.8) + " re S Q"
  ];
  let top = height - 10;
  for (const line of lines) {
    top -= line.size;
    ops.push(`BT /${line.bold ? "F2" : "F1"} ${line.size} Tf 0.11 0.12 0.15 rg 16 ${top.toFixed(2)} Td (${pdfText(line.text)}) Tj ET`);
    top -= 5;
  }
  return {
    dict: {
      Type: "XObject",
      Subtype: "Form",
      BBox: [0, 0, width, height],
      Resources: {
        Font: {
          F1: { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica", Encoding: "WinAnsiEncoding" },
          F2: { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica-Bold", Encoding: "WinAnsiEncoding" }
        }
      }
    },
    content: ops.join("\n")
  };
};

export interface DocMdpPlaceholderOptions {
  pdfBuffer: Buffer;
  reason: string;
  contactInfo: string;
  name: string;
  location: string;
  signingTime?: Date;
  signatureLength?: number;
  subFilter?: string;
  appName?: string;
  docMdpP?: 1 | 2 | 3;
  appearance?: SignatureAppearance;
}

/**
 * Injects a DocMDP Certification Signature placeholder (Level 1 / NO_CHANGES)
 * into a PDF buffer.
 *
 * Contrasting with basic approval signatures, DocMDP requires:
 * 1. A /Reference array in the /Type /Sig dictionary declaring /TransformMethod /DocMDP
 *    with /TransformParams << /Type /TransformParams /P 1 /V /1.2 >>.
 * 2. A /Perms dictionary entry in the Document Catalog (/Root) pointing /DocMDP
 *    directly to the Signature dictionary's indirect object reference.
 */
export const addDocMdpPlaceholder = ({
  pdfBuffer,
  reason,
  contactInfo,
  name,
  location,
  signingTime = undefined,
  signatureLength = DEFAULT_SIGNATURE_LENGTH,
  subFilter = SUBFILTER_ADOBE_PKCS7_DETACHED,
  appName = "Federis AI Governance Control Plane",
  docMdpP = 1,
  appearance = undefined
}: DocMdpPlaceholderOptions): Buffer => {
  let pdf = removeTrailingNewLine(pdfBuffer);
  const info = readPdf(pdf);
  const pageRef = getPageRef(pdf, info);
  const pageIndex = getIndexFromRef(info.xref, pageRef);
  const rootIndex = getIndexFromRef(info.xref, info.rootRef);
  const addedReferences = new Map<number, number>();

  const ref = (input: unknown, knownIndex?: number): PDFKitReferenceMock => {
    info.xref.maxIndex += 1;
    const index = knownIndex != null ? knownIndex : info.xref.maxIndex;
    addedReferences.set(index, pdf.length + 1);
    pdf = Buffer.concat([
      pdf,
      Buffer.from("\n"),
      Buffer.from(`${index} 0 obj\n`),
      Buffer.from(PDFObject.convert(input)),
      Buffer.from("\nendobj\n")
    ]);
    return new PDFKitReferenceMock(index);
  };

  // 1. Signature dictionary with DocMDP Reference array and TransformParams (P=1)
  const sigRefMock = ref({
    Type: "Sig",
    Filter: "Adobe.PPKLite",
    SubFilter: subFilter,
    ByteRange: [0, DEFAULT_BYTE_RANGE_PLACEHOLDER, DEFAULT_BYTE_RANGE_PLACEHOLDER, DEFAULT_BYTE_RANGE_PLACEHOLDER],
    Contents: Buffer.from(String.fromCharCode(0).repeat(signatureLength)),
    Reason: new String(reason),
    M: signingTime ?? new Date(),
    ContactInfo: new String(contactInfo),
    Name: new String(name),
    Location: new String(location),
    Prop_Build: {
      Filter: { Name: "Adobe.PPKLite" },
      App: { Name: new String(appName) }
    },
    Reference: [
      {
        Type: "SigRef",
        TransformMethod: "DocMDP",
        TransformParams: {
          Type: "TransformParams",
          P: docMdpP,
          V: "1.2"
        },
        Data: new PDFKitReferenceMock(rootIndex)
      }
    ]
  });

  // 2. Signature annotation widget — visible when an appearance is given
  // (a form XObject drawn inside Rect), a zero-area invisible field otherwise.
  let appearanceRef: PDFKitReferenceMock | undefined;
  if (appearance) {
    const { dict, content } = appearanceStream(appearance);
    info.xref.maxIndex += 1;
    const index = info.xref.maxIndex;
    const body = Buffer.from(content, "latin1");
    addedReferences.set(index, pdf.length + 1);
    pdf = Buffer.concat([
      pdf,
      Buffer.from("\n"),
      Buffer.from(`${index} 0 obj\n`),
      Buffer.from(PDFObject.convert({ ...dict, Length: body.length })),
      Buffer.from("\nstream\n"),
      body,
      Buffer.from("\nendstream\nendobj\n")
    ]);
    appearanceRef = new PDFKitReferenceMock(index);
  }
  const widget = ref({
    Type: "Annot",
    Subtype: "Widget",
    FT: "Sig",
    Rect: appearance ? appearance.rect : [0, 0, 0, 0],
    ...(appearanceRef ? { AP: { N: appearanceRef } } : {}),
    V: sigRefMock,
    T: new String("Signature1"),
    F: ANNOTATION_FLAGS.PRINT,
    P: new PDFKitReferenceMock(pageIndex)
  });

  // 3. AcroForm dictionary referencing the signature widget
  const form = ref({
    Type: "AcroForm",
    SigFlags: SIG_FLAGS.SIGNATURES_EXIST | SIG_FLAGS.APPEND_ONLY,
    Fields: [widget]
  });

  // 4. Update Document Catalog (/Root) with /AcroForm and /Perms << /DocMDP <sigRef> >>
  addedReferences.set(rootIndex, pdf.length + 1);
  const cleanRoot = info.root
    .toString("latin1")
    .replace(/\/Perms\s*<<[\s\S]*?>>/g, "")
    .replace(/\/AcroForm\s+\d+\s+\d+\s+R/g, "")
    .trim();
  const rootBuffer = Buffer.concat([
    Buffer.from(`${rootIndex} 0 obj\n`),
    Buffer.from("<<\n"),
    Buffer.from(`${cleanRoot}\n`),
    Buffer.from(`/AcroForm ${form}\n`),
    Buffer.from(`/Perms << /DocMDP ${sigRefMock} >>`),
    Buffer.from("\n>>\nendobj\n")
  ]);
  pdf = Buffer.concat([pdf, Buffer.from("\n"), rootBuffer]);

  // 5. Update Page with signature annotation widget
  addedReferences.set(pageIndex, pdf.length + 1);
  pdf = Buffer.concat([pdf, Buffer.from("\n"), createBufferPageWithAnnotation(pdf, info, pageRef, widget)]);

  // 6. Create incremental trailer and cross-reference table
  pdf = Buffer.concat([pdf, Buffer.from("\n"), createBufferTrailer(pdf, info, addedReferences)]);

  return pdf;
};

export const signPdfWithCertificate = async (
  pdfBytes: Uint8Array,
  identity: PdfSigningIdentity,
  options: { reason: string; contactInfo: string; location: string; signingTime?: Date; appearance?: SignatureAppearance }
): Promise<Buffer> => {
  try {
    const withPlaceholder = addDocMdpPlaceholder({
      pdfBuffer: Buffer.from(pdfBytes),
      reason: options.reason,
      contactInfo: options.contactInfo,
      name: identity.subject,
      location: options.location,
      signingTime: options.signingTime,
      appearance: options.appearance,
      subFilter: SUBFILTER_ADOBE_PKCS7_DETACHED,
      docMdpP: 1
    });
    const signer = new P12Signer(identity.p12Buffer, { passphrase: identity.passphrase });
    const signed = await signPdf.sign(withPlaceholder, signer);
    if (!Buffer.isBuffer(signed) || signed.length === 0) {
      throw new Error("Signer returned an empty result.");
    }
    return signed;
  } catch (error) {
    // Deliberately not passing `error` through as the outer Error's own
    // message verbatim to callers outside this module — but it IS chained
    // via `cause` so server-side logs keep the real reason (bad
    // placeholder size, malformed PFX, etc.) without that detail ever
    // reaching an HTTP response.
    throw new PdfSigningFailedError("Failed to apply a digital signature to the exported PDF.", { cause: error });
  }
};
