import { lookup as dnsLookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

// Admin-supplied endpoint URLs (Ollama, connectors, external providers)
// legitimately point at private addresses: an on-prem Ollama at 10.x is the
// feature. What no endpoint legitimately needs is the link-local range, which
// is where cloud instance-metadata services (169.254.169.254, fd00:ec2::254)
// hand out node credentials. This rejects exactly those targets — a literal
// address, or a hostname that resolves to one — and leaves private ranges
// alone. It is a pre-flight check: it narrows the window, it does not pin the
// connection to the checked address.

const blocked = new BlockList();
blocked.addSubnet("169.254.0.0", 16, "ipv4"); // link-local incl. cloud metadata
blocked.addSubnet("fe80::", 10, "ipv6"); // IPv6 link-local
blocked.addAddress("fd00:ec2::254", "ipv6"); // AWS IPv6 metadata
blocked.addAddress("100.100.100.200", "ipv4"); // Alibaba Cloud metadata

const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "instance-data"]);

export type TargetResolver = (hostname: string) => Promise<string[]>;

const defaultResolve: TargetResolver = async (hostname) => {
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("dns timeout")), 2_000).unref());
  const answers = await Promise.race([dnsLookup(hostname, { all: true }), timeout]);
  return answers.map((a) => a.address);
};

const isBlockedAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 0) return false;
  // ::ffff:169.254.169.254 — an IPv4 address in IPv6 clothing.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(address);
  if (mapped?.[1]) return blocked.check(mapped[1], "ipv4");
  return blocked.check(address, family === 6 ? "ipv6" : "ipv4");
};

/** A reason string when `url` targets a metadata/link-local address, else undefined. */
export const blockedInternalTarget = async (
  url: string,
  resolve: TargetResolver = defaultResolve
): Promise<string | undefined> => {
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  } catch {
    return undefined; // not a URL — callers already reject that
  }
  const reason = `"${hostname}" is a link-local or cloud-metadata address and cannot be used as an endpoint.`;
  if (METADATA_HOSTS.has(hostname) || isBlockedAddress(hostname)) return reason;
  if (isIP(hostname) !== 0) return undefined;
  try {
    const addresses = await resolve(hostname);
    return addresses.some(isBlockedAddress) ? reason : undefined;
  } catch {
    return undefined; // unresolvable: the request itself will fail
  }
};
