import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

const __dirname = dirname(fileURLToPath(import.meta.url));
// See apps/admin/vite.config.ts — the monorepo's single source of truth is
// the root .env, not one per app. loadEnv(mode, ".", "") only ever reads
// this app's own directory, which has no .env file, so every VITE_* var
// silently resolved to its fallback default regardless of the root .env.
const monorepoRoot = resolve(__dirname, "../..");

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, monorepoRoot, "");
  const apiProxyTarget =
    env.VITE_FEDERIS_API_PROXY_TARGET ?? "http://127.0.0.1:4000";

  return {
    envDir: monorepoRoot,
    build: { target: "es2022" },
    esbuild: { target: "es2022" },
    optimizeDeps: {
      esbuildOptions: { target: "es2022" }
    },
    plugins: [react()],
    server: {
      proxy: {
        // ws: the realtime socket (GET /api/realtime) is proxied too.
        "/api": { target: apiProxyTarget, ws: true },
        "/health": apiProxyTarget
      }
    }
  };
});
