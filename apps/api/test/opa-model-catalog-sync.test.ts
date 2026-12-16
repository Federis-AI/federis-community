import { describe, expect, it, vi, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";

// Defaults to "not running in a real cluster" (existsSync -> false) so every
// pre-existing test below — none of which know or care about the
// multi-replica-discovery path added alongside this mock — keeps exercising
// exactly the old single-target fallback behavior. Only the dedicated
// "discovers every OPA replica pod" tests further down override this.
const existsSyncMock = vi.fn().mockReturnValue(false);
vi.mock("node:fs", () => ({ existsSync: (...args: unknown[]) => existsSyncMock(...args) }));

const listNamespacedPodMock = vi.fn();
vi.mock("../src/infrastructure/k8s-client.js", () => ({
  IN_CLUSTER_TOKEN: "/var/run/secrets/kubernetes.io/serviceaccount/token",
  // A plain arrow-function implementation can't be used as a constructor
  // (real `new` semantics) — vitest warns about this and `new K8sClient()`
  // silently doesn't produce the object below unless mockImplementation is
  // itself a real function.
  K8sClient: vi.fn().mockImplementation(function () {
    return { listNamespacedPod: (...args: unknown[]) => listNamespacedPodMock(...args) };
  })
}));

import { opaReplicaTransport, opaReplicasHost, resolveOpaSyncTargets, syncModelCatalogToOpa } from "../src/routes/admin.js";

afterEach(() => {
  existsSyncMock.mockReturnValue(false);
  listNamespacedPodMock.mockReset();
});

const buildApp = (
  models: Array<Record<string, unknown>>,
  overrides?: { policyEngineMode?: "local" | "opa"; opaUrl?: string }
): FastifyInstance =>
  ({
    config: {
      FEDERIS_POLICY_ENGINE_MODE: overrides?.policyEngineMode ?? "opa",
      FEDERIS_OPA_URL: overrides?.opaUrl ?? "http://opa.local:8181",
      FEDERIS_OPA_DATA_PATH: "/v1/data/federis/policies",
      FEDERIS_OPA_DATA_SYNC_TIMEOUT_MS: 5_000
    },
    log: { warn: vi.fn() },
    platform: {
      adminRegistry: {
        getModelCatalog: vi.fn().mockResolvedValue({
          catalogVersion: "test",
          updatedAt: "2026-01-01T00:00:00.000Z",
          models
        })
      }
    }
  }) as unknown as FastifyInstance;

describe("syncModelCatalogToOpa", () => {
  it("never lets an older catalog snapshot land last when deploys overlap — the final push carries every model", async () => {
    const live = { status: "APPROVED", mrmf: { lifecycleState: "ACTIVE" } };
    const models: Array<Record<string, unknown>> = [];
    let releaseFirst: (() => void) | undefined;
    const bodies: string[] = [];
    const fetcher = vi.fn(async (_url: unknown, init: { body: string }) => {
      bodies.push(init.body);
      if (bodies.length === 1) await new Promise<void>((resolve) => (releaseFirst = resolve));
      return { ok: true };
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp([]);
      (app.platform.adminRegistry.getModelCatalog as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
        catalogVersion: "test",
        updatedAt: "2026-01-01T00:00:00.000Z",
        models: [...models]
      }));
      // Deploy A: its push is in flight (OPA slow to answer).
      models.push({ id: "model-a", ...live });
      const first = syncModelCatalogToOpa(app);
      await vi.waitFor(() => expect(bodies).toHaveLength(1));
      // Deploys B and C finish meanwhile: one push queued behind A's, not two.
      models.push({ id: "model-b", ...live });
      const second = syncModelCatalogToOpa(app);
      models.push({ id: "model-c", ...live });
      const third = syncModelCatalogToOpa(app);
      releaseFirst!();
      await Promise.all([first, second, third]);

      expect(bodies).toHaveLength(2);
      expect(Object.keys(JSON.parse(bodies[0]!))).toEqual(["model-a"]);
      expect(Object.keys(JSON.parse(bodies[1]!)).sort()).toEqual(["model-a", "model-b", "model-c"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does nothing when the policy engine is not in opa mode", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    try {
      await syncModelCatalogToOpa(buildApp([], { policyEngineMode: "local" }));
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("publishes only catalog-approved, live models to the OPA data endpoint", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp([
        // Not hardcoded in federis-control-plane.rego's model_policies map —
        // exactly the class of model that was silently denied before this fix.
        { id: "federis-azure-deepseek-r1-india", status: "APPROVED", mrmf: { lifecycleState: "ACTIVE" } },
        { id: "federis-azure-phi4-india", status: "APPROVED", mrmf: { lifecycleState: "ACTIVE" } },
        { id: "federis-candidate-model", status: "CANDIDATE", mrmf: { lifecycleState: "ACTIVE" } },
        { id: "federis-decommissioned-model", status: "APPROVED", mrmf: { lifecycleState: "DECOMMISSIONED" } },
        { id: "federis-inactive-model", status: "APPROVED", mrmf: { lifecycleState: "INACTIVE" } },
        {
          id: "federis-suspended-model",
          status: "APPROVED",
          mrmf: { lifecycleState: "ACTIVE", productionSuspended: true }
        }
      ]);

      await syncModelCatalogToOpa(app);

      expect(fetcher).toHaveBeenCalledTimes(1);
      const [url, init] = fetcher.mock.calls[0]!;
      expect(String(url)).toBe(
        "http://opa.local:8181/v1/data/federis/policies/model_catalog"
      );
      expect(init.method).toBe("PUT");
      const body = JSON.parse(init.body);
      expect(Object.keys(body).sort()).toEqual([
        "federis-azure-deepseek-r1-india",
        "federis-azure-phi4-india"
      ]);
      expect(body["federis-azure-deepseek-r1-india"]).toEqual({
        policy_id: "policy_governed_model_ledger",
        approved_roles: [
          "ANALYST_L2",
          "COMMANDER_OPS",
          "POLICY_ADMIN",
          "AUDIT_OFFICER",
          "INTELLIGENCE_REVIEWER"
        ],
        max_classification: "TOP_SECRET"
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("publishes an empty map when nothing in the catalog is live-approved (clears stale entries)", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetcher);
    try {
      await syncModelCatalogToOpa(buildApp([]));
      const [, init] = fetcher.mock.calls[0]!;
      expect(JSON.parse(init.body)).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("logs a warning, does not throw, and reports the failure to the caller when OPA is unreachable", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("connection refused"));
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp([{ id: "m1", status: "APPROVED", mrmf: { lifecycleState: "ACTIVE" } }]);
      // Used to resolve undefined, silently swallowing the failure — a
      // caller (model-builds.ts's /deploy and /pull-and-deploy) had no way
      // to know OPA still held a stale catalog and would go on denying the
      // "just deployed" model. Now the result is returned so it can be
      // surfaced instead.
      await expect(syncModelCatalogToOpa(app)).resolves.toEqual({
        synced: false,
        reason: "unreachable",
        detail: "connection refused"
      });
      expect(app.log.warn).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("logs a warning, does not throw, and reports the failure to the caller when OPA returns a non-OK response", async () => {
    const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    vi.stubGlobal("fetch", fetcher);
    try {
      const app = buildApp([{ id: "m1", status: "APPROVED", mrmf: { lifecycleState: "ACTIVE" } }]);
      await expect(syncModelCatalogToOpa(app)).resolves.toEqual({
        synced: false,
        reason: "gateway_error",
        detail: "HTTP 500"
      });
      expect(app.log.warn).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("resolveOpaSyncTargets", () => {
    it("falls back to the single configured OPA URL outside a real cluster (existsSync false)", async () => {
      const app = buildApp([]);
      await expect(resolveOpaSyncTargets(app)).resolves.toEqual(["http://opa.local:8181"]);
      expect(listNamespacedPodMock).not.toHaveBeenCalled();
    });

    it("resolves every Running OPA replica pod's own IP when in a real cluster", async () => {
      existsSyncMock.mockReturnValue(true);
      listNamespacedPodMock.mockResolvedValue({
        items: [
          { status: { phase: "Running", podIP: "10.42.0.161" } },
          { status: { phase: "Running", podIP: "10.42.2.51" } },
          // Excluded: no IP yet (still scheduling) and a Terminating pod —
          // pushing to either would just be a wasted, possibly-hanging call.
          { status: { phase: "Pending" } },
          { status: { phase: "Terminating", podIP: "10.42.4.9" } }
        ]
      });

      const app = buildApp([]);
      await expect(resolveOpaSyncTargets(app)).resolves.toEqual([
        "http://10.42.0.161:8181",
        "http://10.42.2.51:8181"
      ]);
      expect(listNamespacedPodMock).toHaveBeenCalledWith("federis-system", "app=federis-opa");
    });

    it("falls back to the single configured OPA URL when no Running pod has an IP yet", async () => {
      existsSyncMock.mockReturnValue(true);
      listNamespacedPodMock.mockResolvedValue({ items: [{ status: { phase: "Pending" } }] });

      const app = buildApp([]);
      await expect(resolveOpaSyncTargets(app)).resolves.toEqual(["http://opa.local:8181"]);
    });

    it("logs a warning and falls back to the single configured OPA URL when pod discovery itself fails", async () => {
      existsSyncMock.mockReturnValue(true);
      listNamespacedPodMock.mockRejectedValue(new Error("forbidden"));

      const app = buildApp([]);
      await expect(resolveOpaSyncTargets(app)).resolves.toEqual(["http://opa.local:8181"]);
      expect(app.log.warn).toHaveBeenCalled();
    });
  });

  it("PUTs the catalog to every discovered OPA replica, not just one, and still succeeds if only some fail", async () => {
    existsSyncMock.mockReturnValue(true);
    listNamespacedPodMock.mockResolvedValue({
      items: [
        { status: { phase: "Running", podIP: "10.42.0.161" } },
        { status: { phase: "Running", podIP: "10.42.2.51" } }
      ]
    });
    // Exactly the real bug this fix addresses: one replica already has the
    // update applied (e.g. from a prior sync) and answers fine; the other
    // never got it until now. The overall sync should still report success,
    // since it reached every replica this time.
    const fetcher = vi.fn().mockImplementation((url: URL | string) =>
      String(url).includes("10.42.0.161")
        ? Promise.resolve({ ok: true })
        : Promise.resolve({ ok: true })
    );
    vi.stubGlobal("fetch", fetcher);
    // Replicas are reached through opaReplicaTransport (pod IP + headless Host).
    const replicaPut = vi.spyOn(opaReplicaTransport, "put").mockImplementation(async (url, host, body) => {
      const response = (await fetcher(url, { method: "PUT", body, headers: { host } })) as { ok: boolean; status?: number };
      return response.ok ? 200 : response.status ?? 500;
    });
    try {
      const app = buildApp([{ id: "m1", status: "APPROVED", mrmf: { lifecycleState: "ACTIVE" } }]);
      await expect(syncModelCatalogToOpa(app)).resolves.toEqual({ synced: true });
      expect(fetcher).toHaveBeenCalledTimes(2);
      const calledUrls = fetcher.mock.calls.map((call: unknown[]) => String(call[0])).sort();
      expect(calledUrls).toEqual([
        "http://10.42.0.161:8181/v1/data/federis/policies/model_catalog",
        "http://10.42.2.51:8181/v1/data/federis/policies/model_catalog"
      ]);
      // Through the mesh: the headless Service as Host, derived from FEDERIS_OPA_URL.
      expect(fetcher.mock.calls.every((call: unknown[]) => (call[1] as { headers: { host: string } }).headers.host === "opa-replicas.local:8181")).toBe(true);
    } finally {
      replicaPut.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("reports a partial failure (logged) but still succeeds when at least one OPA replica accepted the update", async () => {
    existsSyncMock.mockReturnValue(true);
    listNamespacedPodMock.mockResolvedValue({
      items: [
        { status: { phase: "Running", podIP: "10.42.0.161" } },
        { status: { phase: "Running", podIP: "10.42.2.51" } }
      ]
    });
    const fetcher = vi.fn().mockImplementation((url: URL | string) =>
      String(url).includes("10.42.0.161")
        ? Promise.resolve({ ok: true })
        : Promise.reject(new Error("connection refused"))
    );
    vi.stubGlobal("fetch", fetcher);
    // Replicas are reached through opaReplicaTransport (pod IP + headless Host).
    const replicaPut = vi.spyOn(opaReplicaTransport, "put").mockImplementation(async (url, host, body) => {
      const response = (await fetcher(url, { method: "PUT", body, headers: { host } })) as { ok: boolean; status?: number };
      return response.ok ? 200 : response.status ?? 500;
    });
    try {
      const app = buildApp([{ id: "m1", status: "APPROVED", mrmf: { lifecycleState: "ACTIVE" } }]);
      await expect(syncModelCatalogToOpa(app)).resolves.toEqual({ synced: true });
      expect(app.log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ failedCount: 1, totalCount: 2 }),
        "Model catalog synced to some, but not all, OPA replicas"
      );
    } finally {
      replicaPut.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("reports failure only when every discovered OPA replica rejects the update", async () => {
    existsSyncMock.mockReturnValue(true);
    listNamespacedPodMock.mockResolvedValue({
      items: [
        { status: { phase: "Running", podIP: "10.42.0.161" } },
        { status: { phase: "Running", podIP: "10.42.2.51" } }
      ]
    });
    const fetcher = vi.fn().mockResolvedValue({ ok: false, status: 503 });
    vi.stubGlobal("fetch", fetcher);
    // Replicas are reached through opaReplicaTransport (pod IP + headless Host).
    const replicaPut = vi.spyOn(opaReplicaTransport, "put").mockImplementation(async (url, host, body) => {
      const response = (await fetcher(url, { method: "PUT", body, headers: { host } })) as { ok: boolean; status?: number };
      return response.ok ? 200 : response.status ?? 500;
    });
    try {
      const app = buildApp([{ id: "m1", status: "APPROVED", mrmf: { lifecycleState: "ACTIVE" } }]);
      await expect(syncModelCatalogToOpa(app)).resolves.toEqual({
        synced: false,
        reason: "gateway_error",
        detail: "HTTP 503"
      });
    } finally {
      replicaPut.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe("opaReplicasHost", () => {
  it("names the headless Service next to FEDERIS_OPA_URL's Service", () => {
    expect(opaReplicasHost("http://federis-opa.federis-system.svc.cluster.local:8181")).toBe(
      "federis-opa-replicas.federis-system.svc.cluster.local:8181"
    );
  });
});

describe("opaReplicaTransport", () => {
  it("really sends the headless Service as the Host header (fetch drops a Host override)", async () => {
    const { createServer } = await import("node:http");
    let seen: { host?: string; method?: string; body: string } = { body: "" };
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        seen = { host: req.headers.host, method: req.method, body };
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const status = await opaReplicaTransport.put(
        new URL(`http://127.0.0.1:${port}/v1/data/federis/policies/model_catalog`),
        "federis-opa-replicas.federis-system.svc.cluster.local:8181",
        '{"m1":{}}',
        5_000
      );
      expect(status).toBe(204);
      expect(seen).toEqual({ host: "federis-opa-replicas.federis-system.svc.cluster.local:8181", method: "PUT", body: '{"m1":{}}' });
    } finally {
      server.close();
    }
  });
});
