/**
 * Tamper-evidence for exported lifecycle-proof documents.
 *
 * This is the same HMAC-SHA256 pattern already used across the codebase
 * for tamper evidence (audit-vault.ts's event-hash chain, audit-archive.ts,
 * consent-registry.ts) — not a PKI/PAdES-style certificate signature a PDF
 * reader would show as "signed by X". It's server-verifiable: anyone who
 * has the exported document's embedded canonical JSON and signature can
 * ask this server "does this signature match this content, under the
 * server's own key" via verifyLifecycleProofSignature. An edit to the
 * visible PDF content without also being able to reproduce a matching
 * HMAC (which requires the server's secret key) is what gets detected —
 * the recomputed hash/signature will no longer match.
 *
 * Reuses FEDERIS_AUDIT_ANCHOR_SIGNING_KEY — the same key already used to
 * sign the audit-vault's own event-hash chain — rather than introducing a
 * second signing secret to configure and rotate.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export type LifecycleProofSignature = {
  contentHash: string;
  signature: string;
  signedAt: string;
  algorithm: "hmac-sha256";
};

const LOCAL_DEMO_DEFAULT_KEY = "federis-local-receipt-default-key";

export const resolveLifecycleProofSigningKey = (
  configuredKey: string | undefined
): string => configuredKey && configuredKey.trim() ? configuredKey : LOCAL_DEMO_DEFAULT_KEY;

/** Canonical (stable key order) JSON so the same logical content always
 * hashes the same way regardless of property insertion order. */
export const canonicalizeForSigning = (value: unknown): string => {
  const sortKeys = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sortKeys);
    if (input && typeof input === "object") {
      return Object.fromEntries(
        Object.keys(input as Record<string, unknown>)
          .sort()
          .map((key) => [key, sortKeys((input as Record<string, unknown>)[key])])
      );
    }
    return input;
  };
  return JSON.stringify(sortKeys(value));
};

export const signLifecycleProof = (
  canonicalJson: string,
  signingKey: string
): LifecycleProofSignature => {
  const contentHash = createHash("sha256").update(canonicalJson).digest("hex");
  const signature = createHmac("sha256", signingKey).update(contentHash).digest("hex");
  return {
    contentHash,
    signature,
    signedAt: new Date().toISOString(),
    algorithm: "hmac-sha256"
  };
};

/** True only if `canonicalJson` hashes to `contentHash` AND `signature` is
 * the correct HMAC of that hash under the server's key — so both a
 * modified document body and a forged/reused signature are caught. */
export const verifyLifecycleProofSignature = (
  canonicalJson: string,
  contentHash: string,
  signature: string,
  signingKey: string
): boolean => {
  const recomputedHash = createHash("sha256").update(canonicalJson).digest("hex");
  if (recomputedHash.length !== contentHash.length) return false;
  if (!timingSafeEqual(Buffer.from(recomputedHash), Buffer.from(contentHash))) return false;

  const expectedSignature = createHmac("sha256", signingKey).update(contentHash).digest("hex");
  if (expectedSignature.length !== signature.length) return false;
  return timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(signature));
};
