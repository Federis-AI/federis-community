import { createJimp } from "@jimp/core";
import jpeg from "@jimp/js-jpeg";
import png from "@jimp/js-png";
import { describe, expect, it } from "vitest";

import { fitImage } from "../src/infrastructure/image-resize.js";

const Jimp = createJimp({ formats: [png, jpeg] });

const pngOf = async (width: number, height: number): Promise<Buffer> =>
  new Jimp({ width, height, color: 0x3366ccff }).getBuffer("image/png");

const jpegOf = async (width: number, height: number): Promise<Buffer> =>
  new Jimp({ width, height, color: 0x3366ccff }).getBuffer("image/jpeg", { quality: 90 });

const sizeOf = async (bytes: Buffer) => {
  const image = await Jimp.fromBuffer(bytes);
  return [image.bitmap.width, image.bitmap.height];
};

describe("fitImage", () => {
  it("scales an image larger than the limit down to it, keeping the aspect ratio and format", async () => {
    const result = await fitImage({ mediaType: "image/png", bytes: await pngOf(1200, 600) }, 400);

    expect(result.resized).toBe(true);
    expect(result.mediaType).toBe("image/png");
    expect(await sizeOf(result.bytes)).toEqual([400, 200]);
  });

  it("scales a JPEG down and re-encodes it as a JPEG", async () => {
    const result = await fitImage({ mediaType: "image/jpeg", bytes: await jpegOf(1200, 600) }, 400);

    expect(result.resized).toBe(true);
    expect(result.mediaType).toBe("image/jpeg");
    // JPEG files start with the bytes FF D8.
    expect([...result.bytes.subarray(0, 2)]).toEqual([0xff, 0xd8]);
    expect(await sizeOf(result.bytes)).toEqual([400, 200]);
  });

  it("leaves an image within the limit, a WebP, and an undecodable one untouched", async () => {
    const small = await pngOf(400, 300);
    expect(await fitImage({ mediaType: "image/png", bytes: small }, 1000)).toEqual({ mediaType: "image/png", bytes: small, resized: false });

    const webp = Buffer.from("RIFF0000WEBPVP8 ");
    expect(await fitImage({ mediaType: "image/webp", bytes: webp }, 10)).toEqual({ mediaType: "image/webp", bytes: webp, resized: false });

    const broken = Buffer.from("not an image");
    expect(await fitImage({ mediaType: "image/jpeg", bytes: broken }, 10)).toEqual({ mediaType: "image/jpeg", bytes: broken, resized: false });
  });

  it("does nothing when resizing is off", async () => {
    const large = await pngOf(1200, 600);
    expect((await fitImage({ mediaType: "image/png", bytes: large }, 0)).resized).toBe(false);
  });
});
