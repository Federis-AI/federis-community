import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "tsup";

rmSync(resolve("dist"), { recursive: true, force: true });

await build({
  entry: {
    server: "src/server.ts",
    "scripts/migrate": "src/scripts/migrate.ts"
  },
  format: ["esm"],
  dts: false,
  splitting: true,
  clean: true,
  outDir: "dist",
  platform: "node",
  target: "node22",
  noExternal: ["@federis/contracts", "@federis/test-data", "@federis/aws-sigv4"],
  config: false
});
