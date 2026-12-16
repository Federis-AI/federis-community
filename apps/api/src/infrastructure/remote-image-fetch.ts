import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

// Fetching an image a caller names by URL (OpenAI `image_url: "https://..."`)
// — off unless an administrator enables it (FEDERIS_REMOTE_IMAGE_FETCH):
// an air-gapped or sovereign deployment has no business reaching out, and a
// server that fetches caller-named URLs is a server-side request forgery
// vector. When enabled, every hop is checked before connecting: the URL's
// host against the allowlist (allowlist mode) and the platform's egress
// policy, and (public mode) every address the host resolves to against
// private, loopback, link-local and cloud-metadata ranges. The connection
// goes to the checked address itself, so a second DNS answer can't swap in
// an internal one.

export type RemoteImageFetchMode = "disabled" | "allowlist" | "public";

export type RemoteImageFetchOptions = {
  mode: RemoteImageFetchMode;
  /** Hostnames or "*.domain" patterns allowed in allowlist mode. */
  allowlist: string[];
  maxBytes: number;
  timeoutMs: number;
  maxRedirects?: number;
  egress?: { check(url: string): { allowed: boolean; reason: string } };
  /** Resolves a hostname (tests substitute their own). */
  resolve?: (hostname: string) => Promise<string[]>;
  /** Whether an address may be connected to (tests substitute their own). */
  addressAllowed?: (address: string) => boolean;
};

export class RemoteImageFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteImageFetchError";
  }
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4]
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["2001:db8::", 32]
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

/** A public unicast address: not private, loopback, link-local, metadata, multicast or reserved. */
export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(address);
    if (mapped) return !blocked.check(mapped[1]!, "ipv4");
    return !blocked.check(address, "ipv6");
  }
  return false;
};

const hostAllowed = (hostname: string, allowlist: string[]): boolean => {
  const host = hostname.toLowerCase();
  return allowlist.some((entry) => {
    const pattern = entry.trim().toLowerCase();
    if (!pattern) return false;
    if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1)) || host === pattern.slice(2);
    return host === pattern;
  });
};

const defaultResolve = async (hostname: string): Promise<string[]> =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

const get = (url: URL, address: string, timeoutMs: number): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: { accept: "image/png, image/jpeg, image/webp", "user-agent": "FederisAI-ImageFetch/1.0" },
        // Connect to the address that was checked; TLS still verifies the hostname.
        lookup: ((_host: string, lookupOptions: { all?: boolean }, callback: (...args: unknown[]) => void) =>
          lookupOptions?.all
            ? callback(null, [{ address, family: isIP(address) }])
            : callback(null, address, isIP(address))) as never,
        timeout: timeoutMs
      },
      resolve
    );
    request.on("timeout", () => request.destroy(new RemoteImageFetchError(`Fetching ${url.host} timed out.`)));
    request.on("error", reject);
    request.end();
  });

/** Fetches an image a caller named by URL, under the configured policy. */
export const fetchRemoteImage = async (
  rawUrl: string,
  options: RemoteImageFetchOptions
): Promise<{ mediaType: string; bytes: Buffer; name: string }> => {
  if (options.mode === "disabled") {
    throw new RemoteImageFetchError("Image URLs are not fetched on this deployment; send the image as a base64 data:image/... URI.");
  }
  const resolve = options.resolve ?? defaultResolve;
  const addressAllowed = options.addressAllowed ?? isPublicAddress;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new RemoteImageFetchError("image_url is not a valid URL.");
  }

  for (let hop = 0; hop <= (options.maxRedirects ?? 3); hop += 1) {
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new RemoteImageFetchError("Only http(s) image URLs are fetched.");
    if (url.username || url.password) throw new RemoteImageFetchError("Image URLs with credentials are not fetched.");
    if (options.mode === "allowlist" && !hostAllowed(url.hostname, options.allowlist)) {
      throw new RemoteImageFetchError(`${url.hostname} is not on this deployment's image URL allowlist.`);
    }
    const egress = options.egress?.check(url.toString());
    if (egress && !egress.allowed) throw new RemoteImageFetchError(`Egress policy blocks ${url.hostname}: ${egress.reason}`);
    const hostname = url.hostname.replace(/^\[|\]$/gu, "");
    const addresses = isIP(hostname) ? [hostname] : await resolve(hostname).catch(() => []);
    if (addresses.length === 0) throw new RemoteImageFetchError(`${url.hostname} could not be resolved.`);
    // Public mode connects only to public addresses. Allowlist mode trusts
    // the hosts an administrator listed — on-prem image stores often sit on
    // internal addresses — and still re-checks the list on every redirect.
    if (options.mode === "public" && !addresses.every(addressAllowed)) {
      throw new RemoteImageFetchError(`${url.hostname} resolves to a private or reserved address; not fetched.`);
    }

    const response = await get(url, addresses[0]!, options.timeoutMs);
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume();
      url = new URL(response.headers.location, url);
      continue;
    }
    if (status !== 200) {
      response.resume();
      throw new RemoteImageFetchError(`Fetching the image returned HTTP ${status}.`);
    }
    const mediaType = String(response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (!IMAGE_TYPES.has(mediaType)) {
      response.resume();
      throw new RemoteImageFetchError(`The URL is not a PNG, JPEG or WebP image (${mediaType || "no content type"}).`);
    }
    const declared = Number(response.headers["content-length"] ?? 0);
    if (declared > options.maxBytes) {
      response.resume();
      throw new RemoteImageFetchError(`The image exceeds the ${Math.floor(options.maxBytes / 1_048_576)} MB limit.`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += (chunk as Buffer).length;
      if (size > options.maxBytes) {
        response.destroy();
        throw new RemoteImageFetchError(`The image exceeds the ${Math.floor(options.maxBytes / 1_048_576)} MB limit.`);
      }
      chunks.push(chunk as Buffer);
    }
    const name = decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) ?? "image").slice(0, 200) || "image";
    return { mediaType, bytes: Buffer.concat(chunks), name };
  }
  throw new RemoteImageFetchError("Too many redirects while fetching the image.");
};
