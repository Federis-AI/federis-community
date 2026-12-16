import { describe, expect, it } from "vitest";

import {
  FakeFederisProvider,
  FederisProviderError,
  ProviderErrorDetailsSchema,
  runProviderConformance,
  type ProviderEvidence,
  type ProviderExecutionContext
} from "../src/index.js";

const context: ProviderExecutionContext = {
  tenantId: "tenant-taurus",
  actorId: "operator-1",
  requestId: "request-1",
  traceId: "trace-1",
  operationId: "operation-1",
  idempotencyKey: "hardware-import-0001",
  purpose: "Import a hardware asset into the TaurusCloud lab.",
  metadata: {}
};

const buildEvidence = (): ProviderEvidence => ({
  evidenceId: "evidence-1",
  providerId: "fake-redfish",
  operationId: context.operationId,
  tenantId: context.tenantId,
  evidenceType: "hardware.inventory",
  collectedAt: new Date().toISOString(),
  contentHash: "sha256:deterministic",
  verified: true,
  metadata: {}
});

describe("provider SDK", () => {
  it("validates a complete external provider contract", async () => {
    const provider = new FakeFederisProvider<
      { assetId: string },
      { assetId: string; state: "DISCOVERED" | "RECONCILED" }
    >({
      descriptor: {
        id: "fake-redfish",
        kind: "bmc",
        displayName: "Deterministic Redfish Provider",
        version: "1.0.0",
        implementation: "test",
        capabilities: ["hardware.read", "hardware.reconcile"],
        deploymentProfiles: ["local-demo", "hardware-lab"],
        licenseId: "Apache-2.0",
        external: true,
        evidenceTypes: ["hardware.inventory"]
      },
      execute: async (request: { assetId: string }) => ({
        assetId: request.assetId,
        state: "DISCOVERED" as const
      }),
      reconcile: async (desiredStateId: string) => ({
        assetId: desiredStateId,
        state: "RECONCILED" as const
      }),
      collectEvidence: async () => [buildEvidence()]
    });

    const result = await runProviderConformance({
      provider,
      request: { assetId: "asset-1" },
      desiredStateId: "asset-1",
      context
    });

    expect(result.passed).toBe(true);
    expect(result.checks).toHaveLength(6);
    expect(provider.calls.map((call) => call.method)).toEqual([
      "execute",
      "reconcile"
    ]);
  });

  it("rejects mismatched evidence boundaries", async () => {
    const provider = new FakeFederisProvider({
      descriptor: {
        id: "fake-redfish",
        kind: "bmc",
        displayName: "Broken Evidence Provider",
        version: "1.0.0",
        implementation: "test",
        capabilities: ["hardware.read"],
        deploymentProfiles: ["hardware-lab"],
        licenseId: "Apache-2.0",
        external: true,
        evidenceTypes: ["hardware.inventory"]
      },
      execute: async () => ({ state: "DISCOVERED" as const }),
      reconcile: async () => ({ state: "DISCOVERED" as const }),
      collectEvidence: async () => [
        { ...buildEvidence(), tenantId: "another-tenant" }
      ]
    });

    const result = await runProviderConformance({
      provider,
      request: { assetId: "asset-1" },
      desiredStateId: "asset-1",
      context
    });

    expect(result.passed).toBe(false);
    expect(
      result.checks.find((check) => check.name === "evidence")
    ).toMatchObject({ passed: false });
  });

  it("provides a safe structured provider error", () => {
    const details = ProviderErrorDetailsSchema.parse({
      code: "DEPENDENCY_UNAVAILABLE",
      providerId: "redfish-lab",
      retryable: true,
      safeMessage: "The hardware management service is unavailable.",
      retryAfterMs: 30_000,
      metadata: {}
    });
    const error = new FederisProviderError(details);

    expect(error.message).toBe(details.safeMessage);
    expect(error.details.retryable).toBe(true);
    expect(error.name).toBe("FederisProviderError");
  });
});
