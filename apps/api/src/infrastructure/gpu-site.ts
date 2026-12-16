import { readFileSync } from "node:fs";

import type { ApiConfig } from "./config.js";
import { K8sClient } from "./k8s-client.js";

/**
 * A GPU site: a separate Kubernetes cluster that GPU model
 * deploys and GPU scheduling go to when this cluster has no GPU of its own.
 * It is reached only through a gpu-site tunnel: its k3s API at
 * FEDERIS_GPU_SITE_KUBERNETES_URL, its model proxy at
 * FEDERIS_GPU_SITE_MODELS_URL. The deploy code itself is the same as for
 * this cluster — only the Kubernetes client differs — and a model served
 * there is recorded under its URL through the proxy:
 *
 *   http://<svc>.<ns>.svc.cluster.local:<port><path>       (on the site)
 *   <modelsUrl>/<ns>/<svc>/<port><path>                     (recorded)
 *
 * Unconfigured, nothing here is used and every deploy stays in-cluster.
 */
export type GpuSite = {
  name: string;
  client: K8sClient;
  /** A Service URL on the site, as the deploy code returns it → its URL through the model proxy. */
  toModelsUrl(serviceUrl: string): string;
  /** The served resource behind a URL recorded for this site, else undefined. */
  servedResource(endpointUrl: string): SiteServedResource | undefined;
};

export type SiteServedResource = {
  /** Deployment (= Service) name on the site. */
  name: string;
  namespace: string;
  /** The model server's root through the proxy (where vLLM's /health is). */
  serverRootUrl: string;
};

const SERVICE_HOST = /^([a-z0-9]([-a-z0-9]*[a-z0-9])?)\.([a-z0-9]([-a-z0-9]*[a-z0-9])?)\.svc(\.cluster\.local)?$/u;

export const createGpuSite = (config: {
  name: string;
  kubernetesUrl: string;
  token: string;
  caCert: string;
  modelsUrl: string;
}): GpuSite => {
  const modelsUrl = config.modelsUrl.replace(/\/+$/u, "");
  const modelsPrefix = `${modelsUrl}/`;
  return {
    name: config.name,
    client: new K8sClient({ apiServerUrl: config.kubernetesUrl, bearerToken: config.token, caCert: config.caCert }),
    toModelsUrl(serviceUrl) {
      const url = new URL(serviceUrl);
      const host = SERVICE_HOST.exec(url.hostname);
      if (!host || url.protocol !== "http:") throw new Error(`Not a Service URL on GPU site ${config.name}: ${serviceUrl}`);
      const port = url.port || "80";
      return `${modelsUrl}/${host[3]}/${host[1]}/${port}${url.pathname === "/" ? "" : url.pathname}${url.search}`;
    },
    servedResource(endpointUrl) {
      if (!endpointUrl.startsWith(modelsPrefix)) return undefined;
      const [namespace, name, port] = endpointUrl.slice(modelsPrefix.length).split(/[/?#]/u);
      if (!namespace || !name || !port || !/^\d+$/u.test(port)) return undefined;
      return { name, namespace, serverRootUrl: `${modelsUrl}/${namespace}/${name}/${port}` };
    }
  };
};

/** The configured GPU site (token and CA read from their mounted files), or undefined. */
export const loadGpuSite = (config: ApiConfig): GpuSite | undefined => {
  if (
    !config.FEDERIS_GPU_SITE_NAME ||
    !config.FEDERIS_GPU_SITE_KUBERNETES_URL ||
    !config.FEDERIS_GPU_SITE_TOKEN_FILE ||
    !config.FEDERIS_GPU_SITE_CA_FILE ||
    !config.FEDERIS_GPU_SITE_MODELS_URL
  ) {
    return undefined;
  }
  return createGpuSite({
    name: config.FEDERIS_GPU_SITE_NAME,
    kubernetesUrl: config.FEDERIS_GPU_SITE_KUBERNETES_URL,
    token: readFileSync(config.FEDERIS_GPU_SITE_TOKEN_FILE, "utf8").trim(),
    caCert: readFileSync(config.FEDERIS_GPU_SITE_CA_FILE, "utf8"),
    modelsUrl: config.FEDERIS_GPU_SITE_MODELS_URL
  });
};
