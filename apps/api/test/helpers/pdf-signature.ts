import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

import forge from "node-forge";

// Offline checks of a signed PDF, as a viewer does them: the signature must
// cover every byte outside its own placeholder, the digest must match, and the
// RSA signature must verify under the embedded certificate.

// @types/node-forge does not declare the options form of fromDer.
const fromDer = forge.asn1.fromDer as unknown as (bytes: forge.util.ByteStringBuffer, options: { parseAllBytes: boolean }) => forge.asn1.Asn1;

export type PdfSignatureCheck = {
  byteRange: [number, number, number, number];
  coversWholeFile: boolean;
  digestMatches: boolean;
  signatureValid: boolean;
  signerSubject: string;
  selfSigned: boolean;
};

export const checkPdfSignature = (pdf: Buffer): PdfSignatureCheck => {
  const text = pdf.toString("latin1");
  const match = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(text);
  if (!match) throw new Error("no /ByteRange");
  const byteRange = match.slice(1, 5).map(Number) as [number, number, number, number];
  const [a, b, c, d] = byteRange;
  const signed = Buffer.concat([pdf.subarray(a, a + b), pdf.subarray(c, c + d)]);
  // The placeholder is padded with zeros after the signature. The DER length
  // says where the signature ends; trimming zeros would also cut a signature
  // whose own last byte is 00.
  const padded = Buffer.from(pdf.subarray(a + b, c).toString("latin1").replace(/[<>]/g, ""), "hex").toString("binary");
  const p7 = forge.pkcs7.messageFromAsn1(fromDer(forge.util.createBuffer(padded), { parseAllBytes: false }));
  const raw = p7.rawCapture as { authenticatedAttributes: forge.asn1.Asn1[]; signature: string; digestAlgorithm: string };
  const cert = (p7 as unknown as { certificates: forge.pki.Certificate[] }).certificates[0]!;

  const attributes = raw.authenticatedAttributes.map((attribute) => {
    const [oid, values] = attribute.value as forge.asn1.Asn1[];
    return { oid: forge.asn1.derToOid(oid!.value as string), value: ((values!.value as forge.asn1.Asn1[])[0]!).value as string };
  });
  const messageDigest = attributes.find((attribute) => attribute.oid === forge.pki.oids.messageDigest)?.value ?? "";
  const digestMatches = Buffer.from(messageDigest, "binary").equals(createHash("sha256").update(signed).digest());

  // The signature is over the attributes re-encoded as an explicit SET.
  const set = forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, raw.authenticatedAttributes);
  const attrDigest = forge.md.sha256.create().update(forge.asn1.toDer(set).getBytes()).digest();
  let signatureValid = false;
  try {
    signatureValid = (cert.publicKey as forge.pki.rsa.PublicKey).verify(attrDigest.getBytes(), raw.signature);
  } catch {
    signatureValid = false;
  }
  return {
    byteRange,
    coversWholeFile: a === 0 && c + d === pdf.length,
    digestMatches,
    signatureValid,
    signerSubject: cert.subject.attributes.map((attribute) => `${attribute.shortName || attribute.name}=${attribute.value}`).join(", "),
    selfSigned: cert.isIssuer(cert)
  };
};

/** The text drawn on each page, in reading order, from its content streams. */
export const pdfPageTexts = (pdf: Buffer): string[] => {
  const text = pdf.toString("latin1");
  const objects = new Map<number, string>();
  for (const m of text.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) objects.set(Number(m[1]), m[2]!);
  const streamOf = (body: string): string => {
    const startMatch = /stream(?:\r\n|\n)/.exec(body);
    if (!startMatch) return "";
    const start = startMatch.index + startMatch[0].length;
    const lenMatch = /\/Length\s+(\d+)/.exec(body.slice(0, startMatch.index));
    let raw: string;
    if (lenMatch) {
      raw = body.slice(start, start + Number(lenMatch[1]));
    } else {
      const endMatch = /\r?\nendstream/.exec(body.slice(start));
      if (!endMatch) return "";
      raw = body.slice(start, start + endMatch.index);
    }
    const data = Buffer.from(raw, "latin1");
    return /\/FlateDecode/.test(body) ? inflateSync(data).toString("latin1") : data.toString("latin1");
  };
  const pages = [...objects.entries()].filter(([, body]) => /\/Type\s*\/Page\b/.test(body) && /\/Contents/.test(body)).sort(([x], [y]) => x - y);
  return pages.map(([, body]) => {
    const refs = [...(/\/Contents\s*(\[[^\]]*\]|\d+ 0 R)/.exec(body)?.[1] ?? "").matchAll(/(\d+) 0 R/g)].map((m) => Number(m[1]));
    return refs.map((ref) => streamOf(objects.get(ref) ?? "")).map(decodeShownText).join("\n");
  });
};

const decodeShownText = (content: string): string => {
  const lines: string[] = [];
  for (const m of content.matchAll(/<([0-9a-fA-F]+)>\s*Tj|\(((?:\\.|[^\\)])*)\)\s*Tj/g)) {
    lines.push(m[1] ? Buffer.from(m[1], "hex").toString("latin1") : m[2]!.replace(/\\(.)/g, "$1"));
  }
  return lines.join("\n");
};
