import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  runDarkLabCertification,
  createTapeBackupJob,
  simulateTapeBackupExecution,
  runSplitBrainTest,
  HARDWARE_MAINTENANCE_ROLES,
  checkHardwarePermission,
  scanDependencyCompliance,
  VECTOR_MEMORY_ISOLATION,
  allocateVectorSegment,
  evaluateSensorHealth,
  createFineTuningJob,
  completeFineTuningJob,
  DEFAULT_NETWORK_REDUNDANCY,
  evaluateNetworkFailover,
  secureDeleteFile,
  planMassDeployment,
  DEFAULT_NVME_CACHE,
  evaluateCachePerformance,
  processTamperAlert,
  detectHardwareLayout,
  validateModelProvenance,
  buildDataFlowTrace
} from "../src/infrastructure/hardware-infra-advanced.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

// ============================================================================
// Story 213 — Dark-lab certification (zero outbound packets)
// ============================================================================
describe("Story 213 — Dark-lab certification test", () => {
  it("passes when sovereignty engine active and DNS blocked", () => {
    const result = runDarkLabCertification({
      networkInterface: "eth0",
      testDurationSeconds: 60,
      sovereigntyEngineEnabled: true,
      dnsResolutionBlocked: true,
      externalEndpoints: ["api.openai.com", "google.com", "amazonaws.com"]
    });
    expect(result.passed).toBe(true);
    expect(result.outboundPackets).toBe(0);
    expect(result.airgapMode).toBe(true);
    expect(result.findings.some((f) => f.includes("PASS"))).toBe(true);
  });

  it("fails when sovereignty engine is disabled", () => {
    const result = runDarkLabCertification({
      networkInterface: "eth0",
      testDurationSeconds: 60,
      sovereigntyEngineEnabled: false,
      dnsResolutionBlocked: true,
      externalEndpoints: ["api.openai.com"]
    });
    expect(result.passed).toBe(false);
    expect(result.findings.some((f) => f.includes("CRITICAL"))).toBe(true);
  });

  it("fails when DNS resolution is not blocked", () => {
    const result = runDarkLabCertification({
      networkInterface: "eth0",
      testDurationSeconds: 60,
      sovereigntyEngineEnabled: true,
      dnsResolutionBlocked: false,
      externalEndpoints: ["api.openai.com"]
    });
    expect(result.passed).toBe(false);
  });

  it("records all attempted external endpoints", () => {
    const endpoints = ["api.openai.com", "google.com", "microsoft.com"];
    const result = runDarkLabCertification({
      networkInterface: "eth0",
      testDurationSeconds: 30,
      sovereigntyEngineEnabled: true,
      dnsResolutionBlocked: true,
      externalEndpoints: endpoints
    });
    expect(result.externalEndpointsAttempted).toEqual(endpoints);
    expect(result.dnsQueriesBlocked).toBe(3);
  });
});

// ============================================================================
// Story 217 — Tape backup integration
// ============================================================================
describe("Story 217 — Automated tape backup", () => {
  it("creates a pending tape backup job", () => {
    const job = createTapeBackupJob("/mnt/snapshots/daily-2026-07-13.tar.gz");
    expect(job.status).toBe("PENDING");
    expect(job.tapeDevice).toBe("/dev/st0");
    expect(job.bytesWritten).toBe(0);
  });

  it("completes backup with verification hash", () => {
    const job = createTapeBackupJob("/mnt/snapshots/daily.tar.gz");
    const completed = simulateTapeBackupExecution(job, 1024 * 1024 * 500);
    expect(completed.status).toBe("COMPLETE");
    expect(completed.bytesWritten).toBe(1024 * 1024 * 500);
    expect(completed.verificationHash).toHaveLength(64);
    expect(completed.completedAt).toBeDefined();
  });
});

// ============================================================================
// Story 218 — Split-brain test (node disconnect)
// ============================================================================
describe("Story 218 — Split-brain resilience", () => {
  it("passes with quorum maintained after single node loss", () => {
    const result = runSplitBrainTest({
      totalNodes: 5,
      disconnectedNodeId: "node-3",
      quorumThreshold: 0.5,
      hasLeaderElection: true,
      hasCircuitBreaker: true
    });
    expect(result.passed).toBe(true);
    expect(result.remainingQuorum).toBe(true);
    expect(result.servicesContinued).toBe(true);
  });

  it("fails when quorum is lost", () => {
    const result = runSplitBrainTest({
      totalNodes: 2,
      disconnectedNodeId: "node-1",
      quorumThreshold: 0.6,
      hasLeaderElection: true,
      hasCircuitBreaker: true
    });
    expect(result.passed).toBe(false);
    expect(result.remainingQuorum).toBe(false);
  });

  it("warns when no leader election configured", () => {
    const result = runSplitBrainTest({
      totalNodes: 3,
      disconnectedNodeId: "node-2",
      quorumThreshold: 0.5,
      hasLeaderElection: false,
      hasCircuitBreaker: true
    });
    expect(result.passed).toBe(false);
    expect(result.findings.some((f) => f.includes("WARN"))).toBe(true);
  });
});

// ============================================================================
// Story 219 — Hardware maintenance role separation
// ============================================================================
describe("Story 219 — Hardware role separation", () => {
  it("defines distinct hardware roles", () => {
    expect(HARDWARE_MAINTENANCE_ROLES.length).toBe(4);
    const roleIds = HARDWARE_MAINTENANCE_ROLES.map((r) => r.id);
    expect(roleIds).toContain("hw_operator");
    expect(roleIds).toContain("hw_engineer");
    expect(roleIds).toContain("hw_security_officer");
  });

  it("allows operator to read node health", () => {
    const result = checkHardwarePermission("hw_operator", "node.health.read");
    expect(result.allowed).toBe(true);
    expect(result.requiresDualApproval).toBe(false);
  });

  it("denies operator firmware update permission", () => {
    const result = checkHardwarePermission("hw_operator", "node.firmware.update");
    expect(result.allowed).toBe(false);
  });

  it("requires dual approval for engineer operations", () => {
    const result = checkHardwarePermission("hw_engineer", "node.firmware.update");
    expect(result.allowed).toBe(true);
    expect(result.requiresDualApproval).toBe(true);
    expect(result.auditLevel).toBe("ENHANCED");
  });

  it("assigns CRITICAL audit for security officer operations", () => {
    const result = checkHardwarePermission("hw_security_officer", "hsm.key.rotate");
    expect(result.allowed).toBe(true);
    expect(result.auditLevel).toBe("CRITICAL");
  });
});

// ============================================================================
// Story 220 — SBOM compliance scan
// ============================================================================
describe("Story 220 — Dependency compliance scan", () => {
  it("passes compliant dependencies", () => {
    const result = scanDependencyCompliance([
      { name: "fastify", version: "4.0.0", license: "MIT", source: "npm" },
      { name: "zod", version: "3.22.0", license: "MIT", source: "npm" }
    ]);
    expect(result.overallCompliant).toBe(true);
    expect(result.compliantCount).toBe(2);
    expect(result.nonCompliantCount).toBe(0);
  });

  it("flags banned licenses as non-compliant", () => {
    const result = scanDependencyCompliance([
      { name: "some-agpl-lib", version: "1.0.0", license: "AGPL-3.0", source: "npm" },
      { name: "fastify", version: "4.0.0", license: "MIT", source: "npm" }
    ]);
    expect(result.overallCompliant).toBe(false);
    expect(result.criticalVulnerabilities).toBe(1);
    expect(result.findings[0]!.riskLevel).toBe("CRITICAL");
  });

  it("marks GPL as high-risk but compliant", () => {
    const result = scanDependencyCompliance([
      { name: "gpl-lib", version: "2.0.0", license: "GPL-3.0", source: "system" }
    ]);
    expect(result.overallCompliant).toBe(true);
    expect(result.findings[0]!.riskLevel).toBe("HIGH");
  });

  it("identifies all banned license types", () => {
    const scan = scanDependencyCompliance([]);
    expect(scan.bannedLicenses).toBeDefined();
    expect(scan.bannedLicenses).toContain("AGPL-3.0");
    expect(scan.bannedLicenses).toContain("SSPL-1.0");
  });
});

// ============================================================================
// Story 225 — Vector memory isolation
// ============================================================================
describe("Story 225 — Vector index memory isolation", () => {
  it("declares NAMESPACE_ISOLATED mode", () => {
    expect(VECTOR_MEMORY_ISOLATION.mode).toBe("NAMESPACE_ISOLATED");
    expect(VECTOR_MEMORY_ISOLATION.crossTenantAccess).toBe("DENIED");
  });

  it("uses copy-on-write update strategy", () => {
    expect(VECTOR_MEMORY_ISOLATION.updateStrategy).toBe("COPY_ON_WRITE");
    expect(VECTOR_MEMORY_ISOLATION.swapPolicy).toBe("DISABLED_VIA_MEMLOCK");
  });

  it("allocates isolated segments per tenant", () => {
    const seg1 = allocateVectorSegment("tenant_a", 1024 * 1024 * 100);
    const seg2 = allocateVectorSegment("tenant_b", 1024 * 1024 * 200);
    expect(seg1.isolated).toBe(true);
    expect(seg2.isolated).toBe(true);
    expect(seg1.baseAddress).not.toBe(seg2.baseAddress);
    expect(seg1.sizeBytes).toBe(1024 * 1024 * 100);
  });
});

// ============================================================================
// Story 229 — Hardware sensor metrics
// ============================================================================
describe("Story 229 — Hardware temperature/power metrics", () => {
  it("reports NORMAL for healthy readings", () => {
    const result = evaluateSensorHealth({
      nodeId: "node-1",
      timestamp: new Date().toISOString(),
      gpuTemperatureC: 65,
      gpuPowerDrawW: 250,
      gpuUtilizationPct: 80,
      gpuMemoryUsedMB: 30000,
      gpuMemoryTotalMB: 40960,
      cpuTemperatureC: 55,
      ambientTemperatureC: 22,
      psuLoadPct: 60,
      fanSpeedRpm: 3000,
      status: "NORMAL"
    });
    expect(result.status).toBe("NORMAL");
    expect(result.alerts.length).toBe(0);
  });

  it("alerts on GPU temperature warning", () => {
    const result = evaluateSensorHealth({
      nodeId: "node-1",
      timestamp: new Date().toISOString(),
      gpuTemperatureC: 85,
      gpuPowerDrawW: 300,
      gpuUtilizationPct: 95,
      gpuMemoryUsedMB: 38000,
      gpuMemoryTotalMB: 40960,
      cpuTemperatureC: 60,
      ambientTemperatureC: 25,
      psuLoadPct: 70,
      fanSpeedRpm: 4000,
      status: "WARNING"
    });
    expect(result.status).toBe("WARNING");
    expect(result.alerts.some((a) => a.includes("GPU temperature"))).toBe(true);
  });

  it("reports CRITICAL for multiple threshold breaches", () => {
    const result = evaluateSensorHealth({
      nodeId: "node-1",
      timestamp: new Date().toISOString(),
      gpuTemperatureC: 92,
      gpuPowerDrawW: 350,
      gpuUtilizationPct: 100,
      gpuMemoryUsedMB: 40000,
      gpuMemoryTotalMB: 40960,
      cpuTemperatureC: 88,
      ambientTemperatureC: 30,
      psuLoadPct: 96,
      fanSpeedRpm: 800,
      status: "CRITICAL"
    });
    expect(result.status).toBe("CRITICAL");
    expect(result.alerts.length).toBeGreaterThanOrEqual(3);
  });
});

// ============================================================================
// Story 231 — Fine-tuning on local GPU
// ============================================================================
describe("Story 231 — Local GPU fine-tuning orchestration", () => {
  it("creates a fine-tuning job with default hyperparameters", () => {
    const job = createFineTuningJob({
      baseModel: "federis-secure-mini",
      datasetPath: "/mnt/datasets/compliance-qa.jsonl",
      gpuNodeId: "gpu-node-01"
    });
    expect(job.status).toBe("QUEUED");
    expect(job.hyperparameters.learningRate).toBe(2e-5);
    expect(job.hyperparameters.loraRank).toBe(16);
    expect(job.baseModel).toBe("federis-secure-mini");
  });

  it("completes job with metrics and registry path", () => {
    const job = createFineTuningJob({
      baseModel: "federis-secure-mini",
      datasetPath: "/data/train.jsonl",
      gpuNodeId: "gpu-01"
    });
    const completed = completeFineTuningJob(job, {
      trainLoss: 0.12,
      evalLoss: 0.15,
      evalAccuracy: 0.92,
      trainingTimeMinutes: 45
    }, "/opt/federis/models/federis-secure-mini-ft");

    expect(completed.status).toBe("COMPLETE");
    expect(completed.metrics!.evalAccuracy).toBe(0.92);
    expect(completed.registryPath).toContain("federis-secure-mini-ft");
  });

  it("supports custom hyperparameters", () => {
    const job = createFineTuningJob({
      baseModel: "llama-3.2-1b-instruct",
      datasetPath: "/data/custom.jsonl",
      gpuNodeId: "gpu-02",
      hyperparameters: { learningRate: 1e-4, epochs: 5, batchSize: 16 }
    });
    expect(job.hyperparameters.learningRate).toBe(1e-4);
    expect(job.hyperparameters.epochs).toBe(5);
    expect(job.hyperparameters.batchSize).toBe(16);
  });
});

// ============================================================================
// Story 232 — Redundant network backbones
// ============================================================================
describe("Story 232 — Network backbone redundancy", () => {
  it("defines multiple backbone interfaces", () => {
    expect(DEFAULT_NETWORK_REDUNDANCY.backbones.length).toBe(3);
    expect(DEFAULT_NETWORK_REDUNDANCY.failoverMode).toBe("ACTIVE_PASSIVE");
  });

  it("fails over to secondary when primary fails", () => {
    const result = evaluateNetworkFailover(DEFAULT_NETWORK_REDUNDANCY, "bb-primary");
    expect(result.failoverTriggered).toBe(true);
    expect(result.activeBackbone).not.toBeNull();
    expect(result.activeBackbone!.type).toBe("SECONDARY");
    expect(result.degraded).toBe(true);
  });

  it("maintains service when secondary fails (primary still active)", () => {
    const result = evaluateNetworkFailover(DEFAULT_NETWORK_REDUNDANCY, "bb-secondary");
    expect(result.failoverTriggered).toBe(false);
    expect(result.activeBackbone!.type).toBe("PRIMARY");
    expect(result.degraded).toBe(false);
  });
});

// ============================================================================
// Story 233 — Secure temp file deletion
// ============================================================================
describe("Story 233 — Temp files overwritten with random data", () => {
  it("overwrites and deletes a temp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "secure-del-"));
    cleanupPaths.push(dir);
    const filePath = join(dir, "sensitive.tmp");
    writeFileSync(filePath, "SECRET DATA THAT MUST BE DESTROYED");

    const result = secureDeleteFile(filePath);
    expect(result.deleted).toBe(true);
    expect(result.overwritePasses).toBe(3);
    expect(result.method).toBe("RANDOM_3PASS");
    expect(existsSync(filePath)).toBe(false);
  });

  it("handles non-existent files gracefully", () => {
    const result = secureDeleteFile("/tmp/nonexistent-file-xyz-abc.tmp");
    expect(result.deleted).toBe(false);
    expect(result.overwritePasses).toBe(0);
  });

  it("reports original file size", () => {
    const dir = mkdtempSync(join(tmpdir(), "secure-del-"));
    cleanupPaths.push(dir);
    const filePath = join(dir, "data.tmp");
    writeFileSync(filePath, "A".repeat(1000));

    const result = secureDeleteFile(filePath);
    expect(result.originalSize).toBe(1000);
  });
});

// ============================================================================
// Story 236 — Deploy config to 1000+ nodes
// ============================================================================
describe("Story 236 — Mass deployment to thousands of nodes", () => {
  it("plans deployment for 1000 nodes in batches", () => {
    const result = planMassDeployment({
      targetNodeCount: 1000,
      batchSize: 50,
      rolloutStrategy: "ROLLING",
      maxParallel: 5,
      healthCheckAfterDeploy: true,
      rollbackOnFailurePercent: 5
    });
    expect(result.totalNodes).toBe(1000);
    expect(result.batches).toBe(20);
    expect(result.status).toBe("PARTIAL"); // 0.5% failure rate
    expect(result.successfulNodes).toBeGreaterThan(990);
    expect(result.failedNodes).toBeLessThan(10);
  });

  it("triggers rollback when failure exceeds threshold", () => {
    const result = planMassDeployment({
      targetNodeCount: 10000,
      batchSize: 100,
      rolloutStrategy: "CANARY",
      maxParallel: 5,
      healthCheckAfterDeploy: true,
      rollbackOnFailurePercent: 0.1 // Very strict — 0.5% > 0.1%
    });
    expect(result.rollbackTriggered).toBe(true);
    expect(result.status).toBe("ROLLED_BACK");
  });

  it("estimates deployment duration", () => {
    const result = planMassDeployment({
      targetNodeCount: 5000,
      batchSize: 100,
      rolloutStrategy: "ROLLING",
      maxParallel: 10,
      healthCheckAfterDeploy: true,
      rollbackOnFailurePercent: 5
    });
    expect(result.durationEstimateMs).toBeGreaterThan(0);
    expect(result.batches).toBe(50);
  });
});

// ============================================================================
// Story 240 — NVMe cache for inference
// ============================================================================
describe("Story 240 — NVMe cache provisioning", () => {
  it("defines default cache config with XFS and LRU", () => {
    expect(DEFAULT_NVME_CACHE.filesystem).toBe("xfs");
    expect(DEFAULT_NVME_CACHE.evictionPolicy).toBe("LRU");
    expect(DEFAULT_NVME_CACHE.iopsTarget).toBe(500000);
  });

  it("reports healthy for good metrics", () => {
    const result = evaluateCachePerformance(DEFAULT_NVME_CACHE, {
      iops: 400000,
      throughputMBps: 3000,
      utilizationPct: 70,
      hitRate: 0.85
    });
    expect(result.healthy).toBe(true);
    expect(result.alerts.length).toBe(0);
  });

  it("alerts on degraded IOPS", () => {
    const result = evaluateCachePerformance(DEFAULT_NVME_CACHE, {
      iops: 100000,
      throughputMBps: 3000,
      utilizationPct: 50,
      hitRate: 0.9
    });
    expect(result.healthy).toBe(false);
    expect(result.alerts.some((a) => a.includes("IOPS"))).toBe(true);
  });

  it("recommends action for low hit rate", () => {
    const result = evaluateCachePerformance(DEFAULT_NVME_CACHE, {
      iops: 400000,
      throughputMBps: 3000,
      utilizationPct: 50,
      hitRate: 0.4
    });
    expect(result.healthy).toBe(false);
    expect(result.recommendation).toContain("cache size");
  });
});

// ============================================================================
// Story 241 — Physical tamper alert
// ============================================================================
describe("Story 241 — Physical tamper alert response", () => {
  it("terminates all sessions on HSM tamper", () => {
    const result = processTamperAlert({
      alertId: "tamper-001",
      sensorType: "HSM_TAMPER",
      nodeId: "node-1",
      timestamp: new Date().toISOString(),
      severity: "CRITICAL",
      autoResponse: "TERMINATE_SESSIONS"
    }, 50);
    expect(result.sessionsTerminated).toBe(50);
    expect(result.keysZeroized).toBe(true);
    expect(result.nodeIsolated).toBe(true);
    expect(result.incidentCreated).toBe(true);
  });

  it("does not terminate sessions for non-critical alerts", () => {
    const result = processTamperAlert({
      alertId: "tamper-002",
      sensorType: "POWER_ANOMALY",
      nodeId: "node-2",
      timestamp: new Date().toISOString(),
      severity: "WARNING",
      autoResponse: "ALERT_ONLY"
    }, 30);
    expect(result.sessionsTerminated).toBe(0);
    expect(result.keysZeroized).toBe(false);
    expect(result.incidentCreated).toBe(true);
  });

  it("isolates node on chassis intrusion", () => {
    const result = processTamperAlert({
      alertId: "tamper-003",
      sensorType: "CHASSIS_INTRUSION",
      nodeId: "node-3",
      timestamp: new Date().toISOString(),
      severity: "CRITICAL",
      autoResponse: "LOCKDOWN"
    }, 10);
    expect(result.nodeIsolated).toBe(true);
    expect(result.sessionsTerminated).toBe(10);
  });
});

// ============================================================================
// Story 246 — Hardware auto-detection for GPU optimization
// ============================================================================
describe("Story 246 — GPU thread optimization auto-detect", () => {
  it("detects A100 layout and recommends optimal threading", () => {
    const layout = detectHardwareLayout({
      cpuInfo: { cores: 64, threadsPerCore: 2, numaNodes: 2 },
      gpuInfo: { count: 4, architecture: "Ampere", computeCapability: "8.0", multiprocessors: 108, coresPerMP: 64 }
    });
    expect(layout.gpuTotalCores).toBe(108 * 64);
    expect(layout.recommendedThreadsPerBlock).toBe(128); // 64 cores/MP < 128
    expect(layout.recommendedBlocksPerGrid).toBe(108 * 4);
    expect(layout.maxConcurrentKernels).toBe(64);
  });

  it("adjusts for H100 with larger multiprocessors", () => {
    const layout = detectHardwareLayout({
      cpuInfo: { cores: 96, threadsPerCore: 2, numaNodes: 4 },
      gpuInfo: { count: 8, architecture: "Hopper", computeCapability: "9.0", multiprocessors: 132, coresPerMP: 128 }
    });
    expect(layout.recommendedThreadsPerBlock).toBe(256); // 128 cores/MP >= 128
    expect(layout.gpuTotalCores).toBe(132 * 128);
    expect(layout.maxConcurrentKernels).toBe(128);
  });
});

// ============================================================================
// Story 247 — Block model loading from external hardware
// ============================================================================
describe("Story 247 — Model provenance checking", () => {
  it("allows loading from internal model store", () => {
    const result = validateModelProvenance("federis-mini", "/opt/federis/models/federis-mini-v2");
    expect(result.allowed).toBe(true);
    expect(result.checkType).toBe("PATH");
  });

  it("blocks loading from HuggingFace", () => {
    const result = validateModelProvenance("llama-2", "https://huggingface.co/meta-llama/Llama-2-7b");
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("external source");
  });

  it("blocks loading from Google Cloud Storage", () => {
    const result = validateModelProvenance("gemma", "gs://model-bucket/gemma-2b");
    expect(result.allowed).toBe(false);
  });

  it("blocks unknown sources by default (allowlist)", () => {
    const result = validateModelProvenance("custom", "/tmp/random-model.bin");
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("not in the approved");
  });

  it("allows loading from internal S3 registry", () => {
    const result = validateModelProvenance("federis-ops", "s3://federis-model-registry-internal/federis-ops-v3");
    expect(result.allowed).toBe(true);
  });
});

// ============================================================================
// Story 248 — Visual data flow trace
// ============================================================================
describe("Story 248 — Visual data flow trace", () => {
  it("builds a complete flow trace for successful request", () => {
    const trace = buildDataFlowTrace("req_123", {
      guardrailPassed: true,
      policyPassed: true,
      retrievalExecuted: true,
      inferenceExecuted: true,
      classification: "SECRET"
    });
    expect(trace.nodes.length).toBe(7);
    expect(trace.edges.length).toBe(7);
    expect(trace.summary).toContain("full pipeline");
    expect(trace.nodes.find((n) => n.id === "inference")!.status).toBe("ACTIVE");
  });

  it("shows blocked flow when guardrail rejects", () => {
    const trace = buildDataFlowTrace("req_456", {
      guardrailPassed: false,
      policyPassed: false,
      retrievalExecuted: false,
      inferenceExecuted: false,
      classification: "CONFIDENTIAL"
    });
    expect(trace.summary).toContain("blocked at guardrails");
    expect(trace.nodes.find((n) => n.id === "guardrail")!.status).toBe("BLOCKED");
    expect(trace.nodes.find((n) => n.id === "inference")!.status).toBe("SKIPPED");
  });

  it("shows blocked at policy stage", () => {
    const trace = buildDataFlowTrace("req_789", {
      guardrailPassed: true,
      policyPassed: false,
      retrievalExecuted: false,
      inferenceExecuted: false,
      classification: "SECRET"
    });
    expect(trace.summary).toContain("blocked at policy");
    expect(trace.nodes.find((n) => n.id === "guardrail")!.status).toBe("PASSED");
    expect(trace.nodes.find((n) => n.id === "policy")!.status).toBe("BLOCKED");
  });

  it("marks all edges as encrypted", () => {
    const trace = buildDataFlowTrace("req_enc", {
      guardrailPassed: true,
      policyPassed: true,
      retrievalExecuted: true,
      inferenceExecuted: true,
      classification: "SECRET"
    });
    expect(trace.edges.every((e) => e.encrypted)).toBe(true);
  });
});
