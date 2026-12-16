import { describe, expect, it } from "vitest";

import {
  TaurusSimulationProviderRegistry,
  createTaurusSimulationProviderSuite,
  runProviderConformance,
  type ProviderExecutionContext
} from "../src/index.js";

const context = (
  providerId: string,
  tenantId = "tenant-a",
  idempotencyKey = `simulation-${providerId}-0001`
): ProviderExecutionContext => ({
  tenantId,
  actorId: "operator-a",
  requestId: `request-${providerId}`,
  traceId: `trace-${providerId}`,
  operationId: `operation-${providerId}`,
  idempotencyKey,
  purpose: "Validate the deterministic TaurusCloud integration simulator.",
  metadata: { simulation: true }
});

describe("TaurusCloud provider simulation suite", () => {
  it("covers every planned replaceable integration family", () => {
    const providers = createTaurusSimulationProviderSuite();

    expect(providers.map((provider) => provider.simulationKind)).toEqual([
      "COMPUTE",
      "KUBERNETES",
      "BMC",
      "GPU",
      "STORAGE",
      "NETWORK",
      "INFERENCE",
      "IDENTITY",
      "KEYS",
      "OBSERVABILITY",
      "METERING",
      "BILLING_EXPORT",
      "SUPPORT",
      "WORKSPACE",
      "KNOWLEDGE"
    ]);
    providers.forEach((provider) => {
      expect(provider.descriptor).toMatchObject({
        external: true,
        licenseId: "MIT",
        deploymentProfiles: ["local-demo", "test"]
      });
    });
  });

  it("passes provider conformance for the full suite", async () => {
    const results = await Promise.all(
      createTaurusSimulationProviderSuite().map((provider) => {
        const action = provider.descriptor.capabilities.find(
          (capability) => capability !== "state.reconcile"
        );
        if (!action) throw new Error("Simulator has no executable action.");
        return runProviderConformance({
          provider,
          request: {
            action,
            resourceId: `resource-${provider.descriptor.id}`,
            parameters: {}
          },
          desiredStateId: `desired-${provider.descriptor.id}`,
          context: context(provider.descriptor.id)
        });
      })
    );

    expect(results).toHaveLength(15);
    expect(results.every((result) => result.passed)).toBe(true);
  });

  it("is tenant-isolated, idempotent, and redacts secret-like attributes", async () => {
    const provider = createTaurusSimulationProviderSuite().find(
      (candidate) => candidate.simulationKind === "IDENTITY"
    );
    if (!provider) throw new Error("Identity simulator is unavailable.");
    const executionContext = context(provider.descriptor.id);
    const request = {
      action: "identity.service-account.issue",
      resourceId: "service-account-a",
      parameters: {
        displayName: "Automation",
        clientSecret: "must-not-leak"
      }
    };

    const first = await provider.execute(request, executionContext);
    const replay = await provider.execute(request, executionContext);

    expect(first.idempotentReplay).toBe(false);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.stateRevision).toBe(first.stateRevision);
    expect(JSON.stringify(first)).not.toContain("must-not-leak");
    expect(first.resource.attributes).toMatchObject({
      displayName: "Automation",
      clientSecret: "[REDACTED]"
    });
    expect(provider.listResources("tenant-a")).toHaveLength(1);
    expect(provider.listResources("tenant-b")).toEqual([]);

    await expect(
      provider.execute(
        {
          ...request,
          resourceId: "service-account-b"
        },
        executionContext
      )
    ).rejects.toMatchObject({
      details: { code: "RESOURCE_CONFLICT", retryable: false }
    });
  });

  it("supports explicit failure injection without mislabelling evidence", async () => {
    const provider = createTaurusSimulationProviderSuite()[0];
    if (!provider) throw new Error("Compute simulator is unavailable.");

    await expect(
      provider.execute(
        {
          action: "compute.instance.create",
          resourceId: "compute-a",
          parameters: {},
          failureMode: "RETRYABLE"
        },
        context(provider.descriptor.id)
      )
    ).rejects.toMatchObject({
      details: {
        code: "DEPENDENCY_UNAVAILABLE",
        retryable: true
      }
    });
    expect(provider.listEvents("tenant-a")).toMatchObject([
      { outcome: "FAILED", action: "compute.instance.create" }
    ]);
  });

  it("resets only the requested tenant across the registry", async () => {
    const registry = new TaurusSimulationProviderRegistry();
    const provider = registry.get("sim-metering");
    if (!provider) throw new Error("Metering simulator is unavailable.");
    await provider.execute(
      { action: "usage.emit", resourceId: "usage-a", parameters: {} },
      context(provider.descriptor.id, "tenant-a")
    );
    await provider.execute(
      { action: "usage.emit", resourceId: "usage-b", parameters: {} },
      context(provider.descriptor.id, "tenant-b", "simulation-metering-b")
    );

    registry.reset("tenant-a");

    expect(provider.listResources("tenant-a")).toEqual([]);
    expect(provider.listResources("tenant-b")).toHaveLength(1);
  });
});
