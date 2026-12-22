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

  it("fast-paths valid small PNG dimensions from header without invoking WASM decodeRasterImage", async () => {
    const smallPng = new Uint8Array(24);
    smallPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const view = new DataView(smallPng.buffer);
    view.setUint32(8, 13, false);
    smallPng.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
    view.setUint32(16, 320, false);
    view.setUint32(20, 240, false);

    await expect(prepareCommunityImageUpload(smallPng, "image/png")).resolves.toEqual({
      width: 320,
      height: 240,
    });
    expect(mockDecode).not.toHaveBeenCalled();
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
