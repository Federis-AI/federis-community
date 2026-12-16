// Pre-compresses every compressible file under dist/ into sibling .gz and
// .br files at build time, so serve-static.mjs can serve the already-
// compressed bytes directly instead of doing runtime compression on every
// request (or, as was the case before this existed, not compressing at all
// — confirmed live that platform.federis.example.com's uncompressed ~2.6MB main JS
// chunk took over a minute to download on a real client's slower
// connection, per the ingress access logs). Brotli at quality 11 (the max)
// is only fast enough to do at build time, not per-request — that's exactly
// why precompression exists here rather than compressing on the fly.
// Runs once at build time; zero runtime CPU cost either way.
import { createGzip, createBrotliCompress, constants as zlibConstants } from "node:zlib";
import { createReadStream, createWriteStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";

const distDir = fileURLToPath(new URL("../dist/", import.meta.url));
const compressibleExtensions = new Set([".js", ".css", ".html", ".json", ".svg"]);
// Not worth pre-compressing: negligible size, or already-compressed formats
// (png/jpg/webp aren't emitted by this build, but excluded on principle).
const minSizeBytes = 1024;

let compressedCount = 0;
let totalOriginalBytes = 0;
let totalGzipBytes = 0;
let totalBrotliBytes = 0;

const walk = async (directory) => {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await walk(path);
      continue;
    }
    if (!compressibleExtensions.has(extname(entry.name))) continue;

    const { size } = await stat(path);
    if (size < minSizeBytes) continue;

    await pipeline(createReadStream(path), createGzip({ level: 9 }), createWriteStream(`${path}.gz`));
    await pipeline(
      createReadStream(path),
      createBrotliCompress({
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: size
        }
      }),
      createWriteStream(`${path}.br`)
    );
    const { size: gzipSize } = await stat(`${path}.gz`);
    const { size: brotliSize } = await stat(`${path}.br`);
    compressedCount += 1;
    totalOriginalBytes += size;
    totalGzipBytes += gzipSize;
    totalBrotliBytes += brotliSize;
  }
};

await walk(distDir);

const gzipRatio = totalOriginalBytes > 0 ? (1 - totalGzipBytes / totalOriginalBytes) * 100 : 0;
const brotliRatio = totalOriginalBytes > 0 ? (1 - totalBrotliBytes / totalOriginalBytes) * 100 : 0;
console.log(
  `Pre-compressed ${compressedCount} file(s): ${(totalOriginalBytes / 1024).toFixed(1)}KB -> ` +
    `gzip ${(totalGzipBytes / 1024).toFixed(1)}KB (${gzipRatio.toFixed(1)}% smaller), ` +
    `brotli ${(totalBrotliBytes / 1024).toFixed(1)}KB (${brotliRatio.toFixed(1)}% smaller)`
);
