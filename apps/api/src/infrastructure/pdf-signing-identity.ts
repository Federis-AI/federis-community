/**
 * Certificate identity for signing exported lifecycle-proof PDFs.
 *
 * This is deliberately a different mechanism from
 * lifecycle-proof-signing.ts's HMAC-SHA256 (which binds the PDF's printed
 * appendix content to the server's symmetric key so a server-side /verify
 * call can detect edits, but which a PDF viewer has no way to understand
 * or show as "signed"). This module instead holds an asymmetric X.509
 * certificate + RSA private key, used by pdf-cert-signing.ts to produce a
 * real PAdES-style detached PKCS#7/CMS signature embedded in the PDF
 * itself — the kind Adobe Acrobat (or any standard PDF viewer with a
 * signature panel) can validate on its own, offline, against the
 * certificate's public key, with no call back to this server required.
 *
 * Private key handling:
 *   - The private key never leaves this module. Callers (pdf-cert-signing.ts)
 *     get back only a Signer-shaped object that can produce a detached
 *     signature over bytes handed to it — never the key material itself.
 *   - Nothing here is ever written to disk, logged, or returned from any
 *     HTTP handler. Only non-secret identity fields (certificate PEM,
 *     subject, fingerprint) are ever surfaced — e.g. in the PDF's own
 *     "Digital Signature / Verification" section (see lifecycle-proof-pdf.ts)
 *     — for a recipient to see who signed, not to reconstruct the key.
 *
 * Production configuration:
 *   FEDERIS_PDF_SIGNING_PFX_BASE64      — base64-encoded PKCS#12 (.p12/.pfx)
 *                                          bundle issued by the org's real
 *                                          CA/KMS, injected as a deploy-time
 *                                          secret (never checked into code
 *                                          or stored in the database).
 *   FEDERIS_PDF_SIGNING_PFX_PASSPHRASE  — its passphrase.
 *
 * Local-demo fallback: when neither is configured, a self-signed identity
 * is generated once in memory at first use and cached for the life of the
 * process — so the export button works out of the box in local-demo mode
 * without requiring real CA-issued material, the same way
 * lifecycle-proof-signing.ts falls back to a default HMAC key. A
 * self-signed certificate is NOT trusted by a PDF viewer's default trust
 * store (it will show as "signature valid, but signer identity could not
 * be verified" rather than a green checkmark) — that's expected and
 * disclosed in the PDF itself; swapping in a real CA-issued PFX via the
 * env vars above is what makes the signer identity itself verifiable too.
 */
import { randomBytes } from "node:crypto";
import forge from "node-forge";

export type PdfSigningIdentity = {
  /** Raw PKCS#12 bundle bytes — passed to @signpdf/signer-p12's P12Signer,
   * never returned from any route handler. */
  p12Buffer: Buffer;
  passphrase: string;
  /** PEM-encoded certificate — public, safe to print/display. */
  certificatePem: string;
  /** RFC 4514-ish display string, e.g. "CN=..., O=..., OU=...". */
  subject: string;
  /** SHA-256 fingerprint of the DER certificate, hex — a stable
   * non-secret identifier for "which key/cert signed this". */
  keyId: string;
  notAfter: string;
  /** The certificate is its own issuer (no CA vouches for it). */
  selfSigned: boolean;
  source: "configured" | "generated-local-demo";
};

let cached: PdfSigningIdentity | null = null;

const SELF_SIGNED_SUBJECT_ATTRS = [
  { name: "commonName", value: "Federis AI MRMF Signing Authority" },
  { name: "organizationName", value: "Federis AI" },
  { shortName: "OU", value: "Model Risk Governance" }
];

const fingerprintOf = (cert: forge.pki.Certificate): string =>
  forge.md.sha256
    .create()
    .update(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes())
    .digest()
    .toHex();

const subjectStringOf = (cert: forge.pki.Certificate): string =>
  cert.subject.attributes
    .map((attr) => `${attr.shortName || attr.name}=${attr.value}`)
    .join(", ");

/** Generates a fresh self-signed RSA-2048/SHA-256 identity, held only in
 * memory. Not persisted anywhere — regenerated on every process restart. */
const generateSelfSignedIdentity = (): PdfSigningIdentity => {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  // Serial must be a positive DER INTEGER — a leading 0x00 byte avoids it
  // ever being misread as negative (top bit set) by strict ASN.1 parsers.
  cert.serialNumber = `00${randomBytes(15).toString("hex")}`;
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000);
  cert.setSubject(SELF_SIGNED_SUBJECT_ATTRS);
  cert.setIssuer(SELF_SIGNED_SUBJECT_ATTRS);
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, nonRepudiation: true, keyCertSign: false, cRLSign: false },
    { name: "subjectKeyIdentifier" }
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());

  const passphrase = randomBytes(24).toString("hex");
  const p12Asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], passphrase, {
    algorithm: "3des"
  });
  const p12Buffer = Buffer.from(forge.asn1.toDer(p12Asn1).getBytes(), "binary");

  return {
    p12Buffer,
    passphrase,
    certificatePem: forge.pki.certificateToPem(cert),
    subject: subjectStringOf(cert),
    keyId: fingerprintOf(cert),
    notAfter: cert.validity.notAfter.toISOString(),
    selfSigned: cert.isIssuer(cert),
    source: "generated-local-demo"
  };
};

/** Loads identity fields (subject, fingerprint, PEM) out of a configured
 * PFX bundle, without ever returning the private key. */
const loadConfiguredIdentity = (pfxBase64: string, passphrase: string): PdfSigningIdentity => {
  const p12Buffer = Buffer.from(pfxBase64, "base64");
  const p12Asn1 = forge.asn1.fromDer(p12Buffer.toString("binary"));
  const p12 = forge.pkcs12.pkcs12FromAsn1(p12Asn1, false, passphrase);
  const certBagType = forge.pki.oids.certBag as string;
  const certBags = p12.getBags({ bagType: certBagType })[certBagType] ?? [];
  const cert = certBags[0]?.cert;
  if (!cert) {
    throw new Error("FEDERIS_PDF_SIGNING_PFX_BASE64 does not contain a usable certificate.");
  }
  return {
    p12Buffer,
    passphrase,
    certificatePem: forge.pki.certificateToPem(cert),
    subject: subjectStringOf(cert),
    keyId: fingerprintOf(cert),
    notAfter: cert.validity.notAfter.toISOString(),
    selfSigned: cert.isIssuer(cert),
    source: "configured"
  };
};

export const getPdfSigningIdentity = (config: {
  FEDERIS_PDF_SIGNING_PFX_BASE64?: string;
  FEDERIS_PDF_SIGNING_PFX_PASSPHRASE?: string;
}): PdfSigningIdentity => {
  if (cached) return cached;
  const pfxBase64 = config.FEDERIS_PDF_SIGNING_PFX_BASE64?.trim();
  if (pfxBase64) {
    cached = loadConfiguredIdentity(pfxBase64, config.FEDERIS_PDF_SIGNING_PFX_PASSPHRASE ?? "");
    return cached;
  }
  cached = generateSelfSignedIdentity();
  return cached;
};

/** Test-only: forces the next getPdfSigningIdentity() call to regenerate
 * instead of reusing the cached process-lifetime identity. */
export const resetPdfSigningIdentityCacheForTests = (): void => {
  cached = null;
};
