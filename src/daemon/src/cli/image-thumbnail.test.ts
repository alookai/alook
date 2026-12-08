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
});
