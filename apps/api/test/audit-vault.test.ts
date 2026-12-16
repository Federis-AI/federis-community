import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  FileSystemAuditVault,
  InMemoryAuditVault
} from "../src/infrastructure/audit-vault.js";

const appendEvent = (
  vault: InMemoryAuditVault | FileSystemAuditVault,
  input: {
    id: string;
    requestId: string;
    traceId: string;
    sequence: number;
    type: "request_received" | "response_delivered";
    summary: string;
  }
) =>
  vault.append({
    ...input,
    actorUserId: "analyst_l2_india",
    occurredAt: "2026-04-22T00:00:00.000Z",
    detail: {}
  });

describe("InMemoryAuditVault", () => {
  it("seals appended events into a tamper-evident hash chain", () => {
    const vault = new InMemoryAuditVault();

    const first = appendEvent(vault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });
    const second = appendEvent(vault, {
      id: "audit_2",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 2,
      type: "response_delivered",
      summary: "Response delivered"
    });

    expect(first.integrity.previousHash).toBe("GENESIS");
    expect(second.integrity.previousHash).toBe(first.integrity.eventHash);
    expect(vault.verifyIntegrity().verified).toBe(true);
  });

  it("preserves append order across multiple requests instead of sorting by per-request sequence", () => {
    const vault = new InMemoryAuditVault();

    appendEvent(vault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request one accepted"
    });
    appendEvent(vault, {
      id: "audit_2",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 2,
      type: "response_delivered",
      summary: "Request one answered"
    });
    appendEvent(vault, {
      id: "audit_3",
      requestId: "req_2",
      traceId: "trace_2",
      sequence: 1,
      type: "request_received",
      summary: "Request two accepted"
    });

    expect(vault.listAll().map((event) => event.id)).toEqual([
      "audit_1",
      "audit_2",
      "audit_3"
    ]);
    expect(vault.verifyIntegrity().verified).toBe(true);
  });

  it("detects integrity violations when an audit event is tampered with", () => {
    const vault = new InMemoryAuditVault();

    appendEvent(vault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });

    const events = vault.listAll();
    const original = events[0]!;
    events[0] = {
      ...original,
      summary: "Tampered summary"
    };

    expect(vault.verifyIntegrity(events).verified).toBe(false);
  });
});

describe("FileSystemAuditVault", () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("persists audit events and manifest anchors across restarts", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);

    const firstVault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1
    });

    const first = appendEvent(firstVault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });
    const second = appendEvent(firstVault, {
      id: "audit_2",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 2,
      type: "response_delivered",
      summary: "Response delivered"
    });

    expect(second.integrity.previousHash).toBe(first.integrity.eventHash);
    expect(firstVault.describePosture().anchored).toBe(true);

    const restartedVault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1
    });

    expect(restartedVault.listAll().map((event) => event.id)).toEqual([
      "audit_1",
      "audit_2"
    ]);
    expect(restartedVault.verifyIntegrity().verified).toBe(true);
    expect(restartedVault.describePosture()).toMatchObject({
      mode: "filesystem",
      durable: true,
      anchored: true,
      anchorType: "manifest",
      signatureMode: "disabled",
      signed: false
    });
  });

  it("signs and validates anchored manifests when HMAC mode is enabled", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);

    const firstVault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1,
      signing: {
        mode: "hmac-sha256",
        key: "test-anchor-key"
      }
    });

    appendEvent(firstVault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });

    const restartedVault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1,
      signing: {
        mode: "hmac-sha256",
        key: "test-anchor-key"
      }
    });

    expect(restartedVault.describePosture()).toMatchObject({
      signatureMode: "hmac-sha256",
      signed: true,
      anchored: true
    });
  });

  it("preserves and transitions a verified unsigned manifest to a signed anchor only when explicitly allowed", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);

    const unsignedVault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1
    });
    appendEvent(unsignedVault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });

    const unsignedManifest = readFileSync(
      join(directory, "chain-manifest.json"),
      "utf8"
    );

    expect(
      () =>
        new FileSystemAuditVault({
          directory,
          signing: { mode: "hmac-sha256", key: "migration-key" }
        })
    ).toThrow(/audit manifest is unsigned while signing is configured/);

    const migratedVault = new FileSystemAuditVault({
      directory,
      signing: { mode: "hmac-sha256", key: "migration-key" },
      allowUnsignedManifestMigration: true
    });

    expect(
      readFileSync(join(directory, "chain-manifest.pre-signing.json"), "utf8")
    ).toBe(unsignedManifest);
    expect(migratedVault.describePosture()).toMatchObject({
      signatureMode: "hmac-sha256",
      signed: true,
      anchorCount: 2
    });

    expect(
      () =>
        new FileSystemAuditVault({
          directory,
          signing: { mode: "hmac-sha256", key: "migration-key" }
        })
    ).not.toThrow();
  });

  it("never treats a bad existing signature as an unsigned-manifest migration", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);

    const vault = new FileSystemAuditVault({
      directory,
      signing: { mode: "hmac-sha256", key: "correct-key" }
    });
    appendEvent(vault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });

    expect(
      () =>
        new FileSystemAuditVault({
          directory,
          signing: { mode: "hmac-sha256", key: "wrong-key" },
          allowUnsignedManifestMigration: true
        })
    ).toThrow(/audit manifest signature does not match/);
  });

  it("mirrors signed anchors to a secondary append-only file sink", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    const mirrorPath = join(directory, "mirror", "audit-anchor-mirror.ndjson");
    directories.push(directory);

    const vault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1,
      signing: {
        mode: "hmac-sha256",
        key: "test-anchor-key"
      },
      mirror: {
        mode: "file",
        path: mirrorPath
      }
    });

    appendEvent(vault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });

    const mirrorLines = readFileSync(mirrorPath, "utf8").trim().split("\n");

    expect(mirrorLines).toHaveLength(1);
    expect(vault.describePosture()).toMatchObject({
      mirrorMode: "file",
      mirrored: true,
      mirroredAnchorCount: 1
    });
  });

  it("fails startup when the mirrored anchor log diverges from the primary manifest", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    const mirrorPath = join(directory, "mirror", "audit-anchor-mirror.ndjson");
    directories.push(directory);

    const vault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1,
      signing: {
        mode: "hmac-sha256",
        key: "test-anchor-key"
      },
      mirror: {
        mode: "file",
        path: mirrorPath
      }
    });

    appendEvent(vault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });

    writeFileSync(
      mirrorPath,
      `${JSON.stringify({
        productName: "Federis AI",
        version: 1,
        anchorType: "manifest",
        anchorCount: 1,
        eventCount: 1,
        chainHeadHash: "tampered",
        anchoredAt: "2026-04-22T00:00:00.000Z",
        logFile: "audit-log.ndjson",
        signatureMode: "hmac-sha256",
        signature: "bad-signature"
      })}\n`,
      "utf8"
    );

    expect(
      () =>
        new FileSystemAuditVault({
          directory,
          anchorInterval: 1,
          signing: {
            mode: "hmac-sha256",
            key: "test-anchor-key"
          },
          mirror: {
            mode: "file",
            path: mirrorPath
          }
        })
    ).toThrow(
      /audit anchor mirror signature does not match|audit anchor mirror head does not match/
    );
  });

  it("fails startup when the persisted manifest does not match the audit chain", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);

    const vault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1
    });

    appendEvent(vault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });

    writeFileSync(
      join(directory, "chain-manifest.json"),
      JSON.stringify({
        productName: "Federis AI",
        version: 1,
        anchorType: "manifest",
        anchorCount: 1,
        eventCount: 999,
        chainHeadHash: "tampered",
        anchoredAt: "2026-04-22T00:00:00.000Z",
        logFile: "audit-log.ndjson"
      }),
      "utf8"
    );

    expect(() => new FileSystemAuditVault({ directory })).toThrow(
      /audit manifest head hash does not match/
    );
  });

  it("writes append-only newline-delimited audit records", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);

    const vault = new FileSystemAuditVault({
      directory,
      anchorInterval: 2
    });

    appendEvent(vault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });
    appendEvent(vault, {
      id: "audit_2",
      requestId: "req_2",
      traceId: "trace_2",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });

    const lines = readFileSync(join(directory, "audit-log.ndjson"), "utf8")
      .trim()
      .split("\n");

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).id).toBe("audit_1");
    expect(JSON.parse(lines[1]!).id).toBe("audit_2");
  });

  it("fails startup when the persisted manifest signature does not match the configured key", () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);

    const vault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1,
      signing: {
        mode: "hmac-sha256",
        key: "test-anchor-key"
      }
    });

    appendEvent(vault, {
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_received",
      summary: "Request accepted"
    });

    expect(
      () =>
        new FileSystemAuditVault({
          directory,
          signing: {
            mode: "hmac-sha256",
            key: "different-key"
          }
        })
    ).toThrow(/audit manifest signature does not match/);
  });
});

describe("InMemoryAuditVault — listFiltered", () => {
  it("matches policyOutcome for a plain policy_evaluated event (detail.outcome)", () => {
    const vault = new InMemoryAuditVault();
    vault.append({
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "policy_evaluated",
      actorUserId: "analyst_l2_india",
      occurredAt: "2026-04-22T00:00:00.000Z",
      summary: "Policy outcome: DENY",
      detail: { outcome: "DENY", reasons: ["Cross-region retrieval blocked."] }
    });

    expect(vault.listFiltered({ policyOutcome: "DENY" })).toHaveLength(1);
    expect(vault.listFiltered({ policyOutcome: "ALLOW" })).toHaveLength(0);
  });

  it("matches policyOutcome for a composite request_denied event (detail.policyDecision.outcome)", () => {
    const vault = new InMemoryAuditVault();
    vault.append({
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "request_denied",
      actorUserId: "analyst_l2_india",
      occurredAt: "2026-04-22T00:00:00.000Z",
      summary: "Request denied before retrieval",
      detail: {
        policyDecision: { outcome: "DENY", reasons: ["Workspace entitlement failed."] },
        sovereigntyDecision: { outcome: "ALLOW" }
      }
    });

    expect(vault.listFiltered({ policyOutcome: "DENY" })).toHaveLength(1);
  });

  it("matches interventionType for a plain guardrail_decided event (detail.preProcessing / detail.postProcessing)", () => {
    const vault = new InMemoryAuditVault();
    vault.append({
      id: "audit_1",
      requestId: "req_1",
      traceId: "trace_1",
      sequence: 1,
      type: "guardrail_decided",
      actorUserId: "analyst_l2_india",
      occurredAt: "2026-04-22T00:00:00.000Z",
      summary: "Guardrail action: REDACT",
      detail: {
        action: "REDACT",
        reasons: ["PII detected"],
        preProcessing: { interventions: [{ phase: "PRE", type: "PII_MASK", summary: "Masked account number" }] },
        postProcessing: { interventions: [{ phase: "POST", type: "TONE_ADJUST", summary: "Softened claim" }] }
      }
    });

    expect(vault.listFiltered({ interventionType: "PII_MASK" })).toHaveLength(1);
    expect(vault.listFiltered({ interventionType: "TONE_ADJUST" })).toHaveLength(1);
    expect(vault.listFiltered({ interventionType: "NOT_PRESENT" })).toHaveLength(0);
  });
});
