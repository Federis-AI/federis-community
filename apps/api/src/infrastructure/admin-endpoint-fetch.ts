import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";

import { Agent } from "undici";

// Private inference and connector services are valid targets. Link-local and
// cloud metadata addresses are never needed for these HTTP requests.
const blocked = new BlockList();
blocked.addSubnet("169.254.0.0", 16, "ipv4");
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addAddress("fd00:ec2::254", "ipv6");
blocked.addAddress("100.100.100.200", "ipv4");
const blockedNames = new Set(["metadata.google.internal", "metadata.goog", "instance-data"]);

const isBlockedAddress = (address: string): boolean => {
  const family = isIP(address);
  return family !== 0 && blocked.check(address, family === 6 ? "ipv6" : "ipv4");
};

const blockedTarget = () => new Error("Link-local and cloud metadata addresses are not allowed as HTTP endpoints.");

const guardedLookup: LookupFunction = (hostname, options, callback) => {
  // Validate the DNS answers passed to the socket while preserving the
  // original hostname for HTTP Host and TLS validation.
  lookup(hostname, options, (error, result, family) => {
    if (error) return callback(error, result, family);
    const answers = Array.isArray(result) ? result.map(({ address }) => address) : [result];
    if (answers.some(isBlockedAddress)) return callback(blockedTarget(), "", 0);
    callback(null, result, family);
  });
};

const dispatcher = new Agent({ connect: { lookup: guardedLookup } });
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

// The integration fetcher can use node:http or node:https for mutual TLS.
// Carry the same socket policy to that transport as well as to native fetch.
export const adminEndpointLookup = Symbol("adminEndpointLookup");
export type AdminEndpointRequestInit = RequestInit & { [adminEndpointLookup]?: LookupFunction };

/** Fetch an operator-configured endpoint without following redirects. */
export const fetchAdminEndpoint = async (
  input: URL | string,
  init: RequestInit,
  fetcher: typeof fetch = fetch
): Promise<Response> => {
  const url = new URL(input);
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error("Configure an HTTP or HTTPS endpoint without URL credentials.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
  // The socket does not use DNS lookup for a literal address.
  if (blockedNames.has(hostname) || isBlockedAddress(hostname)) throw blockedTarget();
  const options = { ...init, redirect: "error" as const, dispatcher, [adminEndpointLookup]: guardedLookup };
  const response = await fetcher(typeof input === "string" ? url.href : url, options);
  if (redirectStatuses.has(response.status)) {
    await response.body?.cancel();
    throw new Error("Configure the final HTTP endpoint directly. Redirects are not allowed.");
  }
  return response;
};
