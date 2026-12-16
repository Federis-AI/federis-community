import { readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const distDir = fileURLToPath(new URL("../dist/", import.meta.url));
// Local service addresses can legitimately appear in infrastructure forms and
// scenario data. The admin browser itself must never be compiled to call the
// local development API on port 4000.
const forbidden = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):4000(?:\/|["'`]|$)/i;
const textExtensions = new Set([".css", ".html", ".js", ".json", ".map"]);

const inspect = async (directory) => {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await inspect(path);
      continue;
    }
    if (!textExtensions.has(extname(entry.name))) continue;

    const content = await readFile(path, "utf8");
    const match = content.match(forbidden);
    if (match) {
      throw new Error(
        `Production bundle contains forbidden loopback URL ${match[0]} in ${path}`
      );
    }
  }
};

await inspect(distDir);
