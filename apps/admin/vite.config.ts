import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { visualizer } from "rollup-plugin-visualizer";

const __dirname = dirname(fileURLToPath(import.meta.url));
// The monorepo's single source of truth is the root .env, not one per app
// (see apps/api's `tsx --env-file=../../.env`). Vite's own default envDir is
// this app's own directory, which has no .env file at all — without this,
// every VITE_* var here silently resolves to its fallback default forever,
// regardless of what's set in the root .env.
const monorepoRoot = resolve(__dirname, "../..");

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, monorepoRoot, "");
  const apiProxyTarget =
    env.VITE_FEDERIS_API_PROXY_TARGET ?? "http://127.0.0.1:4000";
  return {
    // Only point envDir at the shared root .env for local dev — that file
    // carries loopback defaults (e.g. VITE_FEDERIS_API_BASE_URL=http://localhost:4000)
    // that must never be statically baked into a production bundle via
    // import.meta.env (apps/admin/src/lib/runtime-config.ts reads that var
    // as a build-time fallback; production is meant to get it at runtime
    // instead). scripts/verify-production-bundle.mjs enforces this — leave
    // envDir disabled in production mode so Vite doesn't load any .env file
    // (this app's own directory has none anyway) rather than the shared
    // root one used for local dev.
    envDir: mode === "production" ? false : monorepoRoot,
    resolve: {
      // The admin console embeds the chat workspace from a sibling workspace.
      // Force both surfaces to share one React dispatcher in production.
      dedupe: ["react", "react-dom"]
    },
    build: {
      target: "es2022"
    },
    esbuild: {
      target: "es2022"
    },
    optimizeDeps: {
      esbuildOptions: {
        target: "es2022"
      },
      include: ["react-router", "react-router-dom"]
    },
    plugins: [
      react(),
      ...(process.env.ANALYZE_BUNDLE
        ? [visualizer({ filename: "dist/bundle-analysis.html", gzipSize: true, template: "treemap" })]
        : [])
    ],
    server: {
      proxy: {
        // ws: the realtime socket (GET /api/realtime) is proxied too.
        "/api": { target: apiProxyTarget, ws: true },
        "/health": apiProxyTarget,
        "/v1": apiProxyTarget
      }
    }
  };
});
