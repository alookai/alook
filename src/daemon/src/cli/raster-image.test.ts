import { describe, expect, it } from "vitest";
import { GifWriter } from "omggif";
import {
  applyExifOrientation,
  decodeRasterImage,
  detectRasterFormat,
  encodeRasterJpeg,
  encodeRasterPng,
  encodeRasterWebp,
  readJpegExifOrientation,
  readRasterMetadata,
  resizeRasterImage,
  type RasterImage,
} from "./raster-image.js";

function solidImage(width: number, height: number, r: number, g: number, b: number, a = 255): RasterImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return { width, height, data };
}

function injectExifOrientation(jpeg: Uint8Array, orientation: number, littleEndian = false): Uint8Array {
  const app1 = new Uint8Array(2 + 2 + 6 + 8 + 2 + 12 + 4);
  const view = new DataView(app1.buffer);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  view.setUint16(2, app1.byteLength - 2, false);
  app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  const tiff = 10;
  if (littleEndian) {
    app1[tiff] = 0x49;
    app1[tiff + 1] = 0x49;
  } else {
    app1[tiff] = 0x4d;
    app1[tiff + 1] = 0x4d;
  }
  view.setUint16(tiff + 2, 0x002a, littleEndian);
  view.setUint32(tiff + 4, 8, littleEndian);
  view.setUint16(tiff + 8, 1, littleEndian);
  view.setUint16(tiff + 10, 0x0112, littleEndian);
  view.setUint16(tiff + 12, 3, littleEndian);
  view.setUint32(tiff + 14, 1, littleEndian);
  view.setUint16(tiff + 18, orientation, littleEndian);
  view.setUint32(tiff + 22, 0, littleEndian);

  const out = new Uint8Array(jpeg.byteLength + app1.byteLength);
  out.set(jpeg.subarray(0, 2), 0);
  out.set(app1, 2);
  out.set(jpeg.subarray(2), 2 + app1.byteLength);
  return out;
}

function createGif(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(width * height * 2 + 1024);
  const writer = new GifWriter(buf, width, height, { palette: [0x123456, 0xffffff] });
  writer.addFrame(0, 0, width, height, new Uint8Array(width * height));
  return buf.subarray(0, writer.end());
}

describe("rasterImage", () => {
  it("encodes and decodes PNG, JPEG, WebP, and GIF with exact dimensions", async () => {
    const base = solidImage(64, 32, 36, 120, 210);
    const png = await encodeRasterPng(base);
    const jpeg = await encodeRasterJpeg(base, 80);
    const webp = await encodeRasterWebp(base, 80);
    const gif = createGif(64, 32);

    expect(detectRasterFormat(png)).toBe("png");
    expect(detectRasterFormat(jpeg)).toBe("jpeg");
    expect(detectRasterFormat(webp)).toBe("webp");
    expect(detectRasterFormat(gif)).toBe("gif");

    for (const [bytes, expected] of [
      [png, "png"],
      [jpeg, "jpeg"],
      [webp, "webp"],
      [gif, "gif"],
    ] as const) {
      expect(await readRasterMetadata(bytes)).toEqual({ format: expected, width: 64, height: 32 });
    }
  });

  it("parses big-endian and little-endian JPEG EXIF orientation and auto-rotates all 8 orientations", async () => {
    const raw = await encodeRasterJpeg(solidImage(40, 20, 200, 50, 50), 85);
    const be6 = injectExifOrientation(raw, 6, false);
    const le8 = injectExifOrientation(raw, 8, true);

    expect(readJpegExifOrientation(be6)).toBe(6);
    expect(readJpegExifOrientation(le8)).toBe(8);

    const rotated = await decodeRasterImage(be6, { autoRotate: true });
    expect(rotated.image.width).toBe(20);
    expect(rotated.image.height).toBe(40);

    const unrotated = await decodeRasterImage(be6, { autoRotate: false });
    expect(unrotated.image.width).toBe(40);
    expect(unrotated.image.height).toBe(20);

    const marker: RasterImage = {
      width: 2,
      height: 1,
      data: new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]),
    };
    for (let orientation = 1; orientation <= 8; orientation += 1) {
      const transformed = applyExifOrientation(marker, orientation);
      expect(transformed.width * transformed.height).toBe(2);
      if (orientation >= 5) {
        expect([transformed.width, transformed.height]).toEqual([1, 2]);
      } else {
        expect([transformed.width, transformed.height]).toEqual([2, 1]);
      }
    }
  });

  it("resizes with inside and cover fits and respects withoutEnlargement", async () => {
    const wide = solidImage(200, 100, 10, 20, 30);
    const inside = await resizeRasterImage(wide, { width: 100, height: 100, fit: "inside", withoutEnlargement: true });
    expect([inside.width, inside.height]).toEqual([100, 50]);

    const small = solidImage(40, 20, 10, 20, 30);
    const kept = await resizeRasterImage(small, { width: 100, height: 100, fit: "inside", withoutEnlargement: true });
    expect([kept.width, kept.height]).toEqual([40, 20]);

    const cover = await resizeRasterImage(wide, { width: 60, height: 60, fit: "cover" });
    expect([cover.width, cover.height]).toEqual([60, 60]);
  });

  it("flattens alpha cleanly when encoding JPEG", async () => {
    const semi = solidImage(8, 8, 200, 100, 50, 128);
    const jpeg = await encodeRasterJpeg(semi, 90);
    expect([...jpeg.subarray(0, 2)]).toEqual([0xff, 0xd8]);
    expect([...jpeg.subarray(-2)]).toEqual([0xff, 0xd9]);
    const decoded = await decodeRasterImage(jpeg);
    expect(decoded.image.data[0]).toBeLessThan(130);
    expect(decoded.image.data[3]).toBe(255);
  });

  it("rejects corrupt bytes and oversized PNG dimensions before decoding", async () => {
    await expect(decodeRasterImage(new Uint8Array([1, 2, 3]))).rejects.toThrow("corrupt");
    const bombHeader = new Uint8Array(24);
    bombHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const view = new DataView(bombHeader.buffer);
    view.setUint32(16, 20_000, false);
    view.setUint32(20, 20_000, false);
    await expect(decodeRasterImage(bombHeader)).rejects.toThrow("safety limit");
  });
});
