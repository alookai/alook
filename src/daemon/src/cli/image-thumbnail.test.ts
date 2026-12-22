import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareCommunityImageUpload } from "./image-thumbnail.js";

const mockDecode = vi.hoisted(() => vi.fn());
const mockResize = vi.hoisted(() => vi.fn());
const mockEncodeJpeg = vi.hoisted(() => vi.fn());

vi.mock("./raster-image.js", () => ({
  decodeRasterImage: mockDecode,
  resizeRasterImage: mockResize,
  encodeRasterJpeg: mockEncodeJpeg,
}));

describe("prepareCommunityImageUpload", () => {
  beforeEach(() => {
    mockDecode.mockReset();
    mockResize.mockReset();
    mockEncodeJpeg.mockReset();
  });

  it("handles missing decoded dimensions according to the byte-size requirement", async () => {
    mockDecode.mockResolvedValue({
      format: "png",
      image: { width: 0, height: 480, data: new Uint8ClampedArray() },
    });

    await expect(
      prepareCommunityImageUpload(new Uint8Array(1), "image/png"),
    ).resolves.toEqual({});
    await expect(
      prepareCommunityImageUpload(new Uint8Array(256 * 1024 + 1), "image/png"),
    ).rejects.toThrow("required image preview");
  });

  it("rejects when every bounded JPEG candidate remains over the byte cap", async () => {
    const fakeImage = { width: 721, height: 512, data: new Uint8ClampedArray(4) };
    mockDecode.mockResolvedValue({ format: "png", image: fakeImage });
    mockResize.mockResolvedValue(fakeImage);
    mockEncodeJpeg.mockResolvedValue(new Uint8Array(256 * 1024 + 1));

    await expect(
      prepareCommunityImageUpload(new Uint8Array(1), "image/png"),
    ).rejects.toThrow("required image preview");
    expect(mockResize).toHaveBeenCalledTimes(10);
    expect(mockEncodeJpeg).toHaveBeenCalledTimes(70);
  });

  it("fast-paths structurally complete small PNG, GIF, and WebP headers without invoking WASM decodeRasterImage", async () => {
    // Complete PNG: 8-byte signature + 25-byte IHDR chunk + 12-byte IEND chunk
    const validPng = new Uint8Array(45);
    validPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const pngView = new DataView(validPng.buffer);
    pngView.setUint32(8, 13, false);
    validPng.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
    pngView.setUint32(16, 320, false);
    pngView.setUint32(20, 240, false);
    pngView.setUint32(33, 0, false);
    validPng.set([0x49, 0x45, 0x4e, 0x44], 37); // IEND

    await expect(prepareCommunityImageUpload(validPng, "image/png")).resolves.toEqual({
      width: 320,
      height: 240,
    });

    // Complete GIF89a with 0x3b trailer
    const validGif = new Uint8Array(14);
    validGif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
    const gifView = new DataView(validGif.buffer);
    gifView.setUint16(6, 120, true);
    gifView.setUint16(8, 90, true);
    validGif[13] = 0x3b;
    await expect(prepareCommunityImageUpload(validGif, "image/gif")).resolves.toEqual({
      width: 120,
      height: 90,
    });

    // Complete WebP VP8X with matching RIFF length (8 + 22 = 30)
    const validWebp = new Uint8Array(30);
    validWebp.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    const webpView = new DataView(validWebp.buffer);
    webpView.setUint32(4, 22, true);
    validWebp.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 8); // WEBPVP8X
    webpView.setUint32(16, 10, true);
    // width - 1 = 199 (0xc7), height - 1 = 99 (0x63)
    validWebp[24] = 199;
    validWebp[27] = 99;
    await expect(prepareCommunityImageUpload(validWebp, "image/webp")).resolves.toEqual({
      width: 200,
      height: 100,
    });

    expect(mockDecode).not.toHaveBeenCalled();
  });

  it("falls back to decodeRasterImage for truncated header-only PNG, GIF, and WebP files", async () => {
    mockDecode.mockRejectedValue(new Error("corrupt raster"));

    const truncatedPng = new Uint8Array(24);
    truncatedPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const pngView = new DataView(truncatedPng.buffer);
    pngView.setUint32(8, 13, false);
    truncatedPng.set([0x49, 0x48, 0x44, 0x52], 12);
    pngView.setUint32(16, 320, false);
    pngView.setUint32(20, 240, false);

    const truncatedGif = new Uint8Array(14);
    truncatedGif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
    const gifView = new DataView(truncatedGif.buffer);
    gifView.setUint16(6, 120, true);
    gifView.setUint16(8, 90, true);
    // Missing 0x3b trailer

    const truncatedWebp = new Uint8Array(30);
    truncatedWebp.set([0x52, 0x49, 0x46, 0x46], 0);
    const webpView = new DataView(truncatedWebp.buffer);
    webpView.setUint32(4, 512, true); // Declared RIFF payload larger than buffer
    truncatedWebp.set([0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 8);
    webpView.setUint32(16, 10, true);
    truncatedWebp[24] = 199;
    truncatedWebp[27] = 99;

    await expect(prepareCommunityImageUpload(truncatedPng, "image/png")).resolves.toEqual({});
    await expect(prepareCommunityImageUpload(truncatedGif, "image/gif")).resolves.toEqual({});
    await expect(prepareCommunityImageUpload(truncatedWebp, "image/webp")).resolves.toEqual({});
    expect(mockDecode).toHaveBeenCalledTimes(3);
  });

  it("falls back to decodeRasterImage when header dimensions exceed thumbnail edge limit", async () => {
    const bigPng = new Uint8Array(24);
    bigPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const view = new DataView(bigPng.buffer);
    view.setUint32(8, 13, false);
    bigPng.set([0x49, 0x48, 0x44, 0x52], 12);
    view.setUint32(16, 1280, false);
    view.setUint32(20, 720, false);
    const fakeImage = { width: 1280, height: 720, data: new Uint8ClampedArray(4) };
    mockDecode.mockResolvedValue({ format: "png", image: fakeImage });
    mockResize.mockResolvedValue({ width: 720, height: 405, data: new Uint8ClampedArray(4) });
    mockEncodeJpeg.mockResolvedValue(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));

    const res = await prepareCommunityImageUpload(bigPng, "image/png");
    expect(mockDecode).toHaveBeenCalledTimes(1);
    expect(res.width).toBe(1280);
    expect(res.height).toBe(720);
    expect(res.thumbnail).toBeInstanceOf(Uint8Array);
  });
});
