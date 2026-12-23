import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";

import type { ApiConfig } from "./config.js";
import { isPrivateNetworkUrl, parsePrivateHostSuffixes } from "./config.js";
import { adminEndpointLookup, type AdminEndpointRequestInit } from "./admin-endpoint-fetch.js";

type NodeRequestOptions = RequestOptions;
type TransportRequestHandle = {
  on: (event: string, listener: (error: Error) => void) => unknown;
  write: (chunk: string | Uint8Array | Buffer) => unknown;
  end: () => unknown;
  destroy: (error?: Error) => unknown;
};
type TransportRequestFunction = (
  options: NodeRequestOptions,
  callback: (response: IncomingMessage) => void
) => TransportRequestHandle;

type TransportRequestOverrides = {
  httpRequest?: TransportRequestFunction;
  httpsRequest?: TransportRequestFunction;
};

const toNodeHeaders = (headers?: HeadersInit): Record<string, string> => {
  const normalized = new Headers(headers);
  const result: Record<string, string> = {};

  normalized.forEach((value, key) => {
    result[key] = value;
  });

  return result;
};

const toResponseHeaders = (
  headers: Record<string, string | string[] | undefined>
): Headers => {
  const normalized = new Headers();

  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      normalized.set(key, value.join(", "));
      continue;
    }

    if (typeof value === "string") {
      normalized.set(key, value);
    }
  }

  return normalized;
};

const buildRequestOptions = (
  url: URL,
  init: RequestInit,
  config: Pick<
    ApiConfig,
    | "FEDERIS_SERVICE_MTLS_MODE"
    | "FEDERIS_SERVICE_MTLS_CERT"
    | "FEDERIS_SERVICE_MTLS_KEY"
    | "FEDERIS_SERVICE_MTLS_CA"
  >,
  isInternalMeshHost: boolean
): NodeRequestOptions => {
  const baseOptions: NodeRequestOptions = {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port ? Number(url.port) : undefined,
    path: `${url.pathname}${url.search}`,
    method: init.method ?? "GET",
    headers: toNodeHeaders(init.headers)
  };

  // Only attach the internal-mesh client cert/CA to requests actually bound for an
  // internal mesh host. `ca` replaces (not appends to) Node's trusted root store, so
  // applying it indiscriminately breaks TLS validation for genuine external HTTPS
  // endpoints (e.g. public web-search/weather APIs) whose certs chain to a public CA,
  // not ours — surfacing as a confusing "self-signed certificate in certificate chain".
  if (
    url.protocol === "https:" &&
    isInternalMeshHost &&
    config.FEDERIS_SERVICE_MTLS_MODE === "strict" &&
    config.FEDERIS_SERVICE_MTLS_CERT &&
    config.FEDERIS_SERVICE_MTLS_KEY &&
    config.FEDERIS_SERVICE_MTLS_CA
  ) {
    return {
      ...baseOptions,
      cert: config.FEDERIS_SERVICE_MTLS_CERT,
      key: config.FEDERIS_SERVICE_MTLS_KEY,
      ca: config.FEDERIS_SERVICE_MTLS_CA,
      rejectUnauthorized: true
    };
  }

  return baseOptions;
};

export const buildIntegrationFetcher = (
  config: Pick<
    ApiConfig,
    | "FEDERIS_SERVICE_MTLS_MODE"
    | "FEDERIS_SERVICE_MTLS_CERT"
    | "FEDERIS_SERVICE_MTLS_KEY"
    | "FEDERIS_SERVICE_MTLS_CA"
    | "FEDERIS_DEPLOYMENT_PROFILE"
    | "FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES"
  >,
  overrides?: TransportRequestOverrides
): typeof fetch => {
  const httpClient = overrides?.httpRequest ?? ((options, callback) => httpRequest(options, callback));
  const httpsClient =
    overrides?.httpsRequest ?? ((options, callback) => httpsRequest(options, callback));
  const useStrictMutualTls =
    config.FEDERIS_SERVICE_MTLS_MODE === "strict" &&
    Boolean(
      config.FEDERIS_SERVICE_MTLS_CERT &&
        config.FEDERIS_SERVICE_MTLS_KEY &&
        config.FEDERIS_SERVICE_MTLS_CA
    );
  const requiresPrivateEgress =
    config.FEDERIS_DEPLOYMENT_PROFILE === "air-gapped" ||
    config.FEDERIS_DEPLOYMENT_PROFILE === "on-prem";
  const allowedPrivateHostSuffixes = parsePrivateHostSuffixes(
    config.FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES
  );

  if (
    config.FEDERIS_SERVICE_MTLS_MODE === "strict" &&
    !useStrictMutualTls
  ) {
    throw new Error(
      "FEDERIS_SERVICE_MTLS_MODE is strict but certificates are missing. " +
      "Refusing to fall back to unauthenticated HTTP. " +
      "Provide FEDERIS_SERVICE_MTLS_CERT, FEDERIS_SERVICE_MTLS_KEY, and FEDERIS_SERVICE_MTLS_CA."
    );
  }

  return async (input: RequestInfo | URL, init: AdminEndpointRequestInit = {}): Promise<Response> => {
    if (requiresPrivateEgress) {
      const rawUrl =
        input instanceof URL
          ? input.toString()
          : typeof input === "string"
            ? input
            : input.url;

      if (!isPrivateNetworkUrl(rawUrl, allowedPrivateHostSuffixes)) {
        throw new Error(
          "Egress blocked: sovereign profile forbids requests to public internet endpoints."
        );
      }
    }

    if (!useStrictMutualTls) {
      return fetch(input, init);
    }

    const url =
      input instanceof URL
        ? input
        : new URL(typeof input === "string" ? input : input.url);

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return fetch(input, init);
    }

    const isInternalMeshHost = isPrivateNetworkUrl(url.toString(), allowedPrivateHostSuffixes);

    // Genuine external endpoints (public web search, weather, third-party model APIs)
    // never need our internal mesh client cert — route them through the plain fetch so
    // Node's normal public CA trust store applies, instead of our narrowed mesh CA.
    if (!isInternalMeshHost) {
      return fetch(input, init);
    }

    let requestBody: string | Uint8Array | Buffer | undefined;

    if (init.body == null) {
      requestBody = undefined;
    } else if (
      typeof init.body === "string" ||
      init.body instanceof Uint8Array ||
      Buffer.isBuffer(init.body)
    ) {
      requestBody = init.body;
    } else {
      throw new Error(
        "Federis AI integration fetcher only supports string and binary request bodies."
      );
    }

    const requestOptions = buildRequestOptions(url, init, config, isInternalMeshHost);
    if (init[adminEndpointLookup]) requestOptions.lookup = init[adminEndpointLookup];
    const requestImpl = url.protocol === "https:" ? httpsClient : httpClient;

    return await new Promise<Response>((resolve, reject) => {
      const request = requestImpl(requestOptions, (response) => {
        const chunks: Buffer[] = [];

        response.on("data", (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on("end", () => {
          resolve(
            new Response(Buffer.concat(chunks), {
              status: response.statusCode ?? 500,
              headers: toResponseHeaders(response.headers)
            })
          );
        });
        response.on("error", reject);
      });

      request.on("error", reject);

      if (init.signal) {
        if (init.signal.aborted) {
          request.destroy(new Error("The operation was aborted."));
          reject(new DOMException("This operation was aborted", "AbortError"));
          return;
        }

        init.signal.addEventListener(
          "abort",
          () => {
            request.destroy(new DOMException("This operation was aborted", "AbortError"));
            reject(new DOMException("This operation was aborted", "AbortError"));
          },
          { once: true }
        );
      }

      if (requestBody) {
        request.write(requestBody);
      }

      request.end();
    });
  };
};
