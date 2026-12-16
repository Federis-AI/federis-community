import type {
  AuditEvent,
  AuditEventFilters,
  AuditVaultPosture
} from "@federis/contracts";
import { createHash, createHmac } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
  writeFileSync
} from "node:fs";
import { execSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";

import { constants as fsConstants } from "node:fs";
import type { AuditVault } from "../domain/ports.js";

// ── OS-level append-only enforcement ────────────────────────────────────────
// On Linux, `chattr +a` sets the kernel append-only flag on the inode so that
// even root cannot truncate or overwrite the file — only O_APPEND writes are
// permitted by the kernel. This is true WORM at the filesystem layer.
// On macOS / Windows this silently no-ops; the hash chain still detects tampering.
function enforceAppendOnly(filePath: string): void {
  try {
    execSync(`chattr +a "${filePath}" 2>/dev/null`, { stdio: "ignore", timeout: 3_000 });
  } catch {
    // Not Linux or insufficient privilege — no-op.
  }
}

// Write using O_APPEND | O_WRONLY at the fd level, not just application convention.
// O_APPEND is atomic at the kernel level: even with multiple writers, each write
// goes to the end without a seek race.
function appendLineToLog(filePath: string, line: string): void {
  const { O_WRONLY, O_APPEND, O_CREAT } = fsConstants;
  try {
    const fd = openSync(filePath, O_WRONLY | O_APPEND | O_CREAT, 0o640);
    try {
      writeSync(fd, Buffer.from(line, "utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    // Fallback if the fd approach is unavailable (e.g. restricted env)
    appendFileSync(filePath, line, "utf8");
  }
}

type AuditVaultVerification = {
  verified: boolean;
  chainHeadHash: string;
  eventCount: number;
};

export type AuditManifest = {
  productName: "Federis AI";
  version: 1;
  anchorType: "manifest";
  anchorCount: number;
  eventCount: number;
  chainHeadHash: string;
  anchoredAt: string;
  logFile: string;
  signatureMode?: "hmac-sha256";
  signature?: string;
};

type AuditAnchorSigning =
  | {
      mode: "hmac-sha256";
      key: string;
    }
  | undefined;

type AuditAnchorMirror =
  | {
      mode: "file";
      path: string;
    }
  | undefined;

const GENESIS_HASH = "GENESIS";

const manifestMatches = (left: AuditManifest, right: AuditManifest): boolean =>
  left.productName === right.productName &&
  left.version === right.version &&
  left.anchorType === right.anchorType &&
  left.anchorCount === right.anchorCount &&
  left.eventCount === right.eventCount &&
  left.chainHeadHash === right.chainHeadHash &&
  left.anchoredAt === right.anchoredAt &&
  left.logFile === right.logFile &&
  (left.signatureMode ?? "disabled") === (right.signatureMode ?? "disabled") &&
  (left.signature ?? "") === (right.signature ?? "");

const computeEventHash = (
  event: Omit<AuditEvent, "integrity">,
  previousHash: string
): string =>
  createHash("sha256")
    .update(
      JSON.stringify({
        id: event.id,
        requestId: event.requestId,
        traceId: event.traceId,
        sequence: event.sequence,
        type: event.type,
        actorUserId: event.actorUserId,
        occurredAt: event.occurredAt,
        summary: event.summary,
        detail: event.detail,
        workloadSpiffeId: event.workloadSpiffeId ?? null,
        identityIssuer: event.identityIssuer ?? null,
        previousHash
      })
    )
    .digest("hex");

const sealEvent = (
  event: Omit<AuditEvent, "integrity">,
  previousHash: string
): AuditEvent => ({
  ...structuredClone(event),
  integrity: {
    algorithm: "sha256",
    previousHash,
    eventHash: computeEventHash(event, previousHash)
  }
});

const cloneEvent = (event: AuditEvent): AuditEvent => structuredClone(event);

const matchesFilters = (
  event: AuditEvent,
  filters: AuditEventFilters
): boolean => {
  if (filters.requestId && event.requestId !== filters.requestId) {
    return false;
  }

  if (filters.traceId && event.traceId !== filters.traceId) {
    return false;
  }

  if (filters.userId && event.actorUserId !== filters.userId) {
    return false;
  }

  if (filters.tenantId && event.tenantId !== filters.tenantId) {
    return false;
  }

  if (filters.eventType && event.type !== filters.eventType) {
    return false;
  }

  if (filters.from && Date.parse(event.occurredAt) < Date.parse(filters.from)) {
    return false;
  }

  if (filters.to && Date.parse(event.occurredAt) > Date.parse(filters.to)) {
    return false;
  }

  if (filters.actorContains && !event.actorUserId.toLowerCase().includes(filters.actorContains.toLowerCase())) {
    return false;
  }

  if (filters.policyOutcome) {
    // Two shapes carry a policy outcome: "policy_evaluated" /
    // "final_policy_evaluated" events store the PolicyDecision directly as
    // `detail` (so the outcome is at `detail.outcome`), while composite
    // "request_denied" events nest it at `detail.policyDecision.outcome`
    // alongside sovereigntyDecision/approvalDecision/tokenBudgetDecision.
    const direct = event.detail;
    const nested = event.detail.policyDecision;

    const directOutcome =
      typeof direct === "object" && direct !== null && "outcome" in direct
        ? (direct as { outcome?: unknown }).outcome
        : undefined;
    const nestedOutcome =
      typeof nested === "object" && nested !== null && "outcome" in nested
        ? (nested as { outcome?: unknown }).outcome
        : undefined;

    if (directOutcome !== filters.policyOutcome && nestedOutcome !== filters.policyOutcome) {
      return false;
    }
  }

  if (filters.region) {
    const detail = event.detail;
    const sovereigntyDecision = detail.sovereigntyDecision;
    const requestContext = detail.requestContext;
    const retrieval = detail.retrieval;

    const regionMatches =
      (typeof sovereigntyDecision === "object" &&
        sovereigntyDecision !== null &&
        "enforcedRegion" in sovereigntyDecision &&
        sovereigntyDecision.enforcedRegion === filters.region) ||
      (typeof requestContext === "object" &&
        requestContext !== null &&
        "targetRegion" in requestContext &&
        requestContext.targetRegion === filters.region) ||
      (typeof retrieval === "object" &&
        retrieval !== null &&
        "searchedRegions" in retrieval &&
        Array.isArray(retrieval.searchedRegions) &&
        retrieval.searchedRegions.includes(filters.region));

    if (!regionMatches) {
      return false;
    }
  }

  if (filters.interventionType) {
    const detail = event.detail;
    const guardrail = detail.guardrail;
    const preProcessing = detail.preProcessing;
    // "guardrail_decided" events store the full GuardrailDecision directly
    // as `detail` (pre/postProcessing.interventions at the top level of
    // detail), while some composite events nest it under `detail.guardrail`.
    const postProcessing = detail.postProcessing;
    const interventions = [
      ...(typeof guardrail === "object" &&
      guardrail !== null &&
      "preProcessing" in guardrail &&
      typeof guardrail.preProcessing === "object" &&
      guardrail.preProcessing !== null &&
      "interventions" in guardrail.preProcessing &&
      Array.isArray(guardrail.preProcessing.interventions)
        ? guardrail.preProcessing.interventions
        : []),
      ...(typeof guardrail === "object" &&
      guardrail !== null &&
      "postProcessing" in guardrail &&
      typeof guardrail.postProcessing === "object" &&
      guardrail.postProcessing !== null &&
      "interventions" in guardrail.postProcessing &&
      Array.isArray(guardrail.postProcessing.interventions)
        ? guardrail.postProcessing.interventions
        : []),
      ...(typeof preProcessing === "object" &&
      preProcessing !== null &&
      "interventions" in preProcessing &&
      Array.isArray(preProcessing.interventions)
        ? preProcessing.interventions
        : []),
      ...(typeof postProcessing === "object" &&
      postProcessing !== null &&
      "interventions" in postProcessing &&
      Array.isArray(postProcessing.interventions)
        ? postProcessing.interventions
        : [])
    ];

    return interventions.some(
      (intervention) =>
        typeof intervention === "object" &&
        intervention !== null &&
        "type" in intervention &&
        intervention.type === filters.interventionType
    );
  }

  return true;
};

const verifyAuditChain = (
  events: readonly AuditEvent[]
): AuditVaultVerification => {
  let previousHash = GENESIS_HASH;

  for (const event of events) {
    const expectedHash = computeEventHash(
      {
        id: event.id,
        requestId: event.requestId,
        traceId: event.traceId,
        sequence: event.sequence,
        type: event.type,
        actorUserId: event.actorUserId,
        occurredAt: event.occurredAt,
        summary: event.summary,
        detail: event.detail,
        workloadSpiffeId: event.workloadSpiffeId,
        identityIssuer: event.identityIssuer
      },
      previousHash
    );

    if (
      event.integrity.previousHash !== previousHash ||
      event.integrity.eventHash !== expectedHash
    ) {
      return {
        verified: false,
        chainHeadHash: events.at(-1)?.integrity.eventHash ?? GENESIS_HASH,
        eventCount: events.length
      };
    }

    previousHash = event.integrity.eventHash;
  }

  return {
    verified: true,
    chainHeadHash: previousHash,
    eventCount: events.length
  };
};

export class InMemoryAuditVault implements AuditVault {
  protected readonly events: AuditEvent[] = [];

  append(event: Omit<AuditEvent, "integrity">): AuditEvent {
    const sealedEvent = sealEvent(
      { ...event, sequence: event.sequence > 0 ? event.sequence : this.events.length + 1 },
      this.events.at(-1)?.integrity.eventHash ?? GENESIS_HASH
    );

    this.events.push(sealedEvent);
    return cloneEvent(sealedEvent);
  }

  listAll(): AuditEvent[] {
    return this.events.map(cloneEvent);
  }

  listByRequestId(requestId: string): AuditEvent[] {
    return this.listFiltered({ requestId });
  }

  listFiltered(filters: AuditEventFilters): AuditEvent[] {
    return this.events
      .filter((event) => matchesFilters(event, filters))
      .map(cloneEvent);
  }

  describePosture(): AuditVaultPosture {
    return {
      mode: "memory",
      durable: false,
      appendOnly: true,
      anchored: false,
      anchorType: "none",
      signatureMode: "disabled",
      signed: false,
      mirrorMode: "disabled",
      mirrored: false,
      mirroredAnchorCount: 0,
      anchorCount: 0
    };
  }

  verifyIntegrity(events = this.events): AuditVaultVerification {
    return verifyAuditChain(events);
  }

  listAnchors(): AuditManifest[] {
    return [];
  }
}

export class FileSystemAuditVault implements AuditVault {
  private readonly events: AuditEvent[];
  private readonly directory: string;
  private readonly logPath: string;
  private readonly manifestPath: string;
  private readonly anchorInterval: number;
  private readonly allowUnsignedManifestMigration: boolean;
  private readonly signing: AuditAnchorSigning;
  private readonly mirror: AuditAnchorMirror;
  private mirroredAnchorCount = 0;
  private anchorCount = 0;
  private lastAnchorAt: string | undefined;

  constructor(options: {
    directory: string;
    anchorInterval?: number;
    signing?: AuditAnchorSigning;
    mirror?: AuditAnchorMirror;
    allowUnsignedManifestMigration?: boolean;
    now?: () => Date;
  }) {
    this.directory = resolve(options.directory);
    this.logPath = join(this.directory, "audit-log.ndjson");
    this.manifestPath = join(this.directory, "chain-manifest.json");
    this.anchorInterval = Math.max(1, options.anchorInterval ?? 1);
    this.allowUnsignedManifestMigration =
      options.allowUnsignedManifestMigration ?? false;
    this.signing = options.signing;
    this.mirror = options.mirror;
    this.now = options.now ?? (() => new Date());

    mkdirSync(this.directory, { recursive: true });

    // Ensure log file exists before applying kernel append-only flag
    if (!existsSync(this.logPath)) {
      writeFileSync(this.logPath, "", { mode: 0o640 });
    }
    // Attempt OS-level kernel append-only enforcement (Linux: chattr +a)
    enforceAppendOnly(this.logPath);

    this.events = this.loadEvents();

    const integrity = verifyAuditChain(this.events);

    if (!integrity.verified) {
      throw new Error(
        "Federis AI startup validation failed: persisted audit vault integrity verification failed."
      );
    }

    const manifest = this.loadManifest(integrity);
    this.loadMirrorState(manifest);
  }

  private readonly now: () => Date;

  append(event: Omit<AuditEvent, "integrity">): AuditEvent {
    const sealedEvent = sealEvent(
      { ...event, sequence: event.sequence > 0 ? event.sequence : this.events.length + 1 },
      this.events.at(-1)?.integrity.eventHash ?? GENESIS_HASH
    );

    appendLineToLog(this.logPath, `${JSON.stringify(sealedEvent)}\n`);
    this.events.push(sealedEvent);

    if (
      this.events.length === 1 ||
      this.events.length % this.anchorInterval === 0
    ) {
      this.writeManifest();
    }

    return cloneEvent(sealedEvent);
  }

  listAll(): AuditEvent[] {
    return this.events.map(cloneEvent);
  }

  listByRequestId(requestId: string): AuditEvent[] {
    return this.listFiltered({ requestId });
  }

  listFiltered(filters: AuditEventFilters): AuditEvent[] {
    return this.events
      .filter((event) => matchesFilters(event, filters))
      .map(cloneEvent);
  }

  describePosture(): AuditVaultPosture {
    return {
      mode: "filesystem",
      durable: true,
      appendOnly: true,
      anchored: this.anchorCount > 0,
      anchorType: "manifest",
      signatureMode: this.signing?.mode ?? "disabled",
      signed: this.signing ? this.anchorCount > 0 : false,
      mirrorMode: this.mirror?.mode ?? "disabled",
      mirrored: this.mirroredAnchorCount > 0,
      mirroredAnchorCount: this.mirroredAnchorCount,
      anchorCount: this.anchorCount,
      storagePath: this.directory,
      ...(this.mirror ? { mirrorPath: resolve(this.mirror.path) } : {}),
      ...(this.lastAnchorAt ? { lastAnchorAt: this.lastAnchorAt } : {})
    };
  }

  verifyIntegrity(events = this.events): AuditVaultVerification {
    return verifyAuditChain(events);
  }

  listAnchors(): AuditManifest[] {
    if (!existsSync(this.manifestPath) || this.anchorCount === 0) {
      return [];
    }

    if (this.mirror?.mode === "file" && existsSync(resolve(this.mirror.path))) {
      const raw = readFileSync(resolve(this.mirror.path), "utf8").trim();
      return raw
        ? raw
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as AuditManifest)
        : [];
    }

    return [
      JSON.parse(readFileSync(this.manifestPath, "utf8")) as AuditManifest
    ];
  }

  private loadEvents(): AuditEvent[] {
    if (!existsSync(this.logPath)) {
      return [];
    }

    const raw = readFileSync(this.logPath, "utf8").trim();

    if (!raw) {
      return [];
    }

    return raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AuditEvent);
  }

  private loadManifest(
    integrity: AuditVaultVerification
  ): AuditManifest | undefined {
    if (!existsSync(this.manifestPath)) {
      if (this.events.length > 0) {
        return this.writeManifest();
      }
      return undefined;
    }

    const manifest = JSON.parse(
      readFileSync(this.manifestPath, "utf8")
    ) as AuditManifest;

    if (manifest.chainHeadHash !== integrity.chainHeadHash) {
      throw new Error(
        "Federis AI startup validation failed: audit manifest head hash does not match the persisted audit chain."
      );
    }

    if (manifest.eventCount !== integrity.eventCount) {
      throw new Error(
        "Federis AI startup validation failed: audit manifest event count does not match the persisted audit chain."
      );
    }

    if (this.signing) {
      const unsignedManifest =
        !manifest.signatureMode && !manifest.signature;

      if (unsignedManifest) {
        if (!this.allowUnsignedManifestMigration) {
          throw new Error(
            "Federis AI startup validation failed: audit manifest is unsigned while signing is configured. " +
              "Use the guarded unsigned-manifest migration only after independently backing up and verifying the audit chain."
          );
        }

        if (this.mirror) {
          throw new Error(
            "Federis AI startup validation failed: unsigned audit manifest migration cannot run while an anchor mirror is configured."
          );
        }

        const preservedManifestPath = join(
          this.directory,
          "chain-manifest.pre-signing.json"
        );
        if (existsSync(preservedManifestPath)) {
          const preservedManifest = JSON.parse(
            readFileSync(preservedManifestPath, "utf8")
          ) as AuditManifest;
          if (!manifestMatches(preservedManifest, manifest)) {
            throw new Error(
              "Federis AI startup validation failed: the preserved pre-signing manifest does not match the unsigned manifest selected for migration."
            );
          }
        } else {
          const nextPreservedManifestPath = `${preservedManifestPath}.next`;
          writeFileSync(
            nextPreservedManifestPath,
            JSON.stringify(manifest, null, 2),
            { encoding: "utf8", mode: 0o440, flag: "wx" }
          );
          renameSync(nextPreservedManifestPath, preservedManifestPath);
        }

        this.anchorCount = manifest.anchorCount;
        this.lastAnchorAt = manifest.anchoredAt;
        return this.writeManifest();
      }

      if (
        manifest.signatureMode !== this.signing.mode ||
        !manifest.signature ||
        manifest.signature !== this.signManifest(manifest)
      ) {
        throw new Error(
          "Federis AI startup validation failed: audit manifest signature does not match the configured signing key."
        );
      }
    }

    this.anchorCount = manifest.anchorCount;
    this.lastAnchorAt = manifest.anchoredAt;
    return manifest;
  }

  private writeManifest(): AuditManifest {
    const verification = this.verifyIntegrity();
    const nextAnchorCount = this.anchorCount + 1;
    const anchoredAt = this.now().toISOString();
    const manifest: AuditManifest = {
      productName: "Federis AI",
      version: 1,
      anchorType: "manifest",
      anchorCount: nextAnchorCount,
      eventCount: verification.eventCount,
      chainHeadHash: verification.chainHeadHash,
      anchoredAt,
      logFile: basename(this.logPath)
    };

    if (this.signing) {
      manifest.signatureMode = this.signing.mode;
      manifest.signature = this.signManifest(manifest);
    }

    const nextManifestPath = `${this.manifestPath}.next`;

    writeFileSync(nextManifestPath, JSON.stringify(manifest, null, 2), "utf8");
    renameSync(nextManifestPath, this.manifestPath);
    this.publishMirror(manifest);

    this.anchorCount = nextAnchorCount;
    this.lastAnchorAt = anchoredAt;
    return manifest;
  }

  private loadMirrorState(manifest: AuditManifest | undefined): void {
    if (!this.mirror || this.mirror.mode !== "file") {
      return;
    }

    const mirrorPath = resolve(this.mirror.path);

    if (!existsSync(mirrorPath)) {
      if (manifest && manifest.anchorCount > 0) {
        throw new Error(
          "Federis AI startup validation failed: audit anchor mirror file is missing for a mirrored audit configuration."
        );
      }
      return;
    }

    const raw = readFileSync(mirrorPath, "utf8").trim();

    if (!raw) {
      if (manifest && manifest.anchorCount > 0) {
        throw new Error(
          "Federis AI startup validation failed: audit anchor mirror is empty while manifest anchors exist."
        );
      }
      return;
    }

    const mirrorManifests = raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AuditManifest);

    if (!manifest) {
      throw new Error(
        "Federis AI startup validation failed: audit anchor mirror contains records without a primary manifest."
      );
    }

    if (mirrorManifests.length !== manifest.anchorCount) {
      throw new Error(
        "Federis AI startup validation failed: audit anchor mirror count does not match the primary manifest."
      );
    }

    for (const [index, mirrorManifest] of mirrorManifests.entries()) {
      if (mirrorManifest.anchorCount !== index + 1) {
        throw new Error(
          "Federis AI startup validation failed: audit anchor mirror sequence is not append-only."
        );
      }

      if (this.signing) {
        if (
          mirrorManifest.signatureMode !== this.signing.mode ||
          !mirrorManifest.signature ||
          mirrorManifest.signature !== this.signManifest(mirrorManifest)
        ) {
          throw new Error(
            "Federis AI startup validation failed: audit anchor mirror signature does not match the configured signing key."
          );
        }
      }
    }

    const latestMirrorManifest = mirrorManifests.at(-1);

    if (
      !latestMirrorManifest ||
      !manifestMatches(latestMirrorManifest, manifest)
    ) {
      throw new Error(
        "Federis AI startup validation failed: audit anchor mirror head does not match the primary manifest."
      );
    }

    this.mirroredAnchorCount = mirrorManifests.length;
  }

  private publishMirror(manifest: AuditManifest): void {
    if (!this.mirror || this.mirror.mode !== "file") {
      return;
    }

    const mirrorPath = resolve(this.mirror.path);
    mkdirSync(dirname(mirrorPath), { recursive: true });
    appendFileSync(mirrorPath, `${JSON.stringify(manifest)}\n`, "utf8");
    this.mirroredAnchorCount += 1;
  }

  private signManifest(manifest: AuditManifest): string {
    if (!this.signing || this.signing.mode !== "hmac-sha256") {
      throw new Error("Audit manifest signing is not configured.");
    }

    const payload = JSON.stringify({
      productName: manifest.productName,
      version: manifest.version,
      anchorType: manifest.anchorType,
      anchorCount: manifest.anchorCount,
      eventCount: manifest.eventCount,
      chainHeadHash: manifest.chainHeadHash,
      anchoredAt: manifest.anchoredAt,
      logFile: manifest.logFile,
      signatureMode: manifest.signatureMode ?? this.signing.mode
    });

    return createHmac("sha256", this.signing.key).update(payload).digest("hex");
  }
}
