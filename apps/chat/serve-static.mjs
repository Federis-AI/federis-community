import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";

const root = resolve("/workspace/apps/chat/dist");
const runtimeConfigPath = resolve(
  process.env.FEDERIS_CHAT_RUNTIME_CONFIG_PATH || "/tmp/runtime-config.js"
);
const port = Number(process.env.PORT || 5175);
const assetVersion = process.env.FEDERIS_CHAT_ASSET_VERSION ?? String(Date.now());
const safeOrigin = (value) => {
  try {
    return value ? new URL(value).origin : undefined;
  } catch {
    return undefined;
  }
};
const connectOrigins = [
  safeOrigin(process.env.VITE_FEDERIS_API_BASE_URL),
  safeOrigin(process.env.VITE_FEDERIS_KEYCLOAK_ISSUER)
].filter(Boolean);
const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  `connect-src 'self' ${connectOrigins.join(" ")}`.trim(),
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'"
].join("; ");

const contentTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".ico", "image/x-icon"],
  [".png", "image/png"],
  [".webp", "image/webp"]
]);

const resolveAsset = (url = "/") => {
  const pathname = decodeURIComponent(url.split("?")[0] || "/");
  if (pathname === "/runtime-config.js") return runtimeConfigPath;
  const normalized = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  const requested = resolve(join(root, normalized));

  if (!requested.startsWith(root)) return null;
  if (existsSync(requested) && statSync(requested).isFile()) return requested;
  return join(root, "index.html");
};

createServer((request, response) => {
  const assetPath = resolveAsset(request.url);

  if (!assetPath || !existsSync(assetPath)) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  const isDynamic =
    assetPath.endsWith("index.html") || assetPath.endsWith("runtime-config.js");

  if (isDynamic) {
    let body = readFileSync(assetPath, "utf8");
    if (assetPath.endsWith("index.html")) {
      body = body.replaceAll(
        /(src|href)="(\/assets\/[^"]+)"/g,
        `$1="$2?v=${assetVersion}"`
      );
    }
    const buffer = Buffer.from(body, "utf8");
    response.writeHead(200, {
      "cache-control": "no-store",
      "content-security-policy": contentSecurityPolicy,
      "content-length": String(buffer.length),
      "content-type": contentTypes.get(extname(assetPath)) ?? "application/octet-stream",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "permissions-policy": "camera=(), microphone=(self), geolocation=()"
    });
    response.end(buffer);
    return;
  }

  response.writeHead(200, {
    "cache-control": "public, max-age=31536000, immutable",
    "content-type": contentTypes.get(extname(assetPath)) ?? "application/octet-stream",
    "content-security-policy": contentSecurityPolicy,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(self), geolocation=()"
  });
  createReadStream(assetPath).pipe(response);
}).listen(port, "0.0.0.0", () => {
  console.log(`Federis AI chat listening on 0.0.0.0:${port}`);
});
