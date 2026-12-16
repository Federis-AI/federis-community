import { createJimp } from "@jimp/core";
import jpeg from "@jimp/js-jpeg";
import png from "@jimp/js-png";
import { methods as resize } from "@jimp/plugin-resize";

// Images larger than a model reads are scaled down before they're sent on
// (FEDERIS_IMAGE_MAX_EDGE_PX): vision models resize every image to a working
// size of a megapixel or two anyway, so a 12-megapixel phone photo only
// costs bandwidth and GPU memory. Pure JavaScript (jimp, MIT; jpeg-js /
// pngjs) — no native libraries. PNG stays PNG (screenshots keep sharp
// text), JPEG is re-encoded at quality 90; WebP is passed through as is.
// Never scales up.

const Jimp = createJimp({ formats: [jpeg, png], plugins: [resize] });

export type ImageBytes = { mediaType: string; bytes: Buffer };

export const fitImage = async (image: ImageBytes, maxEdge: number): Promise<ImageBytes & { resized: boolean }> => {
  if (maxEdge <= 0 || (image.mediaType !== "image/png" && image.mediaType !== "image/jpeg")) return { ...image, resized: false };
  let decoded: Awaited<ReturnType<typeof Jimp.fromBuffer>>;
  try {
    decoded = await Jimp.fromBuffer(image.bytes);
  } catch {
    // Not decodable here: the model's own decoder gets the original.
    return { ...image, resized: false };
  }
  const { width, height } = decoded.bitmap;
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { ...image, resized: false };
  const scale = maxEdge / longest;
  decoded.resize({ w: Math.max(1, Math.round(width * scale)), h: Math.max(1, Math.round(height * scale)) });
  const bytes =
    image.mediaType === "image/png" ? await decoded.getBuffer("image/png") : await decoded.getBuffer("image/jpeg", { quality: 90 });
  return { mediaType: image.mediaType, bytes, resized: true };
};
