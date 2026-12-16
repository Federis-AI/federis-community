/**
 * Renders a ModelLifecycleProofResponse (admin.ts's /lifecycle-proof
 * handler) into the PDF a reviewer/auditor takes out of the system.
 * Report layout via pdf-lib (no headless-browser dependency, unlike the
 * dataset-generation PDF renderer elsewhere in this repo, which needs one):
 * a title block with the verdict, a visible signature box on the first page
 * (SIGNATURE_BOX — its appearance is added by pdf-cert-signing.ts), section
 * tables, and a header and footer with the proof id and page numbers on
 * every page.
 *
 * This renderer produces the CONTENT only, not the final signed artifact
 * — admin.ts's PDF export route takes what this returns and pipes it
 * through pdf-cert-signing.ts to apply the actual PDF-viewer-verifiable
 * digital signature (a real PAdES-style PKCS#7/CMS signature covering the
 * complete final PDF bytes) before it is ever sent to a client. Two
 * distinct tamper-evidence layers are visible in the document itself:
 *
 *  1. An HMAC-SHA256 content binding (this file's "Integrity Binding"
 *     section + JSON appendix) — server-verifiable via
 *     POST /api/admin/lifecycle-proof/verify, independent of any PDF
 *     viewer. Detects edits to the governance content specifically.
 *  2. The certificate-based digital signature applied afterward by
 *     pdf-cert-signing.ts — verifiable offline by any standard PDF
 *     viewer's own signature panel, and covers literally every byte of
 *     the final PDF (including this section itself), not just the
 *     appendix JSON.
 *
 * `doc.save({ useObjectStreams: false })` is required, not cosmetic: the
 * plain-text PDF parser inside @signpdf/placeholder-plain expects a
 * classic xref table + trailer, which pdf-lib only emits with object
 * streams turned off.
 */
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage, type RGB } from "pdf-lib";

import type { ModelLifecycleProofResponse } from "@federis/contracts";
import type { LifecycleProofSignature } from "./lifecycle-proof-signing.js";
import type { SignatureAppearance } from "./pdf-cert-signing.js";

/** Non-secret info about the certificate identity that will sign this PDF
 * — printed in the "Digital Signature / Verification" section so a
 * recipient can see who signed it without needing this server at all.
 * Never includes the private key. */
export type PdfCertSignatureInfo = {
  algorithm: string;
  subject: string;
  keyId: string;
  signedAt: string;
  /** True when the signer's certificate vouches for itself (no CA): viewers then report the signer as unverified. */
  selfSigned: boolean;
  /** SHA-256 of the deployed model artifact/weights, if the platform ever
   * tracks one for this model — currently it does not (no artifact
   * registry with content hashes exists), so this is always null today.
   * Kept as a field rather than omitted so the PDF layout doesn't need to
   * change again once that gap is closed. */
  modelArtifactSha256: string | null;
};

const PAGE_SIZE: [number, number] = [612, 792]; // US Letter
const MARGIN_X = 48;
const CONTENT_WIDTH = PAGE_SIZE[0] - MARGIN_X * 2;
const BODY_TOP = PAGE_SIZE[1] - 64;
const BODY_BOTTOM = 62;

/** Where the signature appears on the first page: [x1, y1, x2, y2] in PDF points. */
export const SIGNATURE_BOX: [number, number, number, number] = [MARGIN_X, 576, MARGIN_X + CONTENT_WIDTH, 644];

type Color = [number, number, number];
const INK: Color = [0.11, 0.12, 0.15];
const MUTED: Color = [0.4, 0.42, 0.47];
const BRAND: Color = [0.04, 0.4, 0.46];
const RULE: Color = [0.84, 0.86, 0.89];
const ZEBRA: Color = [0.962, 0.968, 0.976];
const GOOD: Color = [0.05, 0.47, 0.28];
const WATCH: Color = [0.62, 0.42, 0.02];
const BAD: Color = [0.7, 0.1, 0.15];
const NEUTRAL: Color = [0.4, 0.42, 0.47];
const colorOf = (c: Color): RGB => rgb(c[0], c[1], c[2]);
const tint = (c: Color): Color => [1 - (1 - c[0]) * 0.12, 1 - (1 - c[1]) * 0.12, 1 - (1 - c[2]) * 0.12];

type Writer = {
  doc: PDFDocument;
  regular: PDFFont;
  bold: PDFFont;
  page: PDFPage;
  y: number;
};

const newPage = (w: Writer): void => {
  w.page = w.doc.addPage(PAGE_SIZE);
  w.y = BODY_TOP;
};

const ensureSpace = (w: Writer, needed: number): void => {
  if (w.y - needed < BODY_BOTTOM) newPage(w);
};

/** Words wrapped to `maxWidth`; a single word wider than the line (a hash) is cut where it no longer fits. */
const wrapText = (text: string, font: PDFFont, size: number, maxWidth: number): string[] => {
  const fits = (candidate: string) => font.widthOfTextAtSize(candidate, size) <= maxWidth;
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    let rest = word;
    while (!fits(rest)) {
      let cut = rest.length - 1;
      while (cut > 1 && !fits(rest.slice(0, cut))) cut -= 1;
      if (current) lines.push(current);
      current = "";
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    const candidate = current ? `${current} ${rest}` : rest;
    if (!fits(candidate) && current) {
      lines.push(current);
      current = rest;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [""];
};

const LEADING = 1.35;

/** Draws wrapped text at (x, top) and returns its height. */
const drawWrapped = (w: Writer, text: string, x: number, top: number, width: number, opts: { size: number; bold?: boolean; color?: Color }): number => {
  const font = opts.bold ? w.bold : w.regular;
  const lines = wrapText(text, font, opts.size, width);
  lines.forEach((line, index) => {
    w.page.drawText(line, { x, y: top - opts.size - index * opts.size * LEADING, size: opts.size, font, color: colorOf(opts.color ?? INK) });
  });
  return lines.length * opts.size * LEADING;
};

const heightOf = (w: Writer, text: string, width: number, size: number, bold = false): number =>
  wrapText(text, bold ? w.bold : w.regular, size, width).length * size * LEADING;

const paragraph = (w: Writer, text: string, opts: { size?: number; color?: Color; gapAfter?: number } = {}): void => {
  const size = opts.size ?? 8.5;
  ensureSpace(w, heightOf(w, text, CONTENT_WIDTH, size));
  w.y -= drawWrapped(w, text, MARGIN_X, w.y, CONTENT_WIDTH, { size, color: opts.color ?? MUTED });
  w.y -= opts.gapAfter ?? 8;
};

const section = (w: Writer, title: string): void => {
  ensureSpace(w, 44);
  w.y -= 8;
  w.page.drawText(title.toUpperCase(), { x: MARGIN_X, y: w.y - 10, size: 9.5, font: w.bold, color: colorOf(BRAND) });
  w.y -= 17;
  w.page.drawLine({ start: { x: MARGIN_X, y: w.y }, end: { x: MARGIN_X + CONTENT_WIDTH, y: w.y }, thickness: 0.8, color: colorOf(BRAND) });
  w.y -= 6;
};

type Row = { label: string; value: string; note?: string; tone?: Color };

const LABEL_WIDTH = 168;
const CELL_PAD_X = 8;
const CELL_PAD_Y = 4.5;

/** A two-column table of label and value, rows banded; a row is never split over a page. */
const keyValueTable = (w: Writer, rows: Row[]): void => {
  const valueWidth = CONTENT_WIDTH - LABEL_WIDTH - CELL_PAD_X * 2;
  rows.forEach((row, index) => {
    const labelHeight = heightOf(w, row.label, LABEL_WIDTH - CELL_PAD_X * 2, 8.5, true);
    const valueHeight = heightOf(w, row.value, valueWidth, 9, Boolean(row.tone)) + (row.note ? heightOf(w, row.note, valueWidth, 7.5) : 0);
    const height = Math.max(labelHeight, valueHeight) + CELL_PAD_Y * 2;
    ensureSpace(w, height);
    if (index % 2 === 0) w.page.drawRectangle({ x: MARGIN_X, y: w.y - height, width: CONTENT_WIDTH, height, color: colorOf(ZEBRA) });
    drawWrapped(w, row.label, MARGIN_X + CELL_PAD_X, w.y - CELL_PAD_Y, LABEL_WIDTH - CELL_PAD_X * 2, { size: 8.5, bold: true, color: MUTED });
    const used = drawWrapped(w, row.value, MARGIN_X + LABEL_WIDTH + CELL_PAD_X, w.y - CELL_PAD_Y, valueWidth, { size: 9, bold: Boolean(row.tone), color: row.tone ?? INK });
    if (row.note) drawWrapped(w, row.note, MARGIN_X + LABEL_WIDTH + CELL_PAD_X, w.y - CELL_PAD_Y - used, valueWidth, { size: 7.5, color: MUTED });
    w.y -= height;
  });
  w.y -= 6;
};

const statusTone = (status: string): Color =>
  status === "PASS" ? GOOD : status === "BLOCKED" || status === "FAIL" ? BAD : status === "WATCH" ? WATCH : NEUTRAL;

const PILL_WIDTH = 78;

/** A status pill, a bold title and a muted explanation per row. */
const statusTable = (w: Writer, rows: Array<{ status: string; title: string; detail: string }>): void => {
  const textWidth = CONTENT_WIDTH - PILL_WIDTH - CELL_PAD_X * 3;
  rows.forEach((row, index) => {
    const titleHeight = heightOf(w, row.title, textWidth, 9, true);
    const detailHeight = row.detail ? heightOf(w, row.detail, textWidth, 8) : 0;
    const height = titleHeight + detailHeight + CELL_PAD_Y * 2 + 1;
    ensureSpace(w, height);
    if (index % 2 === 0) w.page.drawRectangle({ x: MARGIN_X, y: w.y - height, width: CONTENT_WIDTH, height, color: colorOf(ZEBRA) });
    const tone = statusTone(row.status);
    const label = row.status.replace(/_/g, " ");
    w.page.drawRectangle({ x: MARGIN_X + CELL_PAD_X, y: w.y - CELL_PAD_Y - 12, width: PILL_WIDTH, height: 12, color: colorOf(tint(tone)), borderColor: colorOf(tone), borderWidth: 0.6 });
    const labelWidth = w.bold.widthOfTextAtSize(label, 6.8);
    w.page.drawText(label, { x: MARGIN_X + CELL_PAD_X + (PILL_WIDTH - labelWidth) / 2, y: w.y - CELL_PAD_Y - 8.7, size: 6.8, font: w.bold, color: colorOf(tone) });
    const x = MARGIN_X + PILL_WIDTH + CELL_PAD_X * 2;
    drawWrapped(w, row.title, x, w.y - CELL_PAD_Y, textWidth, { size: 9, bold: true });
    if (row.detail) drawWrapped(w, row.detail, x, w.y - CELL_PAD_Y - titleHeight, textWidth, { size: 8, color: MUTED });
    w.y -= height;
  });
  w.y -= 6;
};

const NOT_RECORDED = "Not recorded";

// Fixed UTC format (not the server's local timezone/locale): this is a
// signed compliance artifact, and its wording must be reproducible
// regardless of which machine/region renders it. Passes a non-ISO value
// through unchanged rather than mangling it.
export const formatProofDate = (value: string | null | undefined, fallback = NOT_RECORDED): string => {
  if (!value) return fallback;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return `${parsed.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}, ${parsed.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" })} UTC`;
};

/** "NOT_ASSESSED" -> "Not assessed". */
const words = (value: string | null | undefined): string => {
  if (!value) return NOT_RECORDED;
  const text = value.replace(/_/g, " ").toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** A person's directory name for an account id, when the directory knows them. */
export type PersonName = (id: string) => string | undefined;

const yesNo = (value: boolean): string => (value ? "Yes" : "No");

/** The name when one was captured, with the account id beneath it; the id alone otherwise. */
const actorRow = (label: string, name: string | undefined, id: string | undefined, personName: PersonName): Row[] => {
  if (!name && !id) return [];
  const shown = name || (id ? personName(id) : undefined);
  return [{ label, value: shown || (id as string), ...(shown && id && id !== shown ? { note: id } : {}) }];
};

const commonNameOf = (subject: string): string => /CN=([^,]+)/.exec(subject)?.[1]?.trim() ?? subject;

/** The signature's appearance in the first-page box: who signed, when, why, and that the file is locked. */
export const buildSignatureAppearance = (certInfo: PdfCertSignatureInfo, reason: string): SignatureAppearance => ({
  rect: SIGNATURE_BOX,
  lines: [
    { text: `Digitally signed by ${commonNameOf(certInfo.subject)}`, bold: true, size: 10 },
    { text: `Date: ${formatProofDate(certInfo.signedAt)}`, size: 8.5 },
    { text: `Reason: ${reason}`, size: 8.5 },
    { text: certInfo.selfSigned ? "Certified. No changes allowed. Self-signed certificate." : "Certified. No changes allowed.", size: 8.5 }
  ]
});

export const renderLifecycleProofPdf = async (
  proof: ModelLifecycleProofResponse,
  signature: LifecycleProofSignature,
  certInfo: PdfCertSignatureInfo,
  personName: PersonName = () => undefined
): Promise<Uint8Array> => {
  const doc = await PDFDocument.create();
  doc.setTitle(`MRMF Lifecycle Proof — ${proof.model.displayName}`);
  doc.setSubject("RBI MRMF 2026 model lifecycle compliance proof — digitally signed, tamper-evident");
  doc.setKeywords([`proofId:${proof.proof.proofId}`, `contentHash:${signature.contentHash}`, `signature:${signature.signature}`, `certKeyId:${certInfo.keyId}`]);
  doc.setProducer("Federis AI");
  doc.setCreationDate(new Date());

  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const w: Writer = { doc, regular, bold, page: doc.addPage(PAGE_SIZE), y: BODY_TOP };

  // ── Title block ──────────────────────────────────────────────────────
  w.y -= drawWrapped(w, proof.model.displayName, MARGIN_X, w.y, CONTENT_WIDTH, { size: 20, bold: true });
  w.y -= 2;
  w.y -= drawWrapped(w, "MRMF lifecycle compliance proof · RBI Guidance on Regulatory Principles for Model Risk Management, 2026", MARGIN_X, w.y, CONTENT_WIDTH, { size: 9, color: MUTED });
  w.y -= 8;
  const verdictTone = proof.deploymentGate.eligible ? GOOD : BAD;
  const verdict = proof.deploymentGate.eligible ? "ELIGIBLE FOR PRODUCTION TRAFFIC" : "NOT ELIGIBLE FOR PRODUCTION TRAFFIC";
  const verdictWidth = bold.widthOfTextAtSize(verdict, 8.5) + 20;
  w.page.drawRectangle({ x: MARGIN_X, y: w.y - 18, width: verdictWidth, height: 18, color: colorOf(tint(verdictTone)), borderColor: colorOf(verdictTone), borderWidth: 0.8 });
  w.page.drawText(verdict, { x: MARGIN_X + 10, y: w.y - 12.5, size: 8.5, font: bold, color: colorOf(verdictTone) });
  w.page.drawText(`Generated ${formatProofDate(proof.generatedAt)}`, { x: MARGIN_X + verdictWidth + 12, y: w.y - 12.5, size: 8.5, font: regular, color: colorOf(MUTED) });
  // The signature box sits below this block (SIGNATURE_BOX); the report starts under it.
  w.y = SIGNATURE_BOX[1] - 14;

  section(w, "Model");
  keyValueTable(w, [
    { label: "Model ID", value: proof.model.id },
    { label: "Display name", value: proof.model.displayName },
    { label: "Catalog status", value: words(proof.model.status) },
    { label: "Calculated risk tier", value: words(proof.calculatedRiskTier), note: "The anti-dilution floor from materiality, complexity and autonomy." }
  ]);

  const mrmf = proof.model.mrmf;
  section(w, "MRMF governance record");
  if (!mrmf) {
    paragraph(w, "No MRMF metadata is recorded for this model.", { color: BAD, size: 9 });
  } else {
    keyValueTable(w, [
      { label: "Lifecycle state", value: words(mrmf.lifecycleState) },
      { label: "Origin", value: words(mrmf.origin) },
      { label: "Risk tier", value: words(mrmf.riskTier) },
      { label: "Materiality / complexity / autonomy", value: `${words(mrmf.materiality)} / ${words(mrmf.complexity)} / ${words(mrmf.autonomy)}` },
      { label: "Business owner", value: mrmf.businessOwner || NOT_RECORDED },
      { label: "Model developer", value: mrmf.modelDeveloper || NOT_RECORDED },
      { label: "Independent validator", value: mrmf.independentValidator || NOT_RECORDED },
      // mrmf.approver is not shown: a free-text passport field nothing in the
      // Model Factory approve flow sets. Requested/approved/deployed by are
      // the people the platform actually records.
      ...actorRow("Requested by", proof.model.requestedByName, proof.model.requestedBy, personName),
      ...actorRow("Approved by", proof.model.approvedByName, proof.model.approvedBy, personName),
      ...actorRow("Deployed by", proof.model.deployedByName, proof.model.deployedBy, personName),
      { label: "Fairness evaluation", value: words(mrmf.fairnessEvaluationStatus), note: `Last evaluated: ${formatProofDate(mrmf.fairnessLastEvaluatedAt)}` },
      { label: "Hallucination benchmark", value: words(mrmf.hallucinationEvaluationStatus), note: `Last evaluated: ${formatProofDate(mrmf.hallucinationLastEvaluatedAt)}` },
      { label: "Red-team status", value: words(mrmf.redTeamStatus), note: `Critical findings: ${mrmf.redTeamFindingsCritical}` },
      { label: "Drift status", value: words(mrmf.driftStatus) },
      { label: "Out-of-sample status", value: words(mrmf.oosEvaluationStatus), note: `Accuracy delta: ${mrmf.oosAccuracyDelta ?? NOT_RECORDED}` },
      {
        label: "Oversight (RMCB) approval",
        value: words(mrmf.oversightApprovalStatus),
        note: mrmf.oversightApprovedBy ? `By ${personName(mrmf.oversightApprovedBy) ?? mrmf.oversightApprovedBy} on ${formatProofDate(mrmf.oversightApprovedAt)}` : "No approval recorded"
      },
      { label: "Stress test", value: words(mrmf.stressTestOutcome), note: `Last performed: ${formatProofDate(mrmf.stressTestLastPerformedAt)}` },
      { label: "Kill switch enabled", value: yesNo(mrmf.killSwitchEnabled) },
      { label: "Production suspended", value: yesNo(mrmf.productionSuspended) },
      { label: "Human override rate", value: mrmf.humanOverrideRatePercent == null ? "Not measured" : `${mrmf.humanOverrideRatePercent}%` },
      { label: "Explainability score", value: mrmf.explainabilityScore == null ? "Not assessed" : String(mrmf.explainabilityScore) },
      { label: "Annual review due", value: formatProofDate(mrmf.annualReviewDueAt) },
      { label: "Archival retention", value: `${mrmf.archivalRetentionYears} years`, note: `Retain until: ${formatProofDate(mrmf.archivalRetainUntil, "Starts at decommissioning")}` }
    ]);
  }

  section(w, "Deployment gate");
  paragraph(w, proof.deploymentGate.eligible ? "Eligible for production traffic." : "Not eligible for production traffic.", { size: 9.5, color: verdictTone, gapAfter: 4 });
  for (const reason of proof.deploymentGate.reasons) paragraph(w, `• ${reason}`, { size: 8.5, color: INK, gapAfter: 3 });

  section(w, "Lifecycle stage checklist");
  statusTable(w, proof.lifecycleStages.map((stage) => ({ status: stage.status, title: stage.label, detail: stage.summary })));

  section(w, "Regulatory coverage matrix");
  statusTable(w, proof.regulatoryCoverage.map((item) => ({ status: item.evidenceStatus, title: `${item.controlId} · ${item.area}`, detail: item.requirement })));

  const archive = proof.archiveEvidence;
  section(w, "Archive evidence");
  keyValueTable(w, [
    { label: "Lifecycle state", value: words(archive.lifecycleState) },
    { label: "Decommissioned at", value: formatProofDate(archive.decommissionedAt, "Not decommissioned") },
    { label: "Retain until", value: formatProofDate(archive.retainUntil, "Starts after decommissioning") },
    { label: "Retention", value: `${archive.retentionYears} years` },
    {
      label: "Backup / benchmark use ended",
      value: archive.retainedAsBackupReference && !archive.backupReferenceEndedAt ? "Still in use (retention not started)" : formatProofDate(archive.backupReferenceEndedAt, "Not applicable")
    },
    { label: "Legal hold", value: archive.legalHold?.active ? `Active: ${archive.legalHold.reason}` : "None" },
    { label: "Purge allowed", value: yesNo(archive.purgeAllowed) },
    { label: "Archive reference", value: archive.archiveRef ?? "None" }
  ]);

  // ── Signature page ───────────────────────────────────────────────────
  // What a recipient needs to check this document: who signed it, with
  // what, and how to confirm it. The cryptographic signature itself is
  // applied to the PDF bytes after rendering (pdf-cert-signing.ts); what is
  // printed here is non-secret metadata about it.
  newPage(w);
  section(w, "Digital signature");
  paragraph(
    w,
    "This PDF is certified with a certificate-based digital signature (DocMDP level 1: no changes allowed) over every byte of the document. Open it in a PDF viewer with signature support, such as Adobe Acrobat Reader, to confirm who signed it and that it has not been modified since."
  );
  keyValueTable(w, [
    { label: "Governance proof ID", value: proof.proof.proofId },
    { label: "Signature algorithm", value: certInfo.algorithm },
    { label: "Signer", value: certInfo.subject },
    { label: "Certificate fingerprint (SHA-256)", value: certInfo.keyId },
    { label: "Signed at", value: formatProofDate(certInfo.signedAt) },
    {
      label: "Signer trust",
      value: certInfo.selfSigned
        ? "Self-signed certificate. A PDF viewer will report the signer as unverified until this certificate is trusted; the signature still proves the document is unchanged since it was signed."
        : "Certificate issued by a certificate authority. Viewers that trust that authority show the signer as verified."
    },
    { label: "Model artifact SHA-256", value: certInfo.modelArtifactSha256 ?? "Not tracked by this platform" }
  ]);

  section(w, "Integrity binding");
  paragraph(
    w,
    "Separately from the signature above, the governance content of this document is hashed (SHA-256) and signed with an HMAC key held only by the issuing Federis AI server. The server keeps the exact content, referenced by the governance proof ID: POST that ID to /api/admin/lifecycle-proof/verify to confirm the hash and signature without a PDF viewer."
  );
  keyValueTable(w, [
    { label: "Algorithm", value: signature.algorithm },
    { label: "Signed at", value: formatProofDate(signature.signedAt) },
    { label: "Content hash (SHA-256)", value: signature.contentHash },
    { label: "Signature (HMAC-SHA256)", value: signature.signature }
  ]);

  // ── Header and footer on every page, once the page count is known ────
  const pages = doc.getPages();
  const proofId = proof.proof.proofId;
  pages.forEach((page, index) => {
    page.drawText("FEDERIS AI", { x: MARGIN_X, y: PAGE_SIZE[1] - 34, size: 9, font: bold, color: colorOf(BRAND) });
    const title = "MRMF Lifecycle Compliance Proof";
    page.drawText(title, { x: MARGIN_X + CONTENT_WIDTH - regular.widthOfTextAtSize(title, 8), y: PAGE_SIZE[1] - 34, size: 8, font: regular, color: colorOf(MUTED) });
    page.drawLine({ start: { x: MARGIN_X, y: PAGE_SIZE[1] - 42 }, end: { x: MARGIN_X + CONTENT_WIDTH, y: PAGE_SIZE[1] - 42 }, thickness: 0.5, color: colorOf(RULE) });
    page.drawLine({ start: { x: MARGIN_X, y: 46 }, end: { x: MARGIN_X + CONTENT_WIDTH, y: 46 }, thickness: 0.5, color: colorOf(RULE) });
    page.drawText(`Proof ${proofId}`, { x: MARGIN_X, y: 32, size: 7.5, font: regular, color: colorOf(MUTED) });
    const label = `Page ${index + 1} of ${pages.length}`;
    page.drawText(label, { x: MARGIN_X + CONTENT_WIDTH - regular.widthOfTextAtSize(label, 7.5), y: 32, size: 7.5, font: regular, color: colorOf(MUTED) });
  });

  // useObjectStreams: false — required so the classic xref table +
  // trailer @signpdf/placeholder-plain expects is actually present; see
  // the module doc-comment above.
  return doc.save({ useObjectStreams: false });
};
