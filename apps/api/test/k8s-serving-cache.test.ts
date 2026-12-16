/**
 * A served model's persistent weights cache lives exactly as long as the
 * model: deleted with it (purge, failed deploy), kept across a redeploy.
 */
import { describe, expect, it, vi } from "vitest";

import type { K8sClient } from "../src/infrastructure/k8s-client.js";
import { applyServingResources, modelCacheClaimName, removeServedResource } from "../src/infrastructure/k8s-serving-helpers.js";

const fakeClient = (options: { deploymentExists?: boolean } = {}) => {
  let deployments = options.deploymentExists ? 1 : 0;
  const client = {
    createNamespacedPersistentVolumeClaim: vi.fn(async () => ({})),
    deleteNamespacedPersistentVolumeClaim: vi.fn(async () => ({})),
    createNamespacedDeployment: vi.fn(async () => {
      if (deployments > 0) throw Object.assign(new Error("already exists"), { statusCode: 409 });
      deployments += 1;
      return {};
    }),
    deleteNamespacedDeployment: vi.fn(async () => {
      deployments = 0;
      return {};
    }),
    createNamespacedService: vi.fn(async () => ({})),
    deleteNamespacedService: vi.fn(async () => ({})),
    createNamespacedCustomObject: vi.fn(async () => ({})),
    deleteNamespacedCustomObject: vi.fn(async () => ({})),
    listNamespacedPod: vi.fn(async () => ({ items: [{ status: { phase: "Running", containerStatuses: [{ ready: true }] } }] }))
  };
  return client;
};

const deployment = { metadata: { name: "model-factory-x" }, spec: { template: { spec: { containers: [] } } } };

describe("served model weights cache", () => {
  it("deletes the cache with the model", async () => {
    const client = fakeClient();
    await removeServedResource(client as unknown as K8sClient, "inference-services", "model-factory-x");
    expect(client.deleteNamespacedPersistentVolumeClaim).toHaveBeenCalledWith("inference-services", modelCacheClaimName("model-factory-x"));
  });

  it("creates the cache on first deploy and keeps it when the same model is redeployed", async () => {
    const client = fakeClient({ deploymentExists: true });
    await applyServingResources(client as unknown as K8sClient, "inference-services", "model-factory-x", deployment, 8000, { cacheGiB: 20 });
    expect(client.createNamespacedPersistentVolumeClaim).toHaveBeenCalled();
    // The 409 redeploy path removed the old Deployment but not the cache.
    expect(client.deleteNamespacedDeployment).toHaveBeenCalled();
    expect(client.deleteNamespacedPersistentVolumeClaim).not.toHaveBeenCalled();
  });

  it("creates no claim when no cache is requested", async () => {
    const client = fakeClient();
    await applyServingResources(client as unknown as K8sClient, "inference-services", "model-factory-x", deployment, 8000);
    expect(client.createNamespacedPersistentVolumeClaim).not.toHaveBeenCalled();
  });
});
