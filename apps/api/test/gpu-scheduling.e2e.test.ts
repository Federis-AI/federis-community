import { ChatConversationSchema } from "@federis/contracts";
import { describe, expect, it } from "vitest";

import { createApp } from "../src/app.js";
import { GpuScheduler, InMemoryGpuModeStore, KEDA_PAUSED_REPLICAS } from "../src/infrastructure/gpu-scheduling.js";
import type { K8sClient } from "../src/infrastructure/k8s-client.js";

// GPU scheduling end to end through the routes: the admin API (Inference
// Providers → GPU Scheduling) and a chat request for a model that isn't
// loaded on an exclusive GPU.

const config = {
  FEDERIS_API_HOST: "0.0.0.0",
  FEDERIS_API_PORT: 4000,
  FEDERIS_RATE_LIMIT_WINDOW_MS: 60_000,
  FEDERIS_RATE_LIMIT_MAX: 50,
  FEDERIS_ALLOWED_ORIGINS: "*",
  FEDERIS_ENABLE_DEMO_FAILURES: false,
  FEDERIS_REQUIRE_SECURE_BOOTSTRAP: true,
  FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
  FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local",
  FEDERIS_CONTROL_PLANE_STORE_MODE: "file" as const,
  FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: true,
  FEDERIS_AUDIT_VAULT_MODE: "memory" as const,
  FEDERIS_AUDIT_VAULT_DIR: ".federis/test-audit",
  FEDERIS_AUDIT_VAULT_ANCHOR_INTERVAL: 1,
  FEDERIS_AUDIT_ANCHOR_SIGNING_MODE: "disabled" as const,
  FEDERIS_AUDIT_ANCHOR_MIRROR_MODE: "disabled" as const,
  FEDERIS_AUDIT_ANCHOR_SIGNING_KEY_SOURCE: "absent" as const,
  FEDERIS_POLICY_ENGINE_MODE: "local" as const,
  FEDERIS_OPA_URL: "http://localhost:8181",
  FEDERIS_OPA_POLICY_PATH: "/v1/data/federis/control_plane/decision",
  FEDERIS_OPA_TIMEOUT_MS: 750,
  FEDERIS_LLM_OBSERVABILITY_MODE: "disabled" as const,
  FEDERIS_LLM_OBSERVABILITY_TIMEOUT_MS: 750,
  FEDERIS_AUTH_MODE: "disabled" as const,
  FEDERIS_ALLOW_LOCAL_AUTH_BYPASS: true,
  FEDERIS_DEMO_ANALYST_USERNAME: "employee",
  FEDERIS_DEMO_ANALYST_PASSWORD: "employee-test-password",
  FEDERIS_DEMO_ADMIN_USERNAME: "manager",
  FEDERIS_DEMO_ADMIN_PASSWORD: "manager-test-password"
};

// No multimodal gateway: whatever works below is served by the model.
const chatCapabilityConfig = {
  FEDERIS_CHAT_MULTIMODAL_PROVIDER_MODE: "disabled",
  FEDERIS_CHAT_PUBLIC_WEB_SEARCH_MODE: "disabled",
  FEDERIS_CHAT_ARTIFACT_STORE_MODE: "memory",
  FEDERIS_CHAT_MAX_UPLOAD_BYTES: 1_048_576
};

const NAMESPACE = "inference-services";
const NODE = "gpu-node-1";

type FakeDeployment = { name: string; replicas: number; gpuMemoryGiB?: number; modelId: string };

const fakeCluster = (deployments: FakeDeployment[], cardMiB = 23_028) => {
  const events: string[] = [];
  const paused = new Map<string, string>();
  const byName = new Map(deployments.map((deployment) => [deployment.name, { ...deployment }]));
  const raw = (deployment: FakeDeployment) => ({
    metadata: {
      name: deployment.name,
      namespace: NAMESPACE,
      annotations: {
        "federis.ai/model-id": deployment.modelId,
        ...(deployment.gpuMemoryGiB !== undefined ? { "federis.ai/gpu-memory-gib": String(deployment.gpuMemoryGiB) } : {})
      }
    },
    spec: {
      replicas: deployment.replicas,
      template: {
        spec: {
          nodeSelector: { "kubernetes.io/hostname": NODE },
          containers: [{ resources: { limits: { "nvidia.com/gpu": "1" } } }]
        }
      }
    },
    status: { readyReplicas: deployment.replicas }
  });
  const client = {
    listNode: async () => ({
      items: [
        {
          metadata: { name: NODE, labels: { "nvidia.com/gpu.product": "NVIDIA-A10G", "nvidia.com/gpu.memory": String(cardMiB), "nvidia.com/gpu.count": "1" } },
          status: { capacity: { "nvidia.com/gpu": "3" }, allocatable: { "nvidia.com/gpu": "3" } }
        }
      ]
    }),
    listNamespacedDeployment: async () => ({ items: [...byName.values()].map(raw) }),
    listNamespacedPod: async (_namespace: string, selector?: string) => {
      const app = selector?.startsWith("app=") ? selector.slice(4) : undefined;
      return {
        items: [...byName.values()]
          .filter((deployment) => deployment.replicas > 0 && (!app || deployment.name === app))
          .map((deployment) => ({ metadata: { labels: { app: deployment.name } }, spec: { nodeName: NODE } }))
      };
    },
    readNamespacedDeployment: async (_namespace: string, name: string) => raw(byName.get(name)!),
    patchNamespacedDeployment: async (_namespace: string, name: string, patch: { spec?: { replicas?: number } }) => {
      const deployment = byName.get(name)!;
      if (patch.spec?.replicas !== undefined) {
        deployment.replicas = patch.spec.replicas;
        events.push(`${name}=${patch.spec.replicas}`);
      }
      return {};
    },
    mergePatchNamespacedCustomObject: async (_g: string, _v: string, _ns: string, _plural: string, name: string, patch: { metadata: { annotations: Record<string, string> } }) => {
      paused.set(name, patch.metadata.annotations[KEDA_PAUSED_REPLICAS]!);
      return {};
    }
  } as unknown as K8sClient;
  return { client, events, paused, deployments: byName };
};


const MODEL = "federis-secure-mini";

const setup = async (deployments: FakeDeployment[]) => {
  const cluster = fakeCluster(deployments);
  const store = new InMemoryGpuModeStore();
  const gpuScheduler = new GpuScheduler({ client: cluster.client, store, defaultMode: "SHARED", namespaces: [NAMESPACE], pollIntervalMs: 1 });
  const app = createApp({ config, chatCapabilityConfig, gpuScheduler });
  const login = async (username: string, password: string) =>
    ({
      authorization: `Bearer ${((await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password } })).json() as { accessToken: string }).accessToken}`
    });
  return { app, cluster, store, admin: await login("manager", "manager-test-password"), employee: await login("employee", "employee-test-password") };
};

describe("GPU scheduling admin API", () => {
  it("lists each GPU with its mode and models, and switches it to exclusive keeping the chosen model", async () => {
    const { app, cluster, admin } = await setup([
      { name: "triton-model-llama", replicas: 1, gpuMemoryGiB: 4, modelId: "llama" },
      { name: "triton-model-qwen", replicas: 1, gpuMemoryGiB: 7, modelId: "qwen" }
    ]);
    try {
      const listed = await app.inject({ method: "GET", url: "/api/admin/gpu/scheduling", headers: admin });
      expect(listed.statusCode).toBe(200);
      const node = (listed.json() as { nodes: Array<{ nodeName: string; mode: string; modeSource: string; runningGiB: number; residents: unknown[] }> }).nodes[0]!;
      expect(node).toMatchObject({ nodeName: NODE, mode: "SHARED", modeSource: "default", runningGiB: 11 });
      expect(node.residents).toHaveLength(2);

      const changed = await app.inject({
        method: "PUT",
        url: `/api/admin/gpu/scheduling/nodes/${NODE}/mode`,
        headers: admin,
        payload: { mode: "EXCLUSIVE", keepLoaded: "triton-model-qwen" }
      });
      expect(changed.statusCode).toBe(200);
      expect(changed.json()).toMatchObject({ warning: expect.any(String), node: { mode: "EXCLUSIVE", modeSource: "setting" } });
      expect(cluster.deployments.get("triton-model-llama")!.replicas).toBe(0);
      expect(
        app.platform.auditVault.listAll().some((event) => event.type === "admin_setting_changed" && event.summary.includes("exclusive mode"))
      ).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("refuses to run a model that doesn't fit on a shared GPU, and lets the admin set an unknown budget", async () => {
    const { app, admin } = await setup([
      { name: "triton-model-flux", replicas: 1, gpuMemoryGiB: 20.6, modelId: "flux" },
      { name: "triton-model-legacy", replicas: 0, modelId: "legacy" }
    ]);
    try {
      const refused = await app.inject({ method: "POST", url: "/api/admin/gpu/scheduling/models/triton-model-legacy/scale", headers: admin, payload: { replicas: 1 } });
      expect(refused.statusCode).toBe(409);
      expect((refused.json() as { error: string }).error).toContain("GPU memory unknown");
      const budget = await app.inject({ method: "PUT", url: "/api/admin/gpu/scheduling/models/triton-model-legacy/budget", headers: admin, payload: { gpuMemoryGiB: 1.5 } });
      expect(budget.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("is for platform admins and DevOps only", async () => {
    const { app, employee } = await setup([]);
    try {
      expect((await app.inject({ method: "GET", url: "/api/admin/gpu/scheduling", headers: employee })).statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });
});

describe("a chat request for a model that isn't loaded on an exclusive GPU", () => {
  it("answers 503 with Retry-After and loads the model, unloading the one that was there", async () => {
    const { app, cluster, store, employee } = await setup([
      { name: "triton-model-flux", replicas: 1, gpuMemoryGiB: 20.6, modelId: "flux" },
      { name: "triton-model-mini", replicas: 0, gpuMemoryGiB: 4, modelId: MODEL }
    ]);
    await store.set(NODE, "EXCLUSIVE", "admin");
    try {
      const conversation = ChatConversationSchema.parse(
        (await app.inject({ method: "POST", url: "/api/chat/conversations", headers: employee, payload: { title: "GPU", model: MODEL } })).json()
      );
      const response = await app.inject({
        method: "POST",
        url: `/api/chat/conversations/${conversation.id}/messages`,
        headers: employee,
        payload: { content: "What is KYC?", model: MODEL, classification: "CONFIDENTIAL" }
      });

      expect(response.statusCode).toBe(503);
      expect(response.headers["retry-after"]).toBe("180");
      expect(response.json()).toMatchObject({ errorCode: "FEDERIS-MODEL-LOADING", modelId: MODEL, retryAfterSeconds: 180 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(cluster.events).toEqual(["triton-model-flux=0", "triton-model-mini=1"]);
      expect(cluster.paused.get("triton-model-mini")).toBe("1");
    } finally {
      await app.close();
    }
  });
});
