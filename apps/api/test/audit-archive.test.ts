import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AuditAnchorArchiveWorker,
  FileAuditArchiveCursorStore,
  S3ObjectLockAuditArchiveProvider,
  VaultTransitAuditAnchorSigner
} from "../src/infrastructure/audit-archive.js";
import { FileSystemAuditVault } from "../src/infrastructure/audit-vault.js";

const appendAuditAnchor = (vault: FileSystemAuditVault): void => {
  vault.append({
    id: "audit_1",
    requestId: "req_1",
    traceId: "trace_1",
    sequence: 1,
    type: "request_received",
    actorUserId: "audit_officer",
    occurredAt: "2026-05-10T00:00:00.000Z",
    summary: "Request accepted",
    detail: {}
  });
};

describe("external audit archive integrations", () => {
  const directories: string[] = [];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("signs audit anchors through Vault Transit without embedding Vault code", async () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);
    const vault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1
    });
    appendAuditAnchor(vault);
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              signature: "vault:v1:test-signature"
            }
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" }
          }
        )
    );
    const signer = new VaultTransitAuditAnchorSigner({
      vaultUrl: "http://vault.vault.svc.cluster.local:8200",
      transitKeyName: "federis-audit-anchor",
      token: "vault-token",
      timeoutMs: 1_000,
      fetcher,
      namespace: "sovereign"
    });

    const signedAnchor = await signer.sign(vault.listAnchors()[0]!);

    expect(signedAnchor.signatureMode).toBe("vault-transit");
    expect(signedAnchor.signature).toBe("vault:v1:test-signature");
    expect(fetcher).toHaveBeenCalledWith(
      "http://vault.vault.svc.cluster.local:8200/v1/transit/sign/federis-audit-anchor",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "x-vault-token": "vault-token",
          "x-vault-namespace": "sovereign"
        })
      })
    );
  });

  it("writes signed anchors to S3-compatible object-lock storage", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response("", {
          status: 200,
          headers: {
            etag: '"archive-etag"'
          }
        })
    );
    const archive = new S3ObjectLockAuditArchiveProvider({
      endpoint: "http://minio.audit-archive.svc.cluster.local:9000",
      bucket: "federis-audit-worm",
      region: "us-east-1",
      accessKeyId: "archive-access",
      secretAccessKey: "archive-secret",
      retentionMode: "COMPLIANCE",
      retentionDays: 365,
      timeoutMs: 1_000,
      fetcher,
      now: () => new Date("2026-05-10T00:00:00.000Z")
    });

    const result = await archive.writeAnchor({
      anchor: {
        productName: "Federis AI",
        version: 1,
        anchorType: "manifest",
        anchorCount: 1,
        eventCount: 1,
        chainHeadHash: "chain-head",
        anchoredAt: "2026-05-10T00:00:00.000Z",
        logFile: "audit-log.ndjson"
      },
      signatureMode: "vault-transit",
      signature: "vault:v1:test-signature",
      signedAt: "2026-05-10T00:00:00.000Z",
      signerKeyId: "federis-audit-anchor"
    });

    expect(result).toMatchObject({
      anchorCount: 1,
      objectKey: "audit-anchors/2026-05-10/anchor-000000000001.json",
      archiveETag: '"archive-etag"'
    });
    expect(fetcher).toHaveBeenCalledWith(
      new URL(
        "http://minio.audit-archive.svc.cluster.local:9000/federis-audit-worm/audit-anchors/2026-05-10/anchor-000000000001.json"
      ),
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({
          authorization: expect.stringContaining("AWS4-HMAC-SHA256"),
          "x-amz-object-lock-mode": "COMPLIANCE",
          "x-amz-meta-federis-chain-head": "chain-head"
        })
      })
    );
  });

  it("verifies S3-compatible object-lock retention metadata", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response("", {
          status: 200,
          headers: {
            etag: '"archive-etag"',
            "x-amz-object-lock-mode": "COMPLIANCE",
            "x-amz-object-lock-retain-until-date":
              "2027-05-10T00:00:00.000Z",
            "x-amz-meta-federis-chain-head": "chain-head"
          }
        })
    );
    const archive = new S3ObjectLockAuditArchiveProvider({
      endpoint: "http://minio.audit-archive.svc.cluster.local:9000",
      bucket: "federis-audit-worm",
      region: "us-east-1",
      accessKeyId: "archive-access",
      secretAccessKey: "archive-secret",
      retentionMode: "COMPLIANCE",
      retentionDays: 365,
      timeoutMs: 1_000,
      fetcher,
      now: () => new Date("2026-05-10T00:00:00.000Z")
    });

    const result = await archive.verifyObject({
      anchorCount: 1,
      chainHeadHash: "chain-head",
      status: "ARCHIVED",
      attempts: 1,
      lastAttemptedAt: "2026-05-10T00:00:01.000Z",
      objectKey: "audit-anchors/2026-05-10/anchor-000000000001.json",
      archiveETag: '"archive-etag"'
    });

    expect(result).toMatchObject({
      anchorCount: 1,
      remoteVerified: true,
      retentionMode: "COMPLIANCE",
      retainUntilValid: true,
      chainHeadMatches: true,
      etagMatches: true
    });
    expect(fetcher).toHaveBeenCalledWith(
      new URL(
        "http://minio.audit-archive.svc.cluster.local:9000/federis-audit-worm/audit-anchors/2026-05-10/anchor-000000000001.json"
      ),
      expect.objectContaining({
        method: "HEAD",
        headers: expect.objectContaining({
          authorization: expect.stringContaining("AWS4-HMAC-SHA256")
        })
      })
    );
  });

  it("archives completed filesystem anchors through a signer and archive provider", async () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);
    const vault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1
    });
    appendAuditAnchor(vault);
    const signer = {
      sign: vi.fn(async (anchor) => ({
        anchor,
        signatureMode: "vault-transit" as const,
        signature: "vault:v1:test-signature",
        signedAt: "2026-05-10T00:00:00.000Z",
        signerKeyId: "federis-audit-anchor"
      }))
    };
    const archiveProvider = {
      writeAnchor: vi.fn(async (anchor) => ({
        anchorCount: anchor.anchor.anchorCount,
        objectKey: "audit-anchors/2026-05-10/anchor-000000000001.json",
        archivedAt: "2026-05-10T00:00:01.000Z"
      }))
    };
    const worker = new AuditAnchorArchiveWorker({
      signer,
      archiveProvider,
      loadAnchors: () => vault.listAnchors()
    });

    const results = await worker.archivePending();
    const repeatedResults = await worker.archivePending();

    expect(results).toHaveLength(1);
    expect(repeatedResults).toHaveLength(0);
    expect(signer.sign).toHaveBeenCalledTimes(1);
    expect(archiveProvider.writeAnchor).toHaveBeenCalledTimes(1);
  });

  it("persists archive cursor state and retries failed anchors after restart", async () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);
    const vault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1
    });
    appendAuditAnchor(vault);
    const cursorStore = new FileAuditArchiveCursorStore({
      path: join(directory, "archive-cursor.json"),
      now: () => new Date("2026-05-10T00:00:02.000Z")
    });
    const signer = {
      sign: vi.fn(async (anchor) => ({
        anchor,
        signatureMode: "hmac-sha256" as const,
        signature: "hmac-test-signature",
        signedAt: "2026-05-10T00:00:00.000Z",
        signerKeyId: "federis-local-audit-archive-key"
      }))
    };
    const archiveProvider = {
      writeAnchor: vi
        .fn()
        .mockRejectedValueOnce(new Error("archive endpoint unavailable"))
        .mockResolvedValueOnce({
          anchorCount: 1,
          objectKey: "audit-anchors/2026-05-10/anchor-000000000001.json",
          archivedAt: "2026-05-10T00:00:03.000Z",
          archiveETag: '"archive-etag"'
        })
    };
    const failedWorker = new AuditAnchorArchiveWorker({
      signer,
      archiveProvider,
      loadAnchors: () => vault.listAnchors(),
      cursorStore
    });

    await expect(failedWorker.archivePending()).rejects.toThrow(
      "archive endpoint unavailable"
    );
    expect((await cursorStore.loadEntries())[0]).toMatchObject({
      anchorCount: 1,
      status: "FAILED",
      attempts: 1,
      errorMessage: "archive endpoint unavailable"
    });

    const restartedWorker = new AuditAnchorArchiveWorker({
      signer,
      archiveProvider,
      loadAnchors: () => vault.listAnchors(),
      cursorStore
    });
    const results = await restartedWorker.archivePending();
    const repeatedResults = await new AuditAnchorArchiveWorker({
      signer,
      archiveProvider,
      loadAnchors: () => vault.listAnchors(),
      cursorStore
    }).archivePending();

    expect(results).toHaveLength(1);
    expect(repeatedResults).toHaveLength(0);
    expect(await cursorStore.loadEntries()).toEqual([
      expect.objectContaining({
        anchorCount: 1,
        status: "ARCHIVED",
        attempts: 2,
        archiveETag: '"archive-etag"'
      })
    ]);
    expect(archiveProvider.writeAnchor).toHaveBeenCalledTimes(2);
  });

  it("verifies persisted archive cursor state against local audit anchors", async () => {
    const directory = mkdtempSync(join(tmpdir(), "federis-audit-"));
    directories.push(directory);
    const vault = new FileSystemAuditVault({
      directory,
      anchorInterval: 1
    });
    appendAuditAnchor(vault);
    const cursorStore = new FileAuditArchiveCursorStore({
      path: join(directory, "archive-cursor.json"),
      now: () => new Date("2026-05-10T00:00:02.000Z")
    });
    const signer = {
      sign: vi.fn(async (anchor) => ({
        anchor,
        signatureMode: "hmac-sha256" as const,
        signature: "hmac-test-signature",
        signedAt: "2026-05-10T00:00:00.000Z",
        signerKeyId: "federis-local-audit-archive-key"
      }))
    };
    const archiveProvider = {
      writeAnchor: vi.fn(async (anchor) => ({
        anchorCount: anchor.anchor.anchorCount,
        objectKey: "audit-anchors/2026-05-10/anchor-000000000001.json",
        archivedAt: "2026-05-10T00:00:03.000Z"
      })),
      verifyObject: vi.fn(async (entry) => ({
        anchorCount: entry.anchorCount,
        objectKey: entry.objectKey ?? "",
        remoteVerified: true,
        retentionMode: "COMPLIANCE",
        retainUntil: "2027-05-10T00:00:00.000Z",
        retainUntilValid: true,
        chainHeadMatches: true,
        reasons: []
      }))
    };
    const worker = new AuditAnchorArchiveWorker({
      signer,
      archiveProvider,
      loadAnchors: () => vault.listAnchors(),
      cursorStore
    });

    expect(await worker.verifyArchiveState()).toMatchObject({
      verified: false,
      missingAnchorCounts: [1]
    });

    await worker.archivePending();

    expect(await worker.verifyArchiveState()).toMatchObject({
      verified: true,
      archivedAnchorCounts: [1],
      missingAnchorCounts: [],
      remoteRetentionFailureCounts: []
    });
    expect(archiveProvider.verifyObject).toHaveBeenCalledTimes(1);
  });
});
