import { describe, expect, it, vi } from "vitest";
import { ModelMrmfMetadataSchema, type ApprovedModelCatalog } from "@federis/contracts";

import { CatalogSync } from "../src/catalog-sync.js";

const SOURCE_URL = "http://federis-api.test/internal/inference-gateway/model-catalog";

const model = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  displayName: id,
  status: "APPROVED" as const,
  runtimeTarget: "mock" as const,
  providerModelId: id,
  tensorParallelSize: 1,
  pipelineParallelSize: 1,
  minClearance: "PUBLIC" as const,
  approvedBy: "Federis Runtime Tests",
  approvedAt: "2026-09-25T00:00:00.000Z",
  accessScope: "RESTRICTED" as const,
  notes: [],
  mrmf: ModelMrmfMetadataSchema.parse({ lifecycleState: "ACTIVE" }),
  ...extra
});
const catalogOf = (...models: ReturnType<typeof model>[]): ApprovedModelCatalog =>
  ({ catalogVersion: "t", updatedAt: "2026-09-25T00:00:00.000Z", models }) as ApprovedModelCatalog;

const ok = (revision: number, catalog: unknown) =>
  new Response(JSON.stringify({ revision, catalog }), {
    status: 200,
    headers: { "content-type": "application/json", etag: `"${revision}"` }
  });
const notModified = () => new Response(null, { status: 304 });

const setup = (
  fetcher: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
  overrides: Partial<ConstructorParameters<typeof CatalogSync>[0]> = {}
) => {
  let now = 1_000_000;
  const logs: Record<string, unknown>[] = [];
  const sync = new CatalogSync({
    bootstrap: catalogOf(model("static-model")),
    sourceUrl: SOURCE_URL,
    authToken: "gateway-secret",
    pollIntervalMs: 1_000,
    maxAgeMs: 10_000,
    fetcher: fetcher as typeof fetch,
    now: () => now,
    log: (event) => logs.push(event),
    ...overrides
  });
  return { sync, logs, advance: (ms: number) => (now += ms) };
};

describe("CatalogSync", () => {
  it("requires maxAgeMs in authoritative mode", () => {
    expect(
      () =>
        new CatalogSync({
          bootstrap: catalogOf(),
          sourceUrl: SOURCE_URL,
          pollIntervalMs: 1_000,
          fetcher: fetch
        })
    ).toThrow(/maxAgeMs/);
  });

  it("static mode serves the bootstrap and never fetches", async () => {
    const fetcher = vi.fn();
    const sync = new CatalogSync({ bootstrap: catalogOf(model("a")), pollIntervalMs: 1_000, fetcher });
    expect(sync.state()).toBe("static");
    expect(sync.servable()).toBe(true);
    expect(await sync.refresh("push")).toBe("static");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("bootstrap is revision 0: uninitialized and not servable until the first pull", async () => {
    const { sync } = setup(async () => ok(5, catalogOf(model("live"))));
    expect(sync.state()).toBe("uninitialized");
    expect(sync.servable()).toBe(false);
    expect(await sync.refresh("startup")).toBe("installed");
    expect(sync.state()).toBe("live");
    expect(sync.currentRevision()).toBe(5);
    expect(sync.current().models.map((m) => m.id)).toEqual(["live"]);
  });

  it("revalidates with If-None-Match and treats 304 as a successful contact", async () => {
    const fetcher = vi
      .fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(ok(5, catalogOf(model("live"))))
      .mockResolvedValueOnce(notModified());
    const { sync, advance } = setup(fetcher);
    await sync.refresh("startup");
    expect((fetcher.mock.calls[0]![1]!.headers as Record<string, string>)["if-none-match"]).toBeUndefined();
    advance(9_000);
    expect(await sync.refresh("interval")).toBe("not_modified");
    expect((fetcher.mock.calls[1]![1]!.headers as Record<string, string>)["if-none-match"]).toBe('"5"');
    advance(9_000); // 9s since the 304, 18s since the 200 — still live.
    expect(sync.state()).toBe("live");
  });

  it("keeps last-known-good while within max age, then fails closed", async () => {
    const fetcher = vi
      .fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(ok(5, catalogOf(model("live"))))
      .mockRejectedValue(new Error("connect ECONNREFUSED"));
    const { sync, advance } = setup(fetcher);
    await sync.refresh("startup");
    advance(5_000);
    expect(await sync.refresh("interval")).toBe("failed");
    expect(sync.state()).toBe("degraded");
    expect(sync.servable()).toBe(true);
    expect(sync.current().models.map((m) => m.id)).toEqual(["live"]);
    advance(5_001);
    expect(sync.state()).toBe("fail_closed");
    expect(sync.servable()).toBe(false);
    expect(sync.status().lastError).toContain("ECONNREFUSED");
  });

  it("recovers from fail_closed on the next successful contact", async () => {
    const fetcher = vi
      .fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(ok(5, catalogOf(model("live"))))
      .mockResolvedValueOnce(notModified());
    const { sync, advance } = setup(fetcher);
    await sync.refresh("startup");
    advance(20_000);
    expect(sync.state()).toBe("fail_closed");
    await sync.refresh("interval");
    expect(sync.state()).toBe("live");
  });

  it("accepts a valid EMPTY catalog at a newer revision (purge-all)", async () => {
    const fetcher = vi
      .fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(ok(5, catalogOf(model("live"))))
      .mockResolvedValueOnce(ok(6, catalogOf()));
    const { sync } = setup(fetcher);
    await sync.refresh("startup");
    expect(await sync.refresh("push")).toBe("installed");
    expect(sync.current().models).toEqual([]);
    expect(sync.state()).toBe("live");
  });

  it("rejects an older revision (monotonic install)", async () => {
    const fetcher = vi
      .fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(ok(5, catalogOf(model("live"))))
      .mockResolvedValueOnce(ok(4, catalogOf(model("older"))));
    const { sync } = setup(fetcher);
    await sync.refresh("startup");
    expect(await sync.refresh("interval")).toBe("rejected");
    expect(sync.currentRevision()).toBe(5);
    expect(sync.current().models.map((m) => m.id)).toEqual(["live"]);
  });

  it("rejects malformed payloads and ETag/body mismatches without installing", async () => {
    const fetcher = vi
      .fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(ok(5, catalogOf(model("live"))))
      .mockResolvedValueOnce(ok(6, { models: "not-a-list" }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ revision: 7, catalog: catalogOf() }), {
          status: 200,
          headers: { etag: '"8"' }
        })
      )
      .mockResolvedValueOnce(new Response("{not json", { status: 200 }));
    const { sync } = setup(fetcher);
    await sync.refresh("startup");
    expect(await sync.refresh("a")).toBe("rejected");
    expect(await sync.refresh("b")).toBe("rejected");
    expect(await sync.refresh("c")).toBe("rejected");
    expect(sync.currentRevision()).toBe(5);
    expect(sync.metrics.rejectedTotal).toBe(3);
  });

  it("a 304 before any install is rejected, not treated as fresh", async () => {
    const { sync } = setup(async () => notModified());
    expect(await sync.refresh("startup")).toBe("rejected");
    expect(sync.state()).toBe("uninitialized");
  });

  it("single-flight: concurrent triggers share one request", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetcher = vi.fn(async () => {
      await gate;
      return ok(5, catalogOf(model("live")));
    });
    const { sync } = setup(fetcher);
    const results = [sync.refresh("startup"), sync.refresh("push"), sync.refresh("interval")];
    release();
    expect(await Promise.all(results)).toEqual(["installed", "installed", "installed"]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("never logs or reports credentials", async () => {
    const fetcher = vi
      .fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(ok(5, catalogOf(model("keyed", { apiKey: "sk-upstream-secret" }))))
      .mockResolvedValueOnce(ok(6, { models: [{ apiKey: "sk-upstream-secret" }] }));
    const { sync, logs } = setup(fetcher);
    await sync.refresh("startup");
    await sync.refresh("interval");
    const surfaced = JSON.stringify({ logs, status: sync.status() });
    expect(surfaced).not.toContain("sk-upstream-secret");
    expect(surfaced).not.toContain("gateway-secret");
  });

  it("start() pulls immediately and then revalidates on the interval", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi
        .fn<(url: string | URL | Request, init?: RequestInit) => Promise<Response>>()
        .mockResolvedValueOnce(ok(5, catalogOf(model("live"))))
        .mockResolvedValue(notModified());
      const { sync } = setup(fetcher, { random: () => 0.5 });
      sync.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetcher).toHaveBeenCalledTimes(3);
      sync.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
