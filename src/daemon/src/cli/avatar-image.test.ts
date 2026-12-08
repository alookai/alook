import { describe, expect, it } from "vitest";
import {
  ICON_CROP_OUTPUT_SIZE,
  MAX_ICON_SOURCE_FILE_SIZE_BYTES,
  MAX_SERVER_ICON_SIZE_BYTES,
} from "@alook/shared/constants/community";
import { prepareCliAvatarUpload } from "./avatar-image.js";
import {
  encodeRasterJpeg,
  encodeRasterPng,
  readRasterMetadata,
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

function withExifOrientation6(jpeg: Uint8Array): Uint8Array {
  const app1 = new Uint8Array(36);
  const view = new DataView(app1.buffer);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  view.setUint16(2, 34, false);
  app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d], 4);
  view.setUint16(12, 0x002a, false);
  view.setUint32(14, 8, false);
  view.setUint16(18, 1, false);
  view.setUint16(20, 0x0112, false);
  view.setUint16(22, 3, false);
  view.setUint32(24, 1, false);
  view.setUint16(28, 6, false);
  const out = new Uint8Array(jpeg.byteLength + app1.byteLength);
  out.set(jpeg.subarray(0, 2), 0);
  out.set(app1, 2);
  out.set(jpeg.subarray(2), 2 + app1.byteLength);
  return out;
}

describe("prepareCliAvatarUpload", () => {
  it("resizes a large static PNG inside 256px and encodes WebP q80", async () => {
    const source = await encodeRasterPng(solidImage(1024, 512, 24, 120, 220));

    const prepared = await prepareCliAvatarUpload("avatar.png", source, "image/png");
    const meta = await readRasterMetadata(prepared.data);

    expect(prepared.filename).toBe("avatar.webp");
    expect(prepared.contentType).toBe("image/webp");
    expect(prepared.data.byteLength).toBeLessThanOrEqual(MAX_SERVER_ICON_SIZE_BYTES);
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(ICON_CROP_OUTPUT_SIZE);
    expect(meta.height).toBe(128);
  });

  it("does not enlarge static images smaller than 256px and applies EXIF orientation", async () => {
    const source = withExifOrientation6(await encodeRasterJpeg(solidImage(120, 80, 0x33, 0x44, 0x55), 85));

    const prepared = await prepareCliAvatarUpload("small.jpg", source, "image/jpeg");
    const meta = await readRasterMetadata(prepared.data);

    expect(prepared.filename).toBe("small.webp");
    expect(prepared.contentType).toBe("image/webp");
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(80);
    expect(meta.height).toBe(120);
  });

  it("preserves GIF avatars unchanged when within the 1 MiB limit and rejects oversize GIFs", async () => {
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    const prepared = await prepareCliAvatarUpload("anim.gif", gifBytes, "image/gif");

    expect(prepared.filename).toBe("anim.gif");
    expect(prepared.contentType).toBe("image/gif");
    expect(prepared.data).toEqual(gifBytes);

    await expect(
      prepareCliAvatarUpload("big.gif", new Uint8Array(MAX_SERVER_ICON_SIZE_BYTES + 1), "image/gif"),
    ).rejects.toThrow("avatar too large");
  });

  it("rejects empty files, unsupported MIME types, corrupt images, and sources over 15 MiB", async () => {
    await expect(prepareCliAvatarUpload("empty.png", new Uint8Array(), "image/png"))
      .rejects.toThrow("empty");
    await expect(prepareCliAvatarUpload("vec.svg", new Uint8Array([1]), "image/svg+xml"))
      .rejects.toThrow("png / jpeg / webp / gif");
    await expect(prepareCliAvatarUpload("corrupt.png", new Uint8Array([1, 2, 3]), "image/png"))
      .rejects.toThrow("invalid avatar image");
    await expect(
      prepareCliAvatarUpload("huge.png", new Uint8Array(MAX_ICON_SOURCE_FILE_SIZE_BYTES + 1), "image/png"),
    ).rejects.toThrow("avatar too large");
  });
});
