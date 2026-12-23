import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { parseApiConfig } from "../src/infrastructure/config.js";
import { createGpuSite } from "../src/infrastructure/gpu-site.js";
import { K8sClient } from "../src/infrastructure/k8s-client.js";
import { probeModelHealth } from "../src/infrastructure/runtime-engine-health.js";

const MODELS_URL = "http://gpu-site-tunnel.federis-system.svc.cluster.local:18080";

const site = (overrides: Partial<Parameters<typeof createGpuSite>[0]> = {}) =>
  createGpuSite({
    name: "aws-us-east-1",
    kubernetesUrl: "https://gpu-site-tunnel.federis-system.svc.cluster.local:6443",
    token: "token",
    caCert: "-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n",
    modelsUrl: MODELS_URL,
    ...overrides
  });

describe("GPU site URLs", () => {
  it("records a Service URL on the site as its URL through the model proxy, and reads it back", () => {
    const vllm = site().toModelsUrl("http://model-factory-qwen.inference-services.svc.cluster.local:8000/v1");
    expect(vllm).toBe(`${MODELS_URL}/inference-services/model-factory-qwen/8000/v1`);
    expect(site().servedResource(vllm)).toEqual({
      name: "model-factory-qwen",
      namespace: "inference-services",
      serverRootUrl: `${MODELS_URL}/inference-services/model-factory-qwen/8000`
    });

    const triton = site().toModelsUrl("http://triton-model-owl.inference-services.svc:8000/v2/models/owl");
    expect(triton).toBe(`${MODELS_URL}/inference-services/triton-model-owl/8000/v2/models/owl`);
    expect(site().servedResource(triton)?.name).toBe("triton-model-owl");
  });

  it("leaves URLs that aren't the site's alone, and refuses to map what isn't a Service URL", () => {
    expect(site().servedResource("http://model-factory-qwen.inference-services.svc.cluster.local:8000/v1")).toBeUndefined();
    expect(site().servedResource("https://api.openai.com/v1")).toBeUndefined();
    expect(site({ modelsUrl: `${MODELS_URL}/` }).servedResource(`${MODELS_URL}/inference-services/x/8000/v1`)?.name).toBe("x");
    expect(() => site().toModelsUrl("https://example.com/v1")).toThrow(/Not a Service URL/u);
  });
});

describe("GPU site config", () => {
  const base = { FEDERIS_DEPLOYMENT_PROFILE: "local-demo", FEDERIS_CONTROL_PLANE_STORE_MODE: "file", FEDERIS_ALLOW_FILE_CONTROL_PLANE_STORE: "true" };
  const complete = {
    FEDERIS_MODEL_DEPLOYMENT_MODE: "kubernetes",
    FEDERIS_GPU_SITE_NAME: "aws-us-east-1",
    FEDERIS_GPU_SITE_KUBERNETES_URL: "https://gpu-site-tunnel.federis-system.svc.cluster.local:6443",
    FEDERIS_GPU_SITE_TOKEN_FILE: "/etc/federis/gpu-site/token",
    FEDERIS_GPU_SITE_CA_FILE: "/etc/federis/gpu-site/ca.crt",
    FEDERIS_GPU_SITE_MODELS_URL: MODELS_URL
  };

  it("accepts a complete site and refuses a partial one or one without Kubernetes deploys", () => {
    expect(() => parseApiConfig({ ...base, ...complete })).not.toThrow();
    const partial: Record<string, string> = { ...complete };
    delete partial.FEDERIS_GPU_SITE_CA_FILE;
    expect(() => parseApiConfig({ ...base, ...partial })).toThrow(/FEDERIS_GPU_SITE_CA_FILE/u);
    expect(() => parseApiConfig({ ...base, ...complete, FEDERIS_MODEL_DEPLOYMENT_MODE: "disabled" })).toThrow(/FEDERIS_MODEL_DEPLOYMENT_MODE/u);
  });
});

describe("GPU site health", () => {
  const onSite = { id: "qwen", runtimeTarget: "vllm", endpointUrl: `${MODELS_URL}/inference-services/model-factory-qwen/8000/v1` };

  it("probes vLLM's /health at the model server's root through the proxy", async () => {
    const fetcher = vi.fn(async () => new Response("", { status: 200 })) as unknown as typeof fetch;
    expect((await probeModelHealth(onSite, { fetcher, gpuSite: site() })).state).toBe("READY");
    expect((fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe(`${MODELS_URL}/inference-services/model-factory-qwen/8000/health`);
  });

  it("reads the model's Deployment on the site, not in this cluster", async () => {
    const down = vi.fn(async () => { throw new Error("connect ECONNREFUSED"); }) as unknown as typeof fetch;
    const gpuSite = site();
    const siteRead = vi.spyOn(gpuSite.client, "readNamespacedDeployment").mockResolvedValue({ spec: { replicas: 1 }, status: { readyReplicas: 0 } });
    const local = { readNamespacedDeployment: vi.fn() } as unknown as K8sClient;
    expect((await probeModelHealth(onSite, { fetcher: down, k8s: local, gpuSite })).state).toBe("STARTING");
    expect(siteRead).toHaveBeenCalledWith("inference-services", "model-factory-qwen");
    expect((local as unknown as { readNamespacedDeployment: ReturnType<typeof vi.fn> }).readNamespacedDeployment).not.toHaveBeenCalled();
  });
});

// The site's k3s API is trusted through its own CA, for the site client's
// requests only (Node's fetch ignores an https.Agent).
describe("GPU site Kubernetes client TLS", () => {
  let dir: string;
  let server: Server;
  let url: string;
  let caCert: string;
  let otherCaCert: string;

  const makeCa = (name: string) => {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${name}`,
      "-keyout", join(dir, `${name}.key`), "-out", join(dir, `${name}.crt`)], { stdio: "ignore" });
    return readFileSync(join(dir, `${name}.crt`), "utf8");
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "gpu-site-tls-"));
    caCert = makeCa("site-ca");
    otherCaCert = makeCa("other-ca");
    writeFileSync(join(dir, "san.cnf"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
    execFileSync("openssl", ["req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost",
      "-keyout", join(dir, "server.key"), "-out", join(dir, "server.csr")], { stdio: "ignore" });
    execFileSync("openssl", ["x509", "-req", "-in", join(dir, "server.csr"), "-CA", join(dir, "site-ca.crt"), "-CAkey", join(dir, "site-ca.key"),
      "-CAcreateserial", "-days", "1", "-extfile", join(dir, "san.cnf"), "-out", join(dir, "server.crt")], { stdio: "ignore" });
    server = createServer({ key: readFileSync(join(dir, "server.key")), cert: readFileSync(join(dir, "server.crt")) }, (request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ items: [], authorization: request.headers.authorization }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("connects with the site's CA and sends the site's token", async () => {
    const client = new K8sClient({ apiServerUrl: url, bearerToken: "site-token", caCert });
    expect(await client.request("GET", "/api/v1/nodes")).toEqual({ items: [], authorization: "Bearer site-token" });
  });

  it("refuses a server whose certificate isn't from the site's CA", async () => {
    const client = new K8sClient({ apiServerUrl: url, bearerToken: "site-token", caCert: otherCaCert });
    await expect(client.request("GET", "/api/v1/nodes")).rejects.toThrow();
  });

  it("rejects an explicit request to disable certificate verification", () => {
    expect(() => new K8sClient({ apiServerUrl: url, bearerToken: "site-token", skipTlsVerify: true }))
      .toThrow("Kubernetes API TLS verification is required");
  });
});
