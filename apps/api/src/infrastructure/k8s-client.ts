/**
 * Minimal native Kubernetes REST client
 *
 * Replaces @kubernetes/client-node with a lightweight fetch-based client.
 * Supports in-cluster (serviceaccount token) and kubeconfig-based auth.
 */

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Agent as HttpsAgent } from "node:https";
import { Agent as UndiciAgent } from "undici";

// ============================================================================
// Constants
// ============================================================================

// Exported so callers can do the same cheap, synchronous, no-network "are we
// actually running in a real cluster" check this file uses internally,
// before deciding whether to attempt anything that would otherwise touch the
// network in a local/test environment (see resolveOpaSyncTargets in
// routes/admin.ts).
export const IN_CLUSTER_TOKEN = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const IN_CLUSTER_CA = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";

// ============================================================================
// Types
// ============================================================================

export type K8sClientOptions = {
  /** If not provided, auto-detects in-cluster or kubeconfig */
  apiServerUrl?: string;
  bearerToken?: string;
  /** PEM string; used to pin the cluster CA certificate */
  caCert?: string;
  skipTlsVerify?: boolean;
};

// ============================================================================
// Kubeconfig parser helpers
// ============================================================================

/**
 * Extremely minimal YAML line-scanner that extracts a named scalar value.
 * Only handles simple `key: value` lines — sufficient for kubeconfig fields.
 */
function extractYamlValue(lines: string[], key: string): string | undefined {
  for (const line of lines) {
    const m = line.match(new RegExp(`^\\s+${key}:\\s+(.+)$`));
    if (m && m[1]) return m[1].trim();
  }
  return undefined;
}

interface KubeconfigCredentials {
  server: string;
  token?: string;
  caCert?: string;
  skipTlsVerify?: boolean;
}

function parseKubeconfig(content: string): KubeconfigCredentials {
  const lines = content.split("\n");

  // Find current-context name


  // Find cluster server for the current context
  // Look for the server: field (first occurrence after matching context cluster)
  const server = extractYamlValue(lines, "server") ?? "https://localhost:6443";

  // Look for token: field under users section
  const token = extractYamlValue(lines, "token");

  // Look for certificate-authority-data or certificate-authority
  const caData = extractYamlValue(lines, "certificate-authority-data");
  let caCert: string | undefined;
  if (caData) {
    // base64-encoded PEM
    try {
      caCert = Buffer.from(caData, "base64").toString("utf8");
    } catch {
      // ignore
    }
  } else {
    const caFile = extractYamlValue(lines, "certificate-authority");
    if (caFile && existsSync(caFile)) {
      caCert = readFileSync(caFile, "utf8");
    }
  }

  // Check insecure-skip-tls-verify
  const skipTlsLine = lines.find((l) =>
    l.match(/^\s+insecure-skip-tls-verify:\s+true$/)
  );
  const skipTlsVerify = !!skipTlsLine;

  return { server, token, caCert, skipTlsVerify };
}

function loadKubeconfig(): KubeconfigCredentials {
  const kubeconfigPath =
    process.env["KUBECONFIG"] ?? join(homedir(), ".kube", "config");

  if (!existsSync(kubeconfigPath)) {
    return { server: "https://localhost:6443" };
  }

  const content = readFileSync(kubeconfigPath, "utf8");
  return parseKubeconfig(content);
}

// ============================================================================
// K8sClient
// ============================================================================

export class K8sClient {
  private readonly apiServerUrl: string;
  private readonly token: string;
  private readonly fetchOptions: RequestInit & { agent?: HttpsAgent };

  constructor(options: K8sClientOptions = {}) {
    let resolvedUrl: string;
    let resolvedToken: string;
    let resolvedCaCert: string | undefined;
    let resolvedSkipTls: boolean = options.skipTlsVerify ?? false;
    // A CA from a kubeconfig (a cluster reached from outside it, e.g. a
    // developer machine) is trusted for this client's requests only.
    let kubeconfigCa: string | undefined;

    if (options.apiServerUrl && options.bearerToken) {
      // Fully explicit — use as provided
      resolvedUrl = options.apiServerUrl;
      resolvedToken = options.bearerToken;
      resolvedCaCert = options.caCert;
    } else if (existsSync(IN_CLUSTER_TOKEN)) {
      // In-cluster mode
      resolvedUrl = "https://kubernetes.default.svc";
      resolvedToken = readFileSync(IN_CLUSTER_TOKEN, "utf8").trim();
      if (existsSync(IN_CLUSTER_CA)) {
        resolvedCaCert = readFileSync(IN_CLUSTER_CA, "utf8");
      }
    } else {
      // Kubeconfig mode
      const kc = loadKubeconfig();
      resolvedUrl = options.apiServerUrl ?? kc.server;
      resolvedToken = options.bearerToken ?? kc.token ?? "";
      resolvedCaCert = options.caCert ?? kc.caCert;
      resolvedSkipTls = options.skipTlsVerify ?? kc.skipTlsVerify ?? false;
      kubeconfigCa = resolvedCaCert;
    }

    this.apiServerUrl = resolvedUrl;
    this.token = resolvedToken;

    // Build a shared https agent with TLS configuration
    const agentOptions: { rejectUnauthorized?: boolean; ca?: string } = {};
    if (resolvedSkipTls) {
      // Only a kubeconfig's insecure-skip-tls-verify reaches here (kind/k3s
      // dev clusters). Never silently in production.
      if (process.env.NODE_ENV === "production" && process.env.FEDERIS_K8S_ALLOW_INSECURE_TLS !== "true") {
        throw new Error(
          "Refusing to skip Kubernetes API TLS verification in production. Provide the cluster CA, or set FEDERIS_K8S_ALLOW_INSECURE_TLS=true to override."
        );
      }
      agentOptions.rejectUnauthorized = false;
    } else if (resolvedCaCert) {
      agentOptions.ca = resolvedCaCert;
    }

    // Node's fetch ignores `agent` (this cluster's own CA is trusted through
    // NODE_EXTRA_CA_CERTS — deployment-federis-api.yaml). A client given an
    // explicit API server and CA — another cluster, e.g. a GPU site
    // (gpu-site.ts) — trusts that CA for its own requests only, through a
    // dispatcher, rather than process-wide.
    // The same holds for a kubeconfig's CA: fetch ignores `agent`, so
    // without this a kubeconfig cluster with its own CA (k3s, kind) failed
    // TLS. In-cluster pods keep NODE_EXTRA_CA_CERTS.
    const explicitCa = resolvedSkipTls
      ? undefined
      : options.apiServerUrl && options.bearerToken && options.caCert
        ? options.caCert
        : kubeconfigCa;
    this.fetchOptions = {
      // Node 18+ accepts an `agent` on fetch via undici; cast to any for compat
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...(Object.keys(agentOptions).length > 0 ? ({ agent: new HttpsAgent(agentOptions) } as any) : {}),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ...(explicitCa ? ({ dispatcher: new UndiciAgent({ connect: { ca: explicitCa } }) } as any) : {}),
    };
  }

  // --------------------------------------------------------------------------
  // Core request method
  // --------------------------------------------------------------------------

  // Confirmed live: without a request timeout, a stalled Kubernetes API
  // call hangs the calling `await` forever — a wait loop's own deadline
  // check (e.g. ModelDeploymentProvider.waitForReplacementPodReady) never
  // gets a chance to fire if the specific fetch() it's blocked on never
  // resolves or rejects. Two real "Attach as LoRA" requests were still
  // hung 11+ minutes past their intended 10-minute budget because of
  // exactly this. 60s is generous for any single call this client makes
  // (including a full pod log fetch), while still bounding the hang.
  private static readonly REQUEST_TIMEOUT_MS = 60_000;

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<T> {
    const url = `${this.apiServerUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
    };

    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const response = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(K8sClient.REQUEST_TIMEOUT_MS),
      ...this.fetchOptions,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const err = new Error(
        `Kubernetes API error: ${method} ${path} → ${response.status} ${response.statusText} ${text}`
      ) as Error & { statusCode: number };
      err.statusCode = response.status;
      throw err;
    }

    return response.json() as Promise<T>;
  }

  /** Returns raw text instead of JSON — for pod log endpoints */
  async requestText(method: string, path: string): Promise<string> {
    const url = `${this.apiServerUrl}${path}`;
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "text/plain",
      },
      signal: AbortSignal.timeout(K8sClient.REQUEST_TIMEOUT_MS),
      ...this.fetchOptions,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const err = new Error(
        `Kubernetes API error: ${method} ${path} → ${response.status} ${response.statusText} ${text}`
      ) as Error & { statusCode: number };
      err.statusCode = response.status;
      throw err;
    }

    return response.text();
  }

  // --------------------------------------------------------------------------
  // Node endpoints
  // --------------------------------------------------------------------------

  async listNode(): Promise<{ items: unknown[] }> {
    return this.request<{ items: unknown[] }>("GET", "/api/v1/nodes");
  }

  // --------------------------------------------------------------------------
  // Namespace endpoints
  // --------------------------------------------------------------------------

  async listNamespace(): Promise<{ items: unknown[] }> {
    return this.request<{ items: unknown[] }>("GET", "/api/v1/namespaces");
  }

  async readNamespace(name: string): Promise<unknown> {
    return this.request("GET", `/api/v1/namespaces/${encodeURIComponent(name)}`);
  }

  async createNamespace(body: unknown): Promise<unknown> {
    return this.request("POST", "/api/v1/namespaces", body);
  }

  // --------------------------------------------------------------------------
  // ResourceQuota endpoints
  // --------------------------------------------------------------------------

  async listNamespacedResourceQuota(
    namespace: string
  ): Promise<{ items: unknown[] }> {
    return this.request<{ items: unknown[] }>(
      "GET",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/resourcequotas`
    );
  }

  async createNamespacedResourceQuota(
    namespace: string,
    body: unknown
  ): Promise<unknown> {
    return this.request(
      "POST",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/resourcequotas`,
      body
    );
  }

  async replaceNamespacedResourceQuota(
    namespace: string,
    name: string,
    body: unknown
  ): Promise<unknown> {
    return this.request(
      "PUT",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/resourcequotas/${encodeURIComponent(name)}`,
      body
    );
  }

  async deleteNamespacedResourceQuota(
    namespace: string,
    name: string
  ): Promise<unknown> {
    return this.request(
      "DELETE",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/resourcequotas/${encodeURIComponent(name)}`
    );
  }

  // --------------------------------------------------------------------------
  // Pod endpoints
  // --------------------------------------------------------------------------

  async listNamespacedPod(
    namespace: string,
    labelSelector?: string
  ): Promise<{ items: unknown[] }> {
    const qs = labelSelector
      ? `?labelSelector=${encodeURIComponent(labelSelector)}`
      : "";
    return this.request<{ items: unknown[] }>(
      "GET",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods${qs}`
    );
  }

  /** Every pod scheduled on a node, across namespaces (needs cluster-wide pods: list). */
  async listPodsOnNode(nodeName: string): Promise<{ items: unknown[] }> {
    return this.request<{ items: unknown[] }>(
      "GET",
      `/api/v1/pods?fieldSelector=${encodeURIComponent(`spec.nodeName=${nodeName}`)}`
    );
  }

  async readNamespacedPodLog(
    namespace: string,
    name: string,
    container?: string
  ): Promise<string> {
    const qs = container
      ? `?container=${encodeURIComponent(container)}`
      : "";
    return this.requestText(
      "GET",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(name)}/log${qs}`
    );
  }

  // Pod and Job support for workloads the platform runs on Kubernetes —
  // everything below this point in the Pod/Job sections,
  // plus the new Service/Ingress sections, is new; nothing above this
  // comment existed before that work.
  async createNamespacedPod(namespace: string, body: unknown): Promise<unknown> {
    return this.request(
      "POST",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods`,
      body
    );
  }

  async readNamespacedPod(namespace: string, name: string): Promise<unknown> {
    return this.request(
      "GET",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(name)}`
    );
  }

  async deleteNamespacedPod(namespace: string, name: string): Promise<unknown> {
    return this.request(
      "DELETE",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(name)}`
    );
  }

  // --------------------------------------------------------------------------
  // Service endpoints
  // --------------------------------------------------------------------------

  async createNamespacedService(namespace: string, body: unknown): Promise<unknown> {
    return this.request(
      "POST",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/services`,
      body
    );
  }

  async deleteNamespacedService(namespace: string, name: string): Promise<unknown> {
    return this.request(
      "DELETE",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/services/${encodeURIComponent(name)}`
    );
  }

  // --------------------------------------------------------------------------
  // PersistentVolumeClaim endpoints
  // --------------------------------------------------------------------------

  async createNamespacedPersistentVolumeClaim(namespace: string, body: unknown): Promise<unknown> {
    return this.request(
      "POST",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/persistentvolumeclaims`,
      body
    );
  }

  async deleteNamespacedPersistentVolumeClaim(namespace: string, name: string): Promise<unknown> {
    return this.request(
      "DELETE",
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/persistentvolumeclaims/${encodeURIComponent(name)}`
    );
  }

  // --------------------------------------------------------------------------
  // Ingress endpoints
  // --------------------------------------------------------------------------

  async createNamespacedIngress(namespace: string, body: unknown): Promise<unknown> {
    return this.request(
      "POST",
      `/apis/networking.k8s.io/v1/namespaces/${encodeURIComponent(namespace)}/ingresses`,
      body
    );
  }

  async deleteNamespacedIngress(namespace: string, name: string): Promise<unknown> {
    return this.request(
      "DELETE",
      `/apis/networking.k8s.io/v1/namespaces/${encodeURIComponent(namespace)}/ingresses/${encodeURIComponent(name)}`
    );
  }

  // --------------------------------------------------------------------------
  // NetworkPolicy endpoints — used to template egress policies for
  // platform-run workloads.
  // --------------------------------------------------------------------------

  async createNamespacedNetworkPolicy(namespace: string, body: unknown): Promise<unknown> {
    return this.request(
      "POST",
      `/apis/networking.k8s.io/v1/namespaces/${encodeURIComponent(namespace)}/networkpolicies`,
      body
    );
  }

  async deleteNamespacedNetworkPolicy(namespace: string, name: string): Promise<unknown> {
    return this.request(
      "DELETE",
      `/apis/networking.k8s.io/v1/namespaces/${encodeURIComponent(namespace)}/networkpolicies/${encodeURIComponent(name)}`
    );
  }

  // --------------------------------------------------------------------------
  // Batch Job endpoints
  // --------------------------------------------------------------------------

  async createNamespacedJob(
    namespace: string,
    body: unknown
  ): Promise<unknown> {
    return this.request(
      "POST",
      `/apis/batch/v1/namespaces/${encodeURIComponent(namespace)}/jobs`,
      body
    );
  }

  async readNamespacedJobStatus(
    namespace: string,
    name: string
  ): Promise<unknown> {
    return this.request(
      "GET",
      `/apis/batch/v1/namespaces/${encodeURIComponent(namespace)}/jobs/${encodeURIComponent(name)}/status`
    );
  }

  // Foreground propagation so a cancelled/replaced training job's Pod is
  // removed too, not just orphaned (K8s's default for `kubectl delete job`
  // without a propagationPolicy is "orphan the pods" for batch/v1 Jobs on
  // some server versions) — governance requires a cancelled job to actually
  // stop consuming GPU, not just disappear from the Jobs list.
  async deleteNamespacedJob(namespace: string, name: string): Promise<unknown> {
    return this.request(
      "DELETE",
      `/apis/batch/v1/namespaces/${encodeURIComponent(namespace)}/jobs/${encodeURIComponent(name)}?propagationPolicy=Foreground`
    );
  }

  // --------------------------------------------------------------------------
  // Deployment endpoints — the model-deployment fallback path: a full-weight
  // merged fine-tune needs a real per-model Deployment, not just a Job.
  // --------------------------------------------------------------------------

  async createNamespacedDeployment(namespace: string, body: unknown): Promise<unknown> {
    return this.request(
      "POST",
      `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments`,
      body
    );
  }

  async deleteNamespacedDeployment(namespace: string, name: string): Promise<unknown> {
    return this.request(
      "DELETE",
      `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(name)}`
    );
  }

  async listNamespacedDeployment(namespace: string, labelSelector?: string): Promise<{ items: unknown[] }> {
    const qs = labelSelector ? `?labelSelector=${encodeURIComponent(labelSelector)}` : "";
    return this.request<{ items: unknown[] }>(
      "GET",
      `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments${qs}`
    );
  }

  async readNamespacedDeployment(namespace: string, name: string): Promise<unknown> {
    return this.request(
      "GET",
      `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(name)}`
    );
  }

  /**
   * Strategic merge patch against a Deployment — e.g. updating one named
   * container's args/env to register a new static LoRA module without
   * clobbering that container's other fields (image, ports, probes,
   * resources), and without needing to resend the whole pod spec. A plain
   * JSON merge patch (RFC 7396) would instead replace `containers` wholesale
   * with whatever partial object is given; strategic merge patch is what
   * lets Kubernetes merge by the container's `name` field. Needs its own
   * method (not the generic `request()`) because Kubernetes rejects a PATCH
   * whose Content-Type is plain "application/json".
   */
  async patchNamespacedDeployment(namespace: string, name: string, strategicMergePatch: unknown): Promise<unknown> {
    const url = `${this.apiServerUrl}/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}/deployments/${encodeURIComponent(name)}`;
    const response = await fetch(url, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/json",
        "Content-Type": "application/strategic-merge-patch+json"
      },
      body: JSON.stringify(strategicMergePatch),
      signal: AbortSignal.timeout(K8sClient.REQUEST_TIMEOUT_MS),
      ...this.fetchOptions
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const err = new Error(
        `Kubernetes API error: PATCH ${url} → ${response.status} ${response.statusText} ${text}`
      ) as Error & { statusCode: number };
      err.statusCode = response.status;
      throw err;
    }
    return response.json();
  }

  // --------------------------------------------------------------------------
  // Custom Resource endpoints
  // --------------------------------------------------------------------------

  async listClusterCustomObject(
    group: string,
    version: string,
    plural: string,
    labelSelector?: string
  ): Promise<{ items: unknown[] }> {
    const qs = labelSelector
      ? `?labelSelector=${encodeURIComponent(labelSelector)}`
      : "";
    return this.request<{ items: unknown[] }>(
      "GET",
      `/apis/${encodeURIComponent(group)}/${encodeURIComponent(version)}/${encodeURIComponent(plural)}${qs}`
    );
  }

  // Namespaced counterparts — added for the AI Studio model-deployment
  // fallback path's KEDA `ScaledObject` (keda.sh/v1alpha1), which is
  // namespace-scoped, unlike listClusterCustomObject above.
  async createNamespacedCustomObject(
    group: string,
    version: string,
    namespace: string,
    plural: string,
    body: unknown
  ): Promise<unknown> {
    return this.request(
      "POST",
      `/apis/${encodeURIComponent(group)}/${encodeURIComponent(version)}/namespaces/${encodeURIComponent(namespace)}/${encodeURIComponent(plural)}`,
      body
    );
  }

  async readNamespacedCustomObject(
    group: string,
    version: string,
    namespace: string,
    plural: string,
    name: string
  ): Promise<unknown> {
    return this.request(
      "GET",
      `/apis/${encodeURIComponent(group)}/${encodeURIComponent(version)}/namespaces/${encodeURIComponent(namespace)}/${encodeURIComponent(plural)}/${encodeURIComponent(name)}`
    );
  }

  /** JSON merge patch (RFC 7396) — custom resources don't take strategic merge patches. */
  async mergePatchNamespacedCustomObject(
    group: string,
    version: string,
    namespace: string,
    plural: string,
    name: string,
    patch: unknown
  ): Promise<unknown> {
    const url = `${this.apiServerUrl}/apis/${encodeURIComponent(group)}/${encodeURIComponent(version)}/namespaces/${encodeURIComponent(namespace)}/${encodeURIComponent(plural)}/${encodeURIComponent(name)}`;
    const response = await fetch(url, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/json",
        "Content-Type": "application/merge-patch+json"
      },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout(K8sClient.REQUEST_TIMEOUT_MS),
      ...this.fetchOptions
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const err = new Error(
        `Kubernetes API error: PATCH ${url} → ${response.status} ${response.statusText} ${text}`
      ) as Error & { statusCode: number };
      err.statusCode = response.status;
      throw err;
    }
    return response.json();
  }

  async deleteNamespacedCustomObject(
    group: string,
    version: string,
    namespace: string,
    plural: string,
    name: string
  ): Promise<unknown> {
    return this.request(
      "DELETE",
      `/apis/${encodeURIComponent(group)}/${encodeURIComponent(version)}/namespaces/${encodeURIComponent(namespace)}/${encodeURIComponent(plural)}/${encodeURIComponent(name)}`
    );
  }
}
