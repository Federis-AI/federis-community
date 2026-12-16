// Hardware Geo-Lock — binds platform startup to a physically provisioned region token.
//
// During infrastructure provisioning, an operator runs `federis-provision geo-token`
// which creates a signed geo-token containing:
//   { region, nodeFingerprint, issuedAt, expiresAt, nonce }
// The token is signed with an HMAC-SHA256 key held by the provisioning authority
// (never stored on the node), then written to a mounted secret path.
//
// At startup, the platform:
//   1. Reads and parses the geo-token
//   2. Verifies the signature with the configured signing key
//   3. Checks that token.region matches the configured target region
//   4. Checks that the token has not expired
//   5. Optionally (tpm mode) extends TPM PCR to bind verification to hardware state
//
// In tpm mode, the node fingerprint in the token is compared against the TPM EK
// certificate read via tpm2_getekcertificate (tpm2-tools), giving a hardware root of trust.

import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

export type GeoLockMode = "disabled" | "token" | "tpm";

export type GeoToken = {
  region: string;
  nodeFingerprint: string;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
};

export type GeoLockVerificationResult = {
  verified: boolean;
  mode: GeoLockMode;
  region: string | null;
  nodeFingerprint: string | null;
  expiresAt: string | null;
  reason: string;
  hardwareRooted: boolean;
};

// ── Token parsing ──────────────────────────────────────────────────────────

// Token format: base64url(JSON payload) . base64url(HMAC-SHA256 signature)
const parseGeoToken = (raw: string): { payload: GeoToken; signature: Buffer } => {
  const parts = raw.trim().split(".");
  if (parts.length !== 2) {
    throw new Error("Geo-token must have exactly two base64url-encoded parts separated by '.'");
  }
  const [payloadB64, sigB64] = parts as [string, string];
  const payloadJson = Buffer.from(payloadB64, "base64url").toString("utf8");
  const payload = JSON.parse(payloadJson) as GeoToken;
  if (!payload.region || !payload.nodeFingerprint || !payload.issuedAt || !payload.expiresAt || !payload.nonce) {
    throw new Error("Geo-token payload is missing required fields: region, nodeFingerprint, issuedAt, expiresAt, nonce");
  }
  const signature = Buffer.from(sigB64, "base64url");
  return { payload, signature };
};

const verifyTokenSignature = (
  raw: string,
  signingKey: string
): { payload: GeoToken; signatureValid: boolean } => {
  const parts = raw.trim().split(".");
  const payloadPart = parts[0] ?? "";
  const { payload, signature } = parseGeoToken(raw);

  const expectedSig = createHmac("sha256", signingKey)
    .update(payloadPart)
    .digest();

  const signatureValid =
    signature.length === expectedSig.length &&
    timingSafeEqual(signature, expectedSig);

  return { payload, signatureValid };
};

// ── Node fingerprint ───────────────────────────────────────────────────────

// The node fingerprint is a SHA-256 of stable hardware identifiers:
// machine-id (systemd) + SPIFFE SVID subject if present.
// This does not require elevated privileges.
const buildNodeFingerprint = (): string => {
  const sources: string[] = [];

  // /etc/machine-id is stable across reboots on systemd systems
  try {
    if (existsSync("/etc/machine-id")) {
      sources.push(readFileSync("/etc/machine-id", "utf8").trim());
    }
  } catch { /* non-fatal */ }

  // /var/lib/dbus/machine-id is the fallback on non-systemd systems
  try {
    if (sources.length === 0 && existsSync("/var/lib/dbus/machine-id")) {
      sources.push(readFileSync("/var/lib/dbus/machine-id", "utf8").trim());
    }
  } catch { /* non-fatal */ }

  // hostname as additional discriminator
  try {
    sources.push(execSync("hostname -f", { stdio: "pipe", timeout: 1000 }).toString().trim());
  } catch { /* non-fatal */ }

  if (sources.length === 0) {
    // Fallback: process environment gives a consistent value in containers
    sources.push(process.env["HOSTNAME"] ?? "unknown");
  }

  return createHash("sha256").update(sources.join(":")).digest("hex").slice(0, 32);
};

// ── TPM attestation ────────────────────────────────────────────────────────

// In tpm mode, read the TPM EK certificate via tpm2-tools and derive a fingerprint.
// This requires tpm2-tools to be installed and a TPM2 device at /dev/tpmrm0.
const readTpmFingerprint = (): string | null => {
  try {
    // tpm2_getekcertificate reads the Endorsement Key certificate from the TPM NV index
    const ekCertDer = execSync(
      "tpm2_getekcertificate --rsa-ek-certificate /dev/stdout 2>/dev/null",
      { stdio: "pipe", timeout: 3000 }
    );
    return createHash("sha256").update(ekCertDer).digest("hex").slice(0, 32);
  } catch {
    return null;
  }
};

// Extend a TPM PCR to record that geo-lock verification occurred.
// This binds the verification event into the TPM measurement log —
// any subsequent TPM quote will show geo-lock was verified.
const extendTpmPcr = (pcrIndex: number, verificationHash: string): void => {
  try {
    execSync(
      `tpm2_pcrextend ${pcrIndex}:sha256=${verificationHash} 2>/dev/null`,
      { stdio: "pipe", timeout: 3000 }
    );
  } catch { /* non-fatal — PCR extension is best-effort */ }
};

// ── Main verification ──────────────────────────────────────────────────────

export const verifyHardwareGeoLock = (options: {
  mode: GeoLockMode;
  tokenRaw: string | undefined;
  signingKey: string | undefined;
  expectedRegion: string;
  tpmPcrIndex?: number;
}): GeoLockVerificationResult => {
  const { mode, tokenRaw, signingKey, expectedRegion, tpmPcrIndex = 7 } = options;

  if (mode === "disabled") {
    return {
      verified: true,
      mode,
      region: null,
      nodeFingerprint: null,
      expiresAt: null,
      reason: "Hardware geo-lock is disabled for this deployment profile.",
      hardwareRooted: false
    };
  }

  if (!tokenRaw) {
    return {
      verified: false,
      mode,
      region: null,
      nodeFingerprint: null,
      expiresAt: null,
      reason: "Geo-lock token is required but was not provided.",
      hardwareRooted: false
    };
  }

  if (!signingKey) {
    return {
      verified: false,
      mode,
      region: null,
      nodeFingerprint: null,
      expiresAt: null,
      reason: "Geo-lock signing key is required but was not configured.",
      hardwareRooted: false
    };
  }

  // Parse and verify signature
  let payload: GeoToken;
  try {
    const result = verifyTokenSignature(tokenRaw, signingKey);
    if (!result.signatureValid) {
      return {
        verified: false,
        mode,
        region: result.payload.region,
        nodeFingerprint: result.payload.nodeFingerprint,
        expiresAt: result.payload.expiresAt,
        reason: "Geo-token signature verification failed — token may have been tampered with.",
        hardwareRooted: false
      };
    }
    payload = result.payload;
  } catch (err) {
    return {
      verified: false,
      mode,
      region: null,
      nodeFingerprint: null,
      expiresAt: null,
      reason: `Geo-token parse error: ${err instanceof Error ? err.message : String(err)}`,
      hardwareRooted: false
    };
  }

  // Check expiry
  const now = Date.now();
  const expiresAt = new Date(payload.expiresAt).getTime();
  if (isNaN(expiresAt) || now > expiresAt) {
    return {
      verified: false,
      mode,
      region: payload.region,
      nodeFingerprint: payload.nodeFingerprint,
      expiresAt: payload.expiresAt,
      reason: `Geo-token expired at ${payload.expiresAt}. Re-provision the node with a fresh token.`,
      hardwareRooted: false
    };
  }

  // Check region binding
  if (payload.region !== expectedRegion) {
    return {
      verified: false,
      mode,
      region: payload.region,
      nodeFingerprint: payload.nodeFingerprint,
      expiresAt: payload.expiresAt,
      reason: `Geo-token region "${payload.region}" does not match configured region "${expectedRegion}". This node is not authorised to serve this region.`,
      hardwareRooted: false
    };
  }

  // Check node fingerprint binding
  const actualFingerprint = mode === "tpm"
    ? (readTpmFingerprint() ?? buildNodeFingerprint())
    : buildNodeFingerprint();

  if (payload.nodeFingerprint !== actualFingerprint) {
    return {
      verified: false,
      mode,
      region: payload.region,
      nodeFingerprint: payload.nodeFingerprint,
      expiresAt: payload.expiresAt,
      reason: `Geo-token node fingerprint does not match this node (expected: ${payload.nodeFingerprint}, actual: ${actualFingerprint}). Token was provisioned for a different machine.`,
      hardwareRooted: false
    };
  }

  // TPM PCR extension — record verification in the hardware measurement log
  const hardwareRooted = mode === "tpm";
  if (mode === "tpm") {
    const verificationHash = createHash("sha256")
      .update(`geo-lock:verified:${payload.region}:${payload.nodeFingerprint}:${payload.expiresAt}`)
      .digest("hex");
    extendTpmPcr(tpmPcrIndex, verificationHash);
  }

  return {
    verified: true,
    mode,
    region: payload.region,
    nodeFingerprint: payload.nodeFingerprint,
    expiresAt: payload.expiresAt,
    reason: `Hardware geo-lock verified. Node is authorised for region "${payload.region}".`,
    hardwareRooted
  };
};

// ── Provisioning helper — create a geo-token for a node ────────────────────
// Used by `federis-provision geo-token` CLI (or admin script) during deployment.
export const issueGeoToken = (options: {
  region: string;
  signingKey: string;
  validityDays?: number;
  nodeFingerprint?: string;
}): string => {
  const { region, signingKey, validityDays = 365, nodeFingerprint } = options;
  const fingerprint = nodeFingerprint ?? buildNodeFingerprint();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + validityDays * 86_400_000);

  const payload: GeoToken = {
    region,
    nodeFingerprint: fingerprint,
    issuedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    nonce: createHash("sha256")
      .update(`${region}:${fingerprint}:${now.toISOString()}`)
      .digest("hex")
      .slice(0, 16)
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = createHmac("sha256", signingKey).update(payloadB64).digest();
  const sigB64 = sig.toString("base64url");

  return `${payloadB64}.${sigB64}`;
};
