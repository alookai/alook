import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  ICON_CROP_OUTPUT_SIZE,
  MAX_ICON_SOURCE_FILE_SIZE_BYTES,
  MAX_SERVER_ICON_SIZE_BYTES,
} from "@alook/shared/constants/community";
import { prepareCliAvatarUpload } from "./avatarImage.js";

describe("prepareCliAvatarUpload", () => {
  it("resizes a large static PNG inside 256px and encodes WebP q80", async () => {
    const source = await sharp({
      create: { width: 1024, height: 512, channels: 4, background: { r: 24, g: 120, b: 220, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const prepared = await prepareCliAvatarUpload("avatar.png", source, "image/png");
    const meta = await sharp(prepared.data).metadata();

    expect(prepared.filename).toBe("avatar.webp");
    expect(prepared.contentType).toBe("image/webp");
    expect(prepared.data.byteLength).toBeLessThanOrEqual(MAX_SERVER_ICON_SIZE_BYTES);
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(ICON_CROP_OUTPUT_SIZE);
    expect(meta.height).toBe(128);
  });

  it("does not enlarge static images smaller than 256px", async () => {
    const source = await sharp({
      create: { width: 120, height: 80, channels: 3, background: "#334455" },
    })
      .jpeg()
      .toBuffer();

    const prepared = await prepareCliAvatarUpload("small.jpg", source, "image/jpeg");
    const meta = await sharp(prepared.data).metadata();

    expect(prepared.filename).toBe("small.webp");
    expect(prepared.contentType).toBe("image/webp");
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(120);
    expect(meta.height).toBe(80);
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
