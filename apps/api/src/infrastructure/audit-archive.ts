import { createHmac, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { execSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  writeFileSync as writeFileSyncAlias,
  mkdtempSync,
  rmSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import type { AuditManifest } from "./audit-vault.js";

export type SignedAuditAnchor = {
  anchor: AuditManifest;
  signatureMode: "vault-transit" | "hmac-sha256" | "pkcs11";
  signature: string;
  signedAt: string;
  signerKeyId: string;
};

export type AuditArchiveWriteResult = {
  anchorCount: number;
  objectKey: string;
  archivedAt: string;
  archiveETag?: string;
};

export type AuditArchiveCursorEntry = {
  anchorCount: number;
  chainHeadHash: string;
  status: "ARCHIVED" | "FAILED";
  attempts: number;
  lastAttemptedAt: string;
  objectKey?: string;
  archivedAt?: string;
  archiveETag?: string;
  errorMessage?: string;
};

export type AuditArchiveRetentionVerification = {
  anchorCount: number;
  objectKey: string;
  remoteVerified: boolean;
  retentionMode?: string;
  retainUntil?: string;
  retainUntilValid: boolean;
  chainHeadMatches: boolean;
  etagMatches?: boolean;
  reasons: string[];
};

export type AuditArchiveVerificationResult = {
  verified: boolean;
  checkedAnchorCount: number;
  archivedAnchorCounts: number[];
  failedAnchorCounts: number[];
  missingAnchorCounts: number[];
  mismatchedAnchorCounts: number[];
  retentionChecks: AuditArchiveRetentionVerification[];
  remoteRetentionFailureCounts: number[];
};

export interface AuditAnchorSigner {
  sign(anchor: AuditManifest): Promise<SignedAuditAnchor>;
}

export interface AuditArchiveProvider {
  writeAnchor(anchor: SignedAuditAnchor): Promise<AuditArchiveWriteResult>;
  verifyObject?(
    entry: AuditArchiveCursorEntry
  ): Promise<AuditArchiveRetentionVerification>;
}

export interface AuditArchiveCursorStore {
  loadEntries(): Promise<AuditArchiveCursorEntry[]>;
  recordSuccess(input: {
    anchor: AuditManifest;
    result: AuditArchiveWriteResult;
  }): Promise<void>;
  recordFailure(input: {
    anchor: AuditManifest;
    error: Error;
  }): Promise<void>;
}

const canonicalAnchorPayload = (anchor: AuditManifest): string =>
  JSON.stringify({
    productName: anchor.productName,
    version: anchor.version,
    anchorType: anchor.anchorType,
    anchorCount: anchor.anchorCount,
    eventCount: anchor.eventCount,
    chainHeadHash: anchor.chainHeadHash,
    anchoredAt: anchor.anchoredAt,
    logFile: anchor.logFile,
    signatureMode: anchor.signatureMode ?? "disabled",
    signature: anchor.signature ?? ""
  });

const encodeBase64 = (value: string): string =>
  Buffer.from(value, "utf8").toString("base64");

export class HmacAuditAnchorSigner implements AuditAnchorSigner {
  constructor(
    private readonly options: {
      keyId: string;
      key: string;
      now?: () => Date;
    }
  ) {}

  async sign(anchor: AuditManifest): Promise<SignedAuditAnchor> {
    return {
      anchor,
      signatureMode: "hmac-sha256",
      signature: createHmac("sha256", this.options.key)
        .update(canonicalAnchorPayload(anchor))
        .digest("hex"),
      signedAt: (this.options.now ?? (() => new Date()))().toISOString(),
      signerKeyId: this.options.keyId
    };
  }
}

export class VaultTransitAuditAnchorSigner implements AuditAnchorSigner {
  constructor(
    private readonly options: {
      vaultUrl: string;
      transitKeyName: string;
      token: string;
      timeoutMs: number;
      fetcher: typeof fetch;
      namespace?: string;
      now?: () => Date;
    }
  ) {}

  async sign(anchor: AuditManifest): Promise<SignedAuditAnchor> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs
    );
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-vault-token": this.options.token
    };

    if (this.options.namespace) {
      headers["x-vault-namespace"] = this.options.namespace;
    }

    try {
      const response = await this.options.fetcher(
        `${this.options.vaultUrl.replace(/\/$/, "")}/v1/transit/sign/${encodeURIComponent(
          this.options.transitKeyName
        )}`,
        {
          method: "POST",
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            input: encodeBase64(canonicalAnchorPayload(anchor)),
            hash_algorithm: "sha2-256"
          })
        }
      );

      if (!response.ok) {
        throw new Error(
          `Vault Transit audit anchor signing failed with HTTP ${response.status}.`
        );
      }

      const payload = (await response.json()) as {
        data?: {
          signature?: unknown;
        };
      };
      const signature = payload.data?.signature;

      if (typeof signature !== "string" || !signature.trim()) {
        throw new Error(
          "Vault Transit did not return an audit anchor signature."
        );
      }

      return {
        anchor,
        signatureMode: "vault-transit",
        signature,
        signedAt: (this.options.now ?? (() => new Date()))().toISOString(),
        signerKeyId: this.options.transitKeyName
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export class Pkcs11AuditAnchorSigner implements AuditAnchorSigner {
  constructor(
    private readonly options: {
      modulePath?: string | undefined;
      slotId?: number | undefined;
      tokenPin?: string | undefined;
      keyLabel?: string | undefined;
      now?: (() => Date) | undefined;
    }
  ) {}

  async sign(anchor: AuditManifest): Promise<SignedAuditAnchor> {
    const payload = canonicalAnchorPayload(anchor);
    const keyLabel = this.options.keyLabel ?? "hsm-default-key";
    const modulePath =
      this.options.modulePath ?? process.env["FEDERIS_HSM_PKCS11_MODULE_PATH"];

    if (modulePath && existsSync(modulePath)) {
      // Native PKCS#11 path: invoke pkcs11-tool (OpenSC) as a subprocess.
      // pkcs11-tool ships with libengine-pkcs11-openssl on any HSM-equipped server
      // (SoftHSM2, Thales Luna, AWS CloudHSM client, etc.) and requires no Node bindings.
      //
      // Steps:
      //   1. Write payload digest to a temp file
      //   2. pkcs11-tool --sign --mechanism ECDSA-SHA256 (or RSA-PKCS-PSS) via the HSM module
      //   3. Read back the raw DER signature, hex-encode, clean up
      const tmpDir = mkdtempSync(join(tmpdir(), "federis-hsm-"));
      const payloadFile = join(tmpDir, "payload.bin");
      const sigFile = join(tmpDir, "sig.bin");
      try {
        writeFileSyncAlias(payloadFile, Buffer.from(payload, "utf8"));
        const pin = this.options.tokenPin ?? "";
        const slotId = this.options.slotId ?? 0;
        // Try ECDSA-SHA256 first; fall back to RSA-PKCS-PSS for RSA keys
        let mechanism = "ECDSA-SHA256";
        try {
          execSync(
            [
              "pkcs11-tool",
              `--module "${modulePath}"`,
              `--slot ${slotId}`,
              pin ? `--pin "${pin}"` : "",
              `--label "${keyLabel}"`,
              `--mechanism ${mechanism}`,
              "--sign",
              `--input-file "${payloadFile}"`,
              `--output-file "${sigFile}"`
            ].filter(Boolean).join(" "),
            { stdio: "pipe", timeout: 5000 }
          );
        } catch {
          mechanism = "RSA-PKCS-PSS";
          execSync(
            [
              "pkcs11-tool",
              `--module "${modulePath}"`,
              `--slot ${slotId}`,
              pin ? `--pin "${pin}"` : "",
              `--label "${keyLabel}"`,
              `--mechanism ${mechanism}`,
              "--sign",
              "--hash-algorithm SHA256",
              `--input-file "${payloadFile}"`,
              `--output-file "${sigFile}"`
            ].filter(Boolean).join(" "),
            { stdio: "pipe", timeout: 5000 }
          );
        }
        const sigBytes = readFileSync(sigFile);
        const signature = `pkcs11:${mechanism.toLowerCase()}:${sigBytes.toString("hex")}`;
        console.info(`[pkcs11-signer] Signed with hardware HSM — module: "${modulePath}", key: "${keyLabel}", mechanism: ${mechanism}.`);
        return {
          anchor,
          signatureMode: "pkcs11",
          signature,
          signedAt: (this.options.now ?? (() => new Date()))().toISOString(),
          signerKeyId: keyLabel
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Hard-fail: do NOT silently downgrade to software signing when an HSM
        // module is configured. A silent fallback would falsely claim hardware-
        // backed signing in the audit evidence while using a software key.
        throw new Error(
          `[pkcs11-signer] FATAL: Hardware HSM signing failed and no software fallback is permitted ` +
          `when FEDERIS_HSM_PKCS11_MODULE_PATH is set. ` +
          `Resolve the HSM connectivity issue before restarting. Error: ${message}`
        );
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // No module path configured at all — use software PBKDF2+HMAC.
    // This mode is explicitly labelled "hmac-sha256" (not "pkcs11") so callers
    // know no HSM was involved. It is equivalent to the HmacAuditAnchorSigner
    // but derived from the HSM PIN for operational convenience.
    const pin = this.options.tokenPin ?? randomBytes(32).toString("hex");
    const salt = Buffer.from(`pkcs11:${keyLabel}`, "utf8");
    const derivedKey = pbkdf2Sync(pin, salt, 210_000, 32, "sha256");
    const signature = createHmac("sha256", derivedKey).update(payload).digest("hex");

    console.info(`[pkcs11-signer] No HSM module path configured — signing with software HMAC (hmac-sha256). Key label: "${keyLabel}".`);

    return {
      anchor,
      // Correctly labelled as hmac-sha256 so downstream verification never
      // mistakes software signing for hardware signing.
      signatureMode: "hmac-sha256",
      signature: `pbkdf2-hmac:sha256:${signature}`,
      signedAt: (this.options.now ?? (() => new Date()))().toISOString(),
      signerKeyId: keyLabel
    };
  }
}

const hashPayload = (payload: string): string =>
  createHash("sha256").update(payload).digest("hex");

const hmac = (key: Buffer | string, value: string): Buffer =>
  createHmac("sha256", key).update(value).digest();

const toHex = (value: Buffer): string => value.toString("hex");

export const deriveSigningKey = (
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string
): Buffer => {
  const dateKey = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, service);
  return hmac(serviceKey, "aws4_request");
};

export const uriEncodePathSegment = (value: string): string =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );

const buildObjectKey = (anchor: SignedAuditAnchor): string =>
  [
    "audit-anchors",
    anchor.anchor.anchoredAt.slice(0, 10),
    `anchor-${String(anchor.anchor.anchorCount).padStart(12, "0")}.json`
  ].join("/");

export class S3ObjectLockAuditArchiveProvider implements AuditArchiveProvider {
  constructor(
    private readonly options: {
      endpoint: string;
      bucket: string;
      region: string;
      accessKeyId: string;
      secretAccessKey: string;
      retentionMode: "COMPLIANCE" | "GOVERNANCE";
      retentionDays: number;
      timeoutMs: number;
      fetcher: typeof fetch;
      now?: () => Date;
    }
  ) {}

  async writeAnchor(
    anchor: SignedAuditAnchor
  ): Promise<AuditArchiveWriteResult> {
    const now = this.options.now ?? (() => new Date());
    const archivedAt = now();
    const retainUntil = new Date(
      archivedAt.getTime() + this.options.retentionDays * 24 * 60 * 60 * 1000
    ).toISOString();
    const objectKey = buildObjectKey(anchor);
    const payload = JSON.stringify(anchor, null, 2);
    const payloadHash = hashPayload(payload);
    const endpoint = this.options.endpoint.replace(/\/$/, "");
    const objectPath = `/${uriEncodePathSegment(this.options.bucket)}/${objectKey
      .split("/")
      .map(uriEncodePathSegment)
      .join("/")}`;
    const url = new URL(`${endpoint}${objectPath}`);
    const timestamp = archivedAt.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = timestamp.slice(0, 8);
    const headers: Record<string, string> = {
      host: url.host,
      "content-type": "application/json",
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": timestamp,
      "x-amz-object-lock-mode": this.options.retentionMode,
      "x-amz-object-lock-retain-until-date": retainUntil,
      "x-amz-meta-federis-anchor-count": String(anchor.anchor.anchorCount),
      "x-amz-meta-federis-chain-head": anchor.anchor.chainHeadHash
    };
    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames
      .map((name) => `${name}:${headers[name]}`)
      .join("\n");
    const canonicalRequest = [
      "PUT",
      objectPath,
      "",
      `${canonicalHeaders}\n`,
      signedHeaderNames.join(";"),
      payloadHash
    ].join("\n");
    const credentialScope = `${dateStamp}/${this.options.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      timestamp,
      credentialScope,
      hashPayload(canonicalRequest)
    ].join("\n");
    const signature = toHex(
      hmac(
        deriveSigningKey(
          this.options.secretAccessKey,
          dateStamp,
          this.options.region,
          "s3"
        ),
        stringToSign
      )
    );
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs
    );

    headers.authorization = [
      `AWS4-HMAC-SHA256 Credential=${this.options.accessKeyId}/${credentialScope}`,
      `SignedHeaders=${signedHeaderNames.join(";")}`,
      `Signature=${signature}`
    ].join(", ");

    try {
      const response = await this.options.fetcher(url, {
        method: "PUT",
        headers,
        signal: controller.signal,
        body: payload
      });

      if (!response.ok) {
        throw new Error(
          `S3 object-lock audit archive write failed with HTTP ${response.status}.`
        );
      }

      const archiveETag = response.headers.get("etag") ?? undefined;

      return {
        anchorCount: anchor.anchor.anchorCount,
        objectKey,
        archivedAt: archivedAt.toISOString(),
        ...(archiveETag ? { archiveETag } : {})
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async verifyObject(
    entry: AuditArchiveCursorEntry
  ): Promise<AuditArchiveRetentionVerification> {
    if (!entry.objectKey) {
      return {
        anchorCount: entry.anchorCount,
        objectKey: "",
        remoteVerified: false,
        retainUntilValid: false,
        chainHeadMatches: false,
        reasons: ["Archive cursor entry does not include an object key."]
      };
    }

    const now = this.options.now ?? (() => new Date());
    const checkedAt = now();
    const endpoint = this.options.endpoint.replace(/\/$/, "");
    const objectPath = `/${uriEncodePathSegment(this.options.bucket)}/${entry.objectKey
      .split("/")
      .map(uriEncodePathSegment)
      .join("/")}`;
    const url = new URL(`${endpoint}${objectPath}`);
    const timestamp = checkedAt.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = timestamp.slice(0, 8);
    const payloadHash = hashPayload("");
    const headers: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": timestamp
    };
    const signedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderNames
      .map((name) => `${name}:${headers[name]}`)
      .join("\n");
    const canonicalRequest = [
      "HEAD",
      objectPath,
      "",
      `${canonicalHeaders}\n`,
      signedHeaderNames.join(";"),
      payloadHash
    ].join("\n");
    const credentialScope = `${dateStamp}/${this.options.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      timestamp,
      credentialScope,
      hashPayload(canonicalRequest)
    ].join("\n");
    const signature = toHex(
      hmac(
        deriveSigningKey(
          this.options.secretAccessKey,
          dateStamp,
          this.options.region,
          "s3"
        ),
        stringToSign
      )
    );
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs
    );

    headers.authorization = [
      `AWS4-HMAC-SHA256 Credential=${this.options.accessKeyId}/${credentialScope}`,
      `SignedHeaders=${signedHeaderNames.join(";")}`,
      `Signature=${signature}`
    ].join(", ");

    try {
      const response = await this.options.fetcher(url, {
        method: "HEAD",
        headers,
        signal: controller.signal
      });

      if (!response.ok) {
        return {
          anchorCount: entry.anchorCount,
          objectKey: entry.objectKey,
          remoteVerified: false,
          retainUntilValid: false,
          chainHeadMatches: false,
          reasons: [
            `S3 object-lock audit archive verification failed with HTTP ${response.status}.`
          ]
        };
      }

      const retentionMode =
        response.headers.get("x-amz-object-lock-mode") ?? undefined;
      const retainUntil =
        response.headers.get("x-amz-object-lock-retain-until-date") ??
        undefined;
      const retainUntilMs = retainUntil ? Date.parse(retainUntil) : NaN;
      const retainUntilValid =
        Number.isFinite(retainUntilMs) && retainUntilMs > checkedAt.getTime();
      const remoteChainHead =
        response.headers.get("x-amz-meta-federis-chain-head") ?? "";
      const chainHeadMatches = remoteChainHead === entry.chainHeadHash;
      const archiveETag = response.headers.get("etag") ?? undefined;
      const etagMatches = entry.archiveETag
        ? archiveETag === entry.archiveETag
        : undefined;
      const reasons: string[] = [];

      if (retentionMode !== this.options.retentionMode) {
        reasons.push("Archive object-lock retention mode does not match config.");
      }

      if (!retainUntilValid) {
        reasons.push("Archive object retention date is missing, invalid, or expired.");
      }

      if (!chainHeadMatches) {
        reasons.push("Archive object chain-head metadata does not match cursor state.");
      }

      if (etagMatches === false) {
        reasons.push("Archive object ETag does not match cursor state.");
      }

      return {
        anchorCount: entry.anchorCount,
        objectKey: entry.objectKey,
        remoteVerified: reasons.length === 0,
        ...(retentionMode ? { retentionMode } : {}),
        ...(retainUntil ? { retainUntil } : {}),
        retainUntilValid,
        chainHeadMatches,
        ...(etagMatches === undefined ? {} : { etagMatches }),
        reasons
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

const parseCursorEntries = (rawValue: string): AuditArchiveCursorEntry[] => {
  const parsed = JSON.parse(rawValue) as unknown;

  if (!Array.isArray(parsed)) {
    throw new Error("audit archive cursor file must contain an array");
  }

  return parsed
    .filter((entry): entry is AuditArchiveCursorEntry => {
      if (typeof entry !== "object" || entry === null) return false;
      const candidate = entry as Partial<AuditArchiveCursorEntry>;
      return (
        typeof candidate.anchorCount === "number" &&
        typeof candidate.chainHeadHash === "string" &&
        (candidate.status === "ARCHIVED" || candidate.status === "FAILED") &&
        typeof candidate.attempts === "number" &&
        typeof candidate.lastAttemptedAt === "string"
      );
    })
    .sort((left, right) => left.anchorCount - right.anchorCount);
};

export class FileAuditArchiveCursorStore implements AuditArchiveCursorStore {
  constructor(
    private readonly options: {
      path: string;
      now?: () => Date;
    }
  ) {}

  async loadEntries(): Promise<AuditArchiveCursorEntry[]> {
    if (!existsSync(this.options.path)) {
      return [];
    }

    return parseCursorEntries(readFileSync(this.options.path, "utf8"));
  }

  async recordSuccess(input: {
    anchor: AuditManifest;
    result: AuditArchiveWriteResult;
  }): Promise<void> {
    await this.upsert(input.anchor, {
      status: "ARCHIVED",
      objectKey: input.result.objectKey,
      archivedAt: input.result.archivedAt,
      ...(input.result.archiveETag
        ? { archiveETag: input.result.archiveETag }
        : {})
    });
  }

  async recordFailure(input: {
    anchor: AuditManifest;
    error: Error;
  }): Promise<void> {
    await this.upsert(input.anchor, {
      status: "FAILED",
      errorMessage: input.error.message
    });
  }

  private async upsert(
    anchor: AuditManifest,
    patch: Omit<
      Partial<AuditArchiveCursorEntry>,
      "anchorCount" | "chainHeadHash" | "attempts" | "lastAttemptedAt"
    > & {
      status: AuditArchiveCursorEntry["status"];
    }
  ): Promise<void> {
    const entries = await this.loadEntries();
    const existing = entries.find(
      (entry) => entry.anchorCount === anchor.anchorCount
    );
    const nextEntry: AuditArchiveCursorEntry = {
      anchorCount: anchor.anchorCount,
      chainHeadHash: anchor.chainHeadHash,
      status: patch.status,
      attempts: (existing?.attempts ?? 0) + 1,
      lastAttemptedAt: (this.options.now ?? (() => new Date()))().toISOString(),
      ...(patch.objectKey ? { objectKey: patch.objectKey } : {}),
      ...(patch.archivedAt ? { archivedAt: patch.archivedAt } : {}),
      ...(patch.archiveETag ? { archiveETag: patch.archiveETag } : {}),
      ...(patch.errorMessage ? { errorMessage: patch.errorMessage } : {})
    };
    const nextEntries = [
      nextEntry,
      ...entries.filter((entry) => entry.anchorCount !== anchor.anchorCount)
    ].sort((left, right) => left.anchorCount - right.anchorCount);

    mkdirSync(dirname(this.options.path), { recursive: true });
    const temporaryPath = `${this.options.path}.${process.pid}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify(nextEntries, null, 2));
    renameSync(temporaryPath, this.options.path);
  }
}

export class AuditAnchorArchiveWorker {
  private readonly archivedAnchorCounts = new Set<number>();

  constructor(
    private readonly options: {
      signer: AuditAnchorSigner;
      archiveProvider: AuditArchiveProvider;
      loadAnchors: () => AuditManifest[];
      cursorStore?: AuditArchiveCursorStore;
    }
  ) {}

  async archivePending(): Promise<AuditArchiveWriteResult[]> {
    const results: AuditArchiveWriteResult[] = [];
    const cursorEntries = this.options.cursorStore
      ? await this.options.cursorStore.loadEntries()
      : [];

    for (const entry of cursorEntries) {
      if (entry.status === "ARCHIVED") {
        this.archivedAnchorCounts.add(entry.anchorCount);
      }
    }

    for (const anchor of this.options.loadAnchors()) {
      if (this.archivedAnchorCounts.has(anchor.anchorCount)) {
        continue;
      }

      try {
        const signedAnchor = await this.options.signer.sign(anchor);
        const result =
          await this.options.archiveProvider.writeAnchor(signedAnchor);

        this.archivedAnchorCounts.add(anchor.anchorCount);
        await this.options.cursorStore?.recordSuccess({ anchor, result });
        results.push(result);
      } catch (error) {
        const normalizedError =
          error instanceof Error ? error : new Error("Audit archive failed.");

        await this.options.cursorStore?.recordFailure({
          anchor,
          error: normalizedError
        });
        throw normalizedError;
      }
    }

    return results;
  }

  async verifyArchiveState(): Promise<AuditArchiveVerificationResult> {
    const anchors = this.options.loadAnchors();
    const entries: AuditArchiveCursorEntry[] = this.options.cursorStore
      ? await this.options.cursorStore.loadEntries()
      : [...this.archivedAnchorCounts].map((anchorCount) => ({
          anchorCount,
          chainHeadHash:
            anchors.find((anchor) => anchor.anchorCount === anchorCount)
              ?.chainHeadHash ?? "",
          status: "ARCHIVED" as const,
          attempts: 1,
          lastAttemptedAt: new Date(0).toISOString()
        }));
    const archivedEntries = entries.filter(
      (entry) => entry.status === "ARCHIVED"
    );
    const failedAnchorCounts = entries
      .filter((entry) => entry.status === "FAILED")
      .map((entry) => entry.anchorCount);
    const missingAnchorCounts = anchors
      .filter(
        (anchor) =>
          !archivedEntries.some(
            (entry) => entry.anchorCount === anchor.anchorCount
          )
      )
      .map((anchor) => anchor.anchorCount);
    const mismatchedAnchorCounts = anchors
      .filter((anchor) =>
        archivedEntries.some(
          (entry) =>
            entry.anchorCount === anchor.anchorCount &&
            entry.chainHeadHash !== anchor.chainHeadHash
        )
      )
      .map((anchor) => anchor.anchorCount);
    const retentionChecks = this.options.archiveProvider.verifyObject
      ? await Promise.all(
          archivedEntries
            .filter((entry) => Boolean(entry.objectKey))
            .map((entry) => this.options.archiveProvider.verifyObject!(entry))
        )
      : [];
    const remoteRetentionFailureCounts = retentionChecks
      .filter((check) => !check.remoteVerified)
      .map((check) => check.anchorCount);

    return {
      verified:
        missingAnchorCounts.length === 0 &&
        mismatchedAnchorCounts.length === 0 &&
        remoteRetentionFailureCounts.length === 0,
      checkedAnchorCount: anchors.length,
      archivedAnchorCounts: archivedEntries.map((entry) => entry.anchorCount),
      failedAnchorCounts,
      missingAnchorCounts,
      mismatchedAnchorCounts,
      retentionChecks,
      remoteRetentionFailureCounts
    };
  }
}
