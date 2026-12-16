import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fetchRemoteImage, isPublicAddress, type RemoteImageFetchOptions } from "../src/infrastructure/remote-image-fetch.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    if (request.url === "/pixel.png") {
      response.writeHead(200, { "content-type": "image/png", "content-length": PNG.length });
      response.end(PNG);
    } else if (request.url === "/page.html") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html></html>");
    } else if (request.url === "/big.png") {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(Buffer.alloc(3_000_000));
    } else if (request.url === "/to-elsewhere") {
      response.writeHead(302, { location: "http://elsewhere.test/pixel.png" });
      response.end();
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://images.test:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// images.test resolves to the local test server; addresses are accepted as
// public only where a test says so.
const options = (overrides: Partial<RemoteImageFetchOptions> = {}): RemoteImageFetchOptions => ({
  mode: "public",
  allowlist: [],
  maxBytes: 1_048_576,
  timeoutMs: 2_000,
  resolve: async () => ["127.0.0.1"],
  addressAllowed: () => true,
  ...overrides
});

describe("fetchRemoteImage", () => {
  it("fetches an image a caller names by URL", async () => {
    const image = await fetchRemoteImage(`${base}/pixel.png`, options());
    expect(image).toEqual({ mediaType: "image/png", bytes: PNG, name: "pixel.png" });
  });

  it("fetches nothing when disabled", async () => {
    await expect(fetchRemoteImage(`${base}/pixel.png`, options({ mode: "disabled" }))).rejects.toThrow(/not fetched on this deployment/);
  });

  it("refuses a host that resolves to a private address in public mode", async () => {
    await expect(fetchRemoteImage(`${base}/pixel.png`, options({ addressAllowed: isPublicAddress }))).rejects.toThrow(/private or reserved address/);
  });

  it("fetches only allowlisted hosts in allowlist mode, on every redirect hop", async () => {
    await expect(fetchRemoteImage(`${base}/pixel.png`, options({ mode: "allowlist", allowlist: ["cdn.example.com"] }))).rejects.toThrow(/not on this deployment's image URL allowlist/);
    expect((await fetchRemoteImage(`${base}/pixel.png`, options({ mode: "allowlist", allowlist: ["images.test"] }))).mediaType).toBe("image/png");
    await expect(fetchRemoteImage(`${base}/to-elsewhere`, options({ mode: "allowlist", allowlist: ["images.test"] }))).rejects.toThrow(/elsewhere.test is not on/);
  });

  it("applies the egress policy", async () => {
    const egress = { check: () => ({ allowed: false, reason: "Allowlist mode: no matching ALLOW rule" }) };
    await expect(fetchRemoteImage(`${base}/pixel.png`, options({ egress }))).rejects.toThrow(/Egress policy blocks images.test/);
  });

  it("refuses what isn't an image, and images over the limit", async () => {
    await expect(fetchRemoteImage(`${base}/page.html`, options())).rejects.toThrow(/not a PNG, JPEG or WebP image/);
    await expect(fetchRemoteImage(`${base}/big.png`, options())).rejects.toThrow(/exceeds the 1 MB limit/);
    await expect(fetchRemoteImage("file:///etc/passwd", options())).rejects.toThrow(/Only http\(s\)/);
  });
});

describe("isPublicAddress", () => {
  it.each([
    ["8.8.8.8", true],
    ["2606:4700:4700::1111", true],
    ["10.1.2.3", false],
    ["172.20.0.5", false],
    ["192.168.1.34", false],
    ["127.0.0.1", false],
    ["169.254.169.254", false],
    ["100.64.0.1", false],
    ["::1", false],
    ["fd00::1", false],
    ["fe80::1", false],
    ["::ffff:10.0.0.1", false],
    ["not-an-ip", false]
  ])("%s → %s", (address, expected) => {
    expect(isPublicAddress(address)).toBe(expected);
  });
});
