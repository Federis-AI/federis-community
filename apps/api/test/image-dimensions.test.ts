import { describe, expect, it } from "vitest";

import { imageDimensions, nearestAspectRatio } from "../src/application/image-dimensions.js";

describe("imageDimensions", () => {
  it("reads PNG, JPEG and WebP headers", () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAAFUlEQVR4nGP4z8BAEiJN9agGWmkAACRlj3GqMTmoAAAAAElFTkSuQmCC", "base64");
    expect(imageDimensions(png)).toEqual({ width: 16, height: 9 });
    // SOI, APP0 (length 16), SOF0: length 17, precision 8, height 768, width 1360.
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
      Buffer.alloc(14),
      Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x00, 0x05, 0x50, 0x03]),
      Buffer.alloc(8)
    ]);
    expect(imageDimensions(jpeg)).toEqual({ width: 1360, height: 768 });
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "ascii");
    webp.write("WEBP", 8, "ascii");
    webp.write("VP8X", 12, "ascii");
    webp.writeUIntLE(767, 24, 3);
    webp.writeUIntLE(1359, 27, 3);
    expect(imageDimensions(webp)).toEqual({ width: 768, height: 1360 });
  });

  it("returns nothing for bytes it can't read", () => {
    expect(imageDimensions(Buffer.from("not an image"))).toBeUndefined();
  });
});

describe("nearestAspectRatio", () => {
  it("snaps to the closest supported ratio", () => {
    expect(nearestAspectRatio(1024, 1024)).toBe("1:1");
    expect(nearestAspectRatio(1360, 768)).toBe("16:9");
    expect(nearestAspectRatio(768, 1360)).toBe("9:16");
    expect(nearestAspectRatio(1184, 880)).toBe("4:3");
    expect(nearestAspectRatio(880, 1184)).toBe("3:4");
  });
});
