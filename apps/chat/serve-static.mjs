import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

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
  let pathname;
  try {
    pathname = decodeURIComponent(url.split("?")[0] || "/");
  } catch {
    return { error: 400 };
  }
  if (pathname === "/runtime-config.js") return { path: runtimeConfigPath };
  const normalized = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  const requested = resolve(join(root, normalized));

  if (requested !== root && !requested.startsWith(root + sep)) return { error: 404 };
  if (existsSync(requested) && statSync(requested).isFile()) return { path: requested };
  return { path: join(root, "index.html") };
};

createServer((request, response) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { "content-type": "text/plain; charset=utf-8", allow: "GET, HEAD" });
    response.end("Method not allowed");
    return;
  }

  const resolved = resolveAsset(request.url);
  if (resolved.error === 400) {
    response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    response.end("Bad request");
    return;
  }

  const assetPath = resolved.path;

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
    response.end(request.method === "HEAD" ? undefined : buffer);
    return;
  }

  const acceptEncoding = request.headers["accept-encoding"] || "";
  const brotliPath = `${assetPath}.br`;
  const gzipPath = `${assetPath}.gz`;
  const useBrotli = acceptEncoding.includes("br") && existsSync(brotliPath);
  const useGzip = !useBrotli && acceptEncoding.includes("gzip") && existsSync(gzipPath);
  const servedPath = useBrotli ? brotliPath : useGzip ? gzipPath : assetPath;

  response.writeHead(200, {
    "cache-control": "public, max-age=31536000, immutable",
    "content-type": contentTypes.get(extname(assetPath)) ?? "application/octet-stream",
    ...(useBrotli ? { "content-encoding": "br" } : useGzip ? { "content-encoding": "gzip" } : {}),
    vary: "Accept-Encoding",
    "content-security-policy": contentSecurityPolicy,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(self), geolocation=()"
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  const stream = createReadStream(servedPath);
  stream.on("error", () => {
    if (!response.headersSent) {
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    }
    response.end();
  });
  stream.pipe(response);
}).listen(port, "0.0.0.0", () => {
  console.log(`Federis AI chat listening on 0.0.0.0:${port}`);
});
