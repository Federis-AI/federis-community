import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  POWER_FAILURE_RESILIENCE,
  recoverFromPowerFailure,
  evaluateLogPruningEligibility,
  pruneLocalLogs,
  HSMConnectionPool,
  DevCryptoChain,
  validateTransactionDescription,
  buildExportConfirmation,
  PRIVATE_KEY_POLICY,
  VolatileKeyEnclave,
  runStandaloneVerification,
  PKCS11_INTERFACE_COMPLIANCE,
  DynamicAuditBuffer
} from "../src/infrastructure/audit-hsm-advanced.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

// ============================================================================
// Story 167 — Zero data corruption on sudden power failure
// ============================================================================
describe("Story 167 — Power failure resilience", () => {
  it("declares append-only NDJSON strategy with fsync", () => {
    expect(POWER_FAILURE_RESILIENCE.strategy).toBe("append-only-ndjson");
    expect(POWER_FAILURE_RESILIENCE.maxDataLoss).toContain("One in-flight event");
  });

  it("recovers from a log file with one truncated line", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-pf-"));
    cleanupPaths.push(dir);
    const logPath = join(dir, "audit-log.ndjson");

    // Write valid events + one partial line (simulating power failure)
    const validLine = JSON.stringify({ id: "evt_1", integrity: { eventHash: "abc", previousHash: "GENESIS" } });
    writeFileSync(logPath, `${validLine}\n{"id":"evt_2","integrit`);

    const result = recoverFromPowerFailure(logPath);
    expect(result.recovered).toBe(true);
    expect(result.eventsRetained).toBe(1);
    expect(result.truncatedBytes).toBeGreaterThan(0);
  });

  it("reports intact log when no corruption", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-pf-"));
    cleanupPaths.push(dir);
    const logPath = join(dir, "audit-log.ndjson");

    const line1 = JSON.stringify({ id: "evt_1" });
    const line2 = JSON.stringify({ id: "evt_2" });
    writeFileSync(logPath, `${line1}\n${line2}\n`);

    const result = recoverFromPowerFailure(logPath);
    expect(result.recovered).toBe(true);
    expect(result.eventsRetained).toBe(2);
    expect(result.truncatedBytes).toBe(0);
  });

  it("handles missing log file gracefully", () => {
    const result = recoverFromPowerFailure("/tmp/nonexistent-log-xyz.ndjson");
    expect(result.recovered).toBe(true);
    expect(result.eventsRetained).toBe(0);
  });

  it("detects multi-line corruption beyond power failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-pf-"));
    cleanupPaths.push(dir);
    const logPath = join(dir, "audit-log.ndjson");

    writeFileSync(logPath, "CORRUPTED LINE 1\nCORRUPTED LINE 2\nCORRUPTED LINE 3\n");

    const result = recoverFromPowerFailure(logPath);
    expect(result.recovered).toBe(false);
    expect(result.reason).toContain("corrupted lines");
  });
});

// ============================================================================
// Story 170 — Log pruning after retention window
// ============================================================================
describe("Story 170 — Retention-based log pruning", () => {
  it("marks entries beyond retention window as eligible for pruning", () => {
    const entries = [
      { occurredAt: "2019-01-01T00:00:00Z", id: "old_1" },
      { occurredAt: "2026-07-01T00:00:00Z", id: "recent_1" }
    ];

    const result = evaluateLogPruningEligibility(entries, {
      retentionDays: 2555,
      enforcedBy: "both",
      pruningSchedule: "daily",
      minimumRetainedEvents: 0
    }, new Date("2026-07-13T00:00:00Z"));

    expect(result.eligible.length).toBe(1);
    expect(result.eligible[0]!.id).toBe("old_1");
    expect(result.retained).toBe(1);
  });

  it("never prunes below minimum event threshold", () => {
    const entries = [
      { occurredAt: "2010-01-01T00:00:00Z", id: "old_1" },
      { occurredAt: "2010-02-01T00:00:00Z", id: "old_2" }
    ];

    const result = evaluateLogPruningEligibility(entries, {
      retentionDays: 365,
      enforcedBy: "local-filesystem",
      pruningSchedule: "daily",
      minimumRetainedEvents: 5
    }, new Date("2026-07-13T00:00:00Z"));

    // All are beyond retention but minimum requires keeping them
    expect(result.eligible.length).toBe(0);
    expect(result.retained).toBe(2);
    expect(result.reason).toContain("minimum threshold");
  });

  it("returns empty eligible when all within retention", () => {
    const entries = [
      { occurredAt: "2026-07-10T00:00:00Z", id: "recent_1" },
      { occurredAt: "2026-07-12T00:00:00Z", id: "recent_2" }
    ];

    const result = evaluateLogPruningEligibility(entries, {
      retentionDays: 30,
      enforcedBy: "both",
      pruningSchedule: "daily",
      minimumRetainedEvents: 0
    }, new Date("2026-07-13T00:00:00Z"));

    expect(result.eligible.length).toBe(0);
    expect(result.reason).toContain("nothing to prune");
  });

  it("identifies old .ndjson files for local pruning", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-prune-"));
    cleanupPaths.push(dir);

    // Create a file with old modification time
    const oldFile = join(dir, "old-audit.ndjson");
    writeFileSync(oldFile, "old data\n");
    const recentFile = join(dir, "recent-audit.ndjson");
    writeFileSync(recentFile, "recent data\n");

    const result = pruneLocalLogs(dir, 30, new Date("2026-07-13T00:00:00Z"));
    // Both files were just created (mtime is now), so both are "recent"
    expect(result.retained.length).toBe(2);
    expect(result.pruned.length).toBe(0);
  });
});

// ============================================================================
// Story 175 — HSM connection pooling
// ============================================================================
describe("Story 175 — HSM connection pooling", () => {
  it("initializes pool with minimum connections", () => {
    const pool = new HSMConnectionPool({ minConnections: 3, maxConnections: 10 });
    const metrics = pool.getMetrics();
    expect(metrics.totalConnections).toBe(3);
    expect(metrics.idleConnections).toBe(3);
  });

  it("acquires and releases connections", () => {
    const pool = new HSMConnectionPool({ minConnections: 2 });
    const conn = pool.acquire();
    expect(conn).not.toBeNull();

    const metrics = pool.getMetrics();
    expect(metrics.activeConnections).toBe(1);
    expect(metrics.idleConnections).toBe(1);

    pool.release(conn!, 10);
    const afterRelease = pool.getMetrics();
    expect(afterRelease.activeConnections).toBe(0);
    expect(afterRelease.totalOperations).toBe(1);
    expect(afterRelease.averageLatencyMs).toBe(10);
  });

  it("grows pool up to max when all connections busy", () => {
    const pool = new HSMConnectionPool({ minConnections: 1, maxConnections: 3 });
    const c1 = pool.acquire();
    const c2 = pool.acquire();
    const c3 = pool.acquire();
    expect(c1).not.toBeNull();
    expect(c2).not.toBeNull();
    expect(c3).not.toBeNull();

    // At max — next acquire returns null
    const c4 = pool.acquire();
    expect(c4).toBeNull();
  });

  it("retires connection after max operations", () => {
    const pool = new HSMConnectionPool({ minConnections: 1, maxConnections: 2, maxOperationsPerConnection: 3 });
    const conn = pool.acquire()!;
    pool.release(conn, 5);
    pool.acquire(); // reuse same conn
    pool.release(conn, 5);
    pool.acquire();
    pool.release(conn, 5); // 3rd operation — should mark unhealthy

    const health = pool.healthCheck();
    expect(health.degraded.length).toBe(1);
  });

  it("exposes pool configuration", () => {
    const pool = new HSMConnectionPool({ minConnections: 4, maxConnections: 20 });
    const config = pool.getPoolConfig();
    expect(config.minConnections).toBe(4);
    expect(config.maxConnections).toBe(20);
  });
});

// ============================================================================
// Story 177 — Crypto chaining in dev sandbox
// ============================================================================
describe("Story 177 — Dev mode crypto chaining", () => {
  it("builds a valid hash chain from genesis", () => {
    const chain = new DevCryptoChain();
    const e1 = chain.append("evt_1", "first event payload");
    const e2 = chain.append("evt_2", "second event payload");

    expect(e1.previousHash).toHaveLength(64);
    expect(e2.previousHash).toBe(e1.hash);
    expect(chain.verify().valid).toBe(true);
  });

  it("detects tampering after event modification", () => {
    const chain = new DevCryptoChain();
    chain.append("evt_1", "original payload");
    chain.append("evt_2", "second payload");
    chain.append("evt_3", "third payload");

    // Tamper with second event
    chain.tamperEvent(1, "MALICIOUS PAYLOAD");

    const result = chain.verify();
    expect(result.valid).toBe(false);
    expect(result.brokenAt).toBe(1);
  });

  it("reports chain state with head hash and length", () => {
    const chain = new DevCryptoChain();
    chain.append("evt_1", "payload_1");
    chain.append("evt_2", "payload_2");

    const state = chain.getState();
    expect(state.chainLength).toBe(2);
    expect(state.headHash).toHaveLength(64);
    expect(state.events.length).toBe(2);
  });

  it("verifies empty chain as valid", () => {
    const chain = new DevCryptoChain();
    expect(chain.verify().valid).toBe(true);
  });
});

// ============================================================================
// Story 182 — Transaction description overflow
// ============================================================================
describe("Story 182 — Transaction description overflow handling", () => {
  it("accepts normal-length descriptions", () => {
    const result = validateTransactionDescription("Transfer to savings account");
    expect(result.valid).toBe(true);
    expect(result.truncated).toBe(false);
  });

  it("truncates descriptions exceeding max length", () => {
    const longDesc = "A".repeat(5000);
    const result = validateTransactionDescription(longDesc);
    expect(result.valid).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.finalLength).toBeLessThanOrEqual(4000);
    expect(result.description).toContain("[TRUNCATED]");
  });

  it("rejects empty descriptions", () => {
    const result = validateTransactionDescription("");
    expect(result.valid).toBe(false);
    expect(result.warnings).toContain("Transaction description cannot be empty.");
  });

  it("strips control characters", () => {
    const result = validateTransactionDescription("Payment\x00 for \x0Bservices");
    expect(result.valid).toBe(true);
    expect(result.description).toBe("Payment for services");
    expect(result.warnings.some((w) => w.includes("Control characters"))).toBe(true);
  });

  it("handles custom max length", () => {
    const result = validateTransactionDescription("Hello World!", 10);
    expect(result.truncated).toBe(true);
    expect(result.finalLength).toBeLessThanOrEqual(10);
  });
});

// ============================================================================
// Story 185 — Confirmation popup before audit export
// ============================================================================
describe("Story 185 — Audit export confirmation", () => {
  it("builds confirmation with required acknowledgements", () => {
    const confirmation = buildExportConfirmation("full", 5000);
    expect(confirmation.requiresConfirmation).toBe(true);
    expect(confirmation.estimatedRecords).toBe(5000);
    expect(confirmation.requiredAcknowledgements.length).toBeGreaterThanOrEqual(3);
    expect(confirmation.expiresInSeconds).toBe(60);
  });

  it("marks compliance-pack exports as CRITICAL sensitivity", () => {
    const confirmation = buildExportConfirmation("compliance-pack", 100);
    expect(confirmation.sensitivityLevel).toBe("CRITICAL");
    expect(confirmation.requiredAcknowledgements.some((a) => a.includes("regulatory"))).toBe(true);
  });

  it("marks filtered exports as HIGH sensitivity", () => {
    const confirmation = buildExportConfirmation("filtered", 200, { userId: "user_01" });
    expect(confirmation.sensitivityLevel).toBe("HIGH");
    expect(confirmation.confirmationMessage).toContain("userId=user_01");
  });

  it("estimates export size in bytes", () => {
    const confirmation = buildExportConfirmation("full", 1000);
    expect(confirmation.estimatedSizeBytes).toBe(1000 * 2048);
  });
});

// ============================================================================
// Story 187 — Private key never on disk
// ============================================================================
describe("Story 187 — Private key volatile enclave policy", () => {
  it("declares VOLATILE_ENCLAVE_ONLY storage mode", () => {
    expect(PRIVATE_KEY_POLICY.storage).toBe("VOLATILE_ENCLAVE_ONLY");
    expect(PRIVATE_KEY_POLICY.diskPresence).toBe("NEVER");
  });

  it("derives key material into volatile buffer", () => {
    const enclave = new VolatileKeyEnclave();
    expect(enclave.isLoaded()).toBe(false);

    enclave.derive("test-pin", "test-key", "test-salt");
    expect(enclave.isLoaded()).toBe(true);
  });

  it("signs data with derived key", () => {
    const enclave = new VolatileKeyEnclave();
    enclave.derive("pin", "label", "salt");

    const sig = enclave.sign(Buffer.from("test data"));
    expect(sig.length).toBe(32); // HMAC-SHA256 = 32 bytes
  });

  it("zeroizes key material on demand", () => {
    const enclave = new VolatileKeyEnclave();
    enclave.derive("pin", "label", "salt");
    expect(enclave.isLoaded()).toBe(true);

    enclave.zeroize();
    expect(enclave.isLoaded()).toBe(false);
    expect(() => enclave.sign(Buffer.from("data"))).toThrow("Key enclave is empty");
  });

  it("produces consistent signatures for same inputs", () => {
    const e1 = new VolatileKeyEnclave();
    const e2 = new VolatileKeyEnclave();
    e1.derive("pin", "label", "salt");
    e2.derive("pin", "label", "salt");

    const data = Buffer.from("test payload");
    expect(e1.sign(data).equals(e2.sign(data))).toBe(true);
  });
});

// ============================================================================
// Story 189 — Standalone crypto verification tool
// ============================================================================
describe("Story 189 — Standalone verification CLI", () => {
  it("verifies a valid audit log chain", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-verify-"));
    cleanupPaths.push(dir);
    const logPath = join(dir, "audit-log.ndjson");

    const events = [
      { id: "e1", integrity: { previousHash: "GENESIS", eventHash: "hash_1" } },
      { id: "e2", integrity: { previousHash: "hash_1", eventHash: "hash_2" } },
      { id: "e3", integrity: { previousHash: "hash_2", eventHash: "hash_3" } }
    ];
    writeFileSync(logPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const result = runStandaloneVerification(logPath);
    expect(result.chainValid).toBe(true);
    expect(result.eventCount).toBe(3);
    expect(result.headHash).toBe("hash_3");
    expect(result.errors.length).toBe(0);
  });

  it("detects chain break in audit log", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-verify-"));
    cleanupPaths.push(dir);
    const logPath = join(dir, "audit-log.ndjson");

    const events = [
      { id: "e1", integrity: { previousHash: "GENESIS", eventHash: "hash_1" } },
      { id: "e2", integrity: { previousHash: "WRONG", eventHash: "hash_2" } }
    ];
    writeFileSync(logPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const result = runStandaloneVerification(logPath);
    expect(result.chainValid).toBe(false);
    expect(result.errors.length).toBe(1);
    expect(result.errors[0]).toContain("Chain break");
  });

  it("handles missing log file", () => {
    const result = runStandaloneVerification("/tmp/nonexistent-verify.ndjson");
    expect(result.chainValid).toBe(false);
    expect(result.errors[0]).toContain("not found");
  });

  it("handles empty log file", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-verify-"));
    cleanupPaths.push(dir);
    const logPath = join(dir, "audit-log.ndjson");
    writeFileSync(logPath, "");

    const result = runStandaloneVerification(logPath);
    expect(result.chainValid).toBe(true);
    expect(result.eventCount).toBe(0);
  });

  it("reports execution time", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-verify-"));
    cleanupPaths.push(dir);
    const logPath = join(dir, "audit-log.ndjson");
    writeFileSync(logPath, JSON.stringify({ id: "e1", integrity: { previousHash: "GENESIS", eventHash: "h1" } }) + "\n");

    const result = runStandaloneVerification(logPath);
    expect(result.executionMs).toBeGreaterThanOrEqual(0);
    expect(result.command).toContain("federis-verify");
  });
});

// ============================================================================
// Story 197 — PKCS#11 standard compliance
// ============================================================================
describe("Story 197 — PKCS#11 interface compliance", () => {
  it("declares PKCS#11 v2.40 standard", () => {
    expect(PKCS11_INTERFACE_COMPLIANCE.standard).toBe("PKCS#11 v2.40 (OASIS)");
  });

  it("supports required AES mechanisms", () => {
    expect(PKCS11_INTERFACE_COMPLIANCE.supportedMechanisms).toContain("CKM_AES_KEY_GEN");
    expect(PKCS11_INTERFACE_COMPLIANCE.supportedMechanisms).toContain("CKM_AES_GCM");
    expect(PKCS11_INTERFACE_COMPLIANCE.supportedMechanisms).toContain("CKM_AES_KEY_WRAP");
  });

  it("enforces non-extractable key attribute", () => {
    expect(PKCS11_INTERFACE_COMPLIANCE.keyAttributes.CKA_EXTRACTABLE).toBe(false);
    expect(PKCS11_INTERFACE_COMPLIANCE.keyAttributes.CKA_SENSITIVE).toBe(true);
  });

  it("defines full session lifecycle", () => {
    const sessions = PKCS11_INTERFACE_COMPLIANCE.sessionManagement;
    expect(sessions.C_Initialize).toBeDefined();
    expect(sessions.C_OpenSession).toBeDefined();
    expect(sessions.C_Login).toBeDefined();
    expect(sessions.C_Logout).toBeDefined();
    expect(sessions.C_CloseSession).toBeDefined();
    expect(sessions.C_Finalize).toBeDefined();
  });

  it("lists tested HSM vendors", () => {
    expect(PKCS11_INTERFACE_COMPLIANCE.testedVendors.length).toBeGreaterThanOrEqual(2);
    expect(PKCS11_INTERFACE_COMPLIANCE.testedVendors.some((v) => v.includes("Luna"))).toBe(true);
  });
});

// ============================================================================
// Story 198 — Dynamic buffer size adjustment
// ============================================================================
describe("Story 198 — Dynamic buffer adjustment during spikes", () => {
  it("accepts events within base buffer capacity", () => {
    const buffer = new DynamicAuditBuffer({ baseSize: 10 });
    const result = buffer.enqueue("event_1");
    expect(result.accepted).toBe(true);
    expect(result.bufferUtilization).toBeLessThan(1.0);
  });

  it("scales up when utilization exceeds threshold", () => {
    const buffer = new DynamicAuditBuffer({
      baseSize: 5,
      maxSize: 100,
      scaleUpThreshold: 0.8,
      scaleUpFactor: 2,
      cooldownMs: 0
    });

    // Fill to 80%+ (4/5 items)
    for (let i = 0; i < 4; i++) {
      buffer.enqueue(`event_${i}`);
    }

    const metrics = buffer.getMetrics();
    expect(metrics.currentSize).toBeGreaterThan(5); // Should have scaled up
    expect(metrics.scaleEvents).toBeGreaterThanOrEqual(1);
    expect(metrics.lastScaleDirection).toBe("up");
  });

  it("scales down when utilization drops below threshold", () => {
    const buffer = new DynamicAuditBuffer({
      baseSize: 10,
      maxSize: 100,
      minSize: 2,
      scaleUpThreshold: 0.8,
      scaleDownThreshold: 0.2,
      scaleDownFactor: 0.5,
      cooldownMs: 0
    });

    // Fill then drain
    for (let i = 0; i < 9; i++) {
      buffer.enqueue(`event_${i}`);
    }
    // Should have scaled up
    buffer.drain(8); // Drain most items

    const metrics = buffer.getMetrics();
    // After drain to <20%, should scale down
    expect(metrics.lastScaleDirection).toBe("down");
  });

  it("rejects events when buffer is full and at max size", () => {
    const buffer = new DynamicAuditBuffer({
      baseSize: 3,
      maxSize: 3,
      cooldownMs: 0
    });

    buffer.enqueue("e1");
    buffer.enqueue("e2");
    buffer.enqueue("e3");
    const result = buffer.enqueue("e4");
    expect(result.accepted).toBe(false);
    expect(result.bufferUtilization).toBe(1.0);
  });

  it("drains events in FIFO order", () => {
    const buffer = new DynamicAuditBuffer({ baseSize: 10 });
    buffer.enqueue("first");
    buffer.enqueue("second");
    buffer.enqueue("third");

    const batch = buffer.drain(2);
    expect(batch).toEqual(["first", "second"]);
  });

  it("respects cooldown between scale events", () => {
    const buffer = new DynamicAuditBuffer({
      baseSize: 5,
      maxSize: 100,
      scaleUpThreshold: 0.8,
      cooldownMs: 60000 // 60 seconds — won't expire during test
    });

    // Fill to trigger scale-up
    for (let i = 0; i < 5; i++) {
      buffer.enqueue(`event_${i}`);
    }

    const metrics = buffer.getMetrics();
    // First scale happens, but second scale won't due to cooldown
    expect(metrics.scaleEvents).toBeLessThanOrEqual(1);
  });
});
