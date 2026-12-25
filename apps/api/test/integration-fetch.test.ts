import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";

import { describe, expect, it, vi } from "vitest";

import { fetchAdminEndpoint } from "../src/infrastructure/admin-endpoint-fetch.js";
import { buildIntegrationFetcher } from "../src/infrastructure/integration-fetch.js";

type RecordedRequest = {
  protocol?: string;
  hostname?: string;
  path?: string;
  cert?: string;
  key?: string;
  ca?: string;
  rejectUnauthorized?: boolean;
};

const makeRequestStub = (recorded: RecordedRequest[]) =>
  vi.fn(
    (
      options: RecordedRequest,
      callback: (response: IncomingMessage) => void
    ) => {
      recorded.push(options);

      const response = new EventEmitter() as IncomingMessage & EventEmitter & {
        statusCode?: number;
        headers?: Record<string, string>;
      };
      response.statusCode = 200;
      response.headers = {
        "content-type": "application/json"
      };

      const request = new EventEmitter() as EventEmitter & {
        write: (chunk: string | Uint8Array | Buffer) => unknown;
        end: () => unknown;
        destroy: (error?: Error) => unknown;
      };

      request.write = vi.fn();
      request.end = () => {
        callback(response);
        response.emit("data", Buffer.from('{"ok":true}'));
        response.emit("end");
        return request;
      };
      request.destroy = (error?: Error) => {
        if (error) {
          request.emit("error", error);
        }
        return request;
      };

      return request;
    }
  ) as unknown as (
    options: RequestOptions,
    callback: (response: IncomingMessage) => void
  ) => {
    on: (event: string, listener: (error: Error) => void) => unknown;
    write: (chunk: string | Uint8Array | Buffer) => unknown;
    end: () => unknown;
    destroy: (error?: Error) => unknown;
  };

describe("buildIntegrationFetcher", () => {
  it("attaches the strict mTLS bundle to outbound HTTPS integrations", async () => {
    const httpCalls: RecordedRequest[] = [];
    const httpsCalls: RecordedRequest[] = [];
    const fetcher = buildIntegrationFetcher(
      {
        FEDERIS_SERVICE_MTLS_MODE: "strict",
        FEDERIS_SERVICE_MTLS_CERT: "cert-pem",
        FEDERIS_SERVICE_MTLS_KEY: "key-pem",
        FEDERIS_SERVICE_MTLS_CA: "ca-pem",
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
        FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local"
      },
      {
        httpRequest: makeRequestStub(httpCalls),
        httpsRequest: makeRequestStub(httpsCalls)
      }
    );

    const response = await fetchAdminEndpoint("https://opa.internal/v1/data/test", {
      method: "POST",
      body: JSON.stringify({ hello: "world" }),
      headers: {
        "content-type": "application/json"
      }
    }, fetcher);

    expect(response.status).toBe(200);
    expect(httpCalls).toHaveLength(0);
    expect(httpsCalls).toHaveLength(1);
    expect(httpsCalls[0]).toBeDefined();
    expect(httpsCalls[0]).toMatchObject({
      protocol: "https:",
      hostname: "opa.internal",
      path: "/v1/data/test",
      cert: "cert-pem",
      key: "key-pem",
      ca: "ca-pem",
      rejectUnauthorized: true,
      lookup: expect.any(Function)
    });
  });

  it("does not attach mTLS material to plain HTTP integrations", async () => {
    const httpCalls: RecordedRequest[] = [];
    const httpsCalls: RecordedRequest[] = [];
    const fetcher = buildIntegrationFetcher(
      {
        FEDERIS_SERVICE_MTLS_MODE: "strict",
        FEDERIS_SERVICE_MTLS_CERT: "cert-pem",
        FEDERIS_SERVICE_MTLS_KEY: "key-pem",
        FEDERIS_SERVICE_MTLS_CA: "ca-pem",
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
        FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local"
      },
      {
        httpRequest: makeRequestStub(httpCalls),
        httpsRequest: makeRequestStub(httpsCalls)
      }
    );

    await fetcher("http://localhost:8181/v1/data/test");

    expect(httpCalls).toHaveLength(1);
    expect(httpsCalls).toHaveLength(0);
    const firstCall = httpCalls[0];
    expect(firstCall).toBeDefined();
    expect(firstCall).toMatchObject({
      protocol: "http:",
      hostname: "localhost",
      path: "/v1/data/test"
    });
    expect(firstCall?.cert).toBeUndefined();
    expect(firstCall?.key).toBeUndefined();
    expect(firstCall?.ca).toBeUndefined();
  });

  it("does not attach the internal mesh CA to genuine external HTTPS endpoints", async () => {
    const httpCalls: RecordedRequest[] = [];
    const httpsCalls: RecordedRequest[] = [];
    const globalFetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));

    const fetcher = buildIntegrationFetcher(
      {
        FEDERIS_SERVICE_MTLS_MODE: "strict",
        FEDERIS_SERVICE_MTLS_CERT: "cert-pem",
        FEDERIS_SERVICE_MTLS_KEY: "key-pem",
        FEDERIS_SERVICE_MTLS_CA: "ca-pem",
        FEDERIS_DEPLOYMENT_PROFILE: "local-demo" as const,
        FEDERIS_ALLOWED_PRIVATE_HOST_SUFFIXES: ".internal,.local,.cluster.local"
      },
      {
        httpRequest: makeRequestStub(httpCalls),
        httpsRequest: makeRequestStub(httpsCalls)
      }
    );

    // A real public API (e.g. DuckDuckGo/Brave/Open-Meteo) — its cert chains to a
    // public CA, not our internal mesh CA. Forcing our CA onto this call would break
    // TLS validation with a confusing "self-signed certificate in certificate chain".
    const response = await fetcher("https://api.duckduckgo.com/?q=test");

    expect(response.status).toBe(200);
    expect(httpCalls).toHaveLength(0);
    expect(httpsCalls).toHaveLength(0);
    expect(globalFetchSpy).toHaveBeenCalledTimes(1);

    globalFetchSpy.mockRestore();
  });
});
