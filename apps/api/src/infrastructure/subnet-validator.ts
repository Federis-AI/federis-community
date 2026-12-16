/**
 * Subnet validation utilities for routing-engine subnet mismatch detection.
 * Story 027: Alert when a request's source IP doesn't match the expected subnet
 * for the declared region/tenant.
 */

/**
 * Parse a CIDR string into its network address and bitmask (as 32-bit integers).
 * Throws if the CIDR is malformed.
 */
export const parseCidr = (cidr: string): { network: number; mask: number } => {
  const [ipPart, prefixPart] = cidr.trim().split("/");

  if (!ipPart || prefixPart === undefined) {
    throw new Error(`Invalid CIDR notation: "${cidr}"`);
  }

  const prefixLen = parseInt(prefixPart, 10);

  if (isNaN(prefixLen) || prefixLen < 0 || prefixLen > 32) {
    throw new Error(`Invalid CIDR prefix length in: "${cidr}"`);
  }

  const network = ipToInt(ipPart);

  // Build the bitmask: e.g. /24 → 0xFFFFFF00
  // For prefixLen == 0 the mask is 0 (matches everything), handled via >>> 0
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;

  return { network: (network & mask) >>> 0, mask };
};

/**
 * Convert a dotted-decimal IPv4 address string to a 32-bit unsigned integer.
 * Throws if the string is not a valid IPv4 address.
 */
export const ipToInt = (ip: string): number => {
  const parts = ip.trim().split(".");

  if (parts.length !== 4) {
    throw new Error(`Not a valid IPv4 address: "${ip}"`);
  }

  let result = 0;

  for (const part of parts) {
    const octet = parseInt(part, 10);

    if (isNaN(octet) || octet < 0 || octet > 255 || String(octet) !== part.trim()) {
      throw new Error(`Not a valid IPv4 address: "${ip}"`);
    }

    result = ((result << 8) | octet) >>> 0;
  }

  return result;
};

/**
 * Return true if the given IPv4 address string falls within the CIDR range.
 * Returns false (not throws) for any parse error so callers can use it as a
 * simple predicate.
 */
export const isInSubnet = (ip: string, cidr: string): boolean => {
  try {
    const { network, mask } = parseCidr(cidr);
    const addr = ipToInt(ip);
    return ((addr & mask) >>> 0) === network;
  } catch {
    return false;
  }
};

const LOCALHOST_ADDRESSES = new Set([
  "127.0.0.1",
  "::1",
  "[::1]",
  "localhost"
]);

/**
 * Return true if the IP is a loopback / localhost address.
 */
export const isLocalhost = (ip: string): boolean =>
  LOCALHOST_ADDRESSES.has(ip.trim().toLowerCase());

/**
 * Check whether a source IP is contained in any of the expected subnets.
 *
 * @returns `{ valid: true, mismatch: false }` when the IP is in any subnet,
 *          `{ valid: false, mismatch: true }` otherwise.
 *          CIDRs that cannot be parsed are silently skipped.
 */
export const validateRequestSubnet = (
  sourceIp: string,
  expectedSubnets: string[]
): { valid: boolean; mismatch: boolean } => {
  for (const cidr of expectedSubnets) {
    if (isInSubnet(sourceIp, cidr)) {
      return { valid: true, mismatch: false };
    }
  }

  return { valid: false, mismatch: true };
};

/**
 * Parse a comma-separated list of CIDR strings into a trimmed, non-empty array.
 * Invalid entries are silently dropped.
 */
export const parseExpectedSubnets = (raw: string): string[] =>
  raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => {
      if (!s) return false;
      try {
        parseCidr(s);
        return true;
      } catch {
        return false;
      }
    });
