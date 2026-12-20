import { describe, expect, it } from "vitest";
import {
  BUILTIN_MEMES,
  builtinMemeLegacyR2Key,
  builtinMemeR2Key,
  findBuiltinMemeByHash,
  findBuiltinMemeByR2Key,
  findBuiltinMemeBySlug,
  isBuiltinMemeUrl,
  isProtectedBuiltinMemeR2Key,
  resolveAttachmentMediaUrls,
  sniffMemeThumbnailImage,
  sniffStickerImage,
} from "./meme";

function makePng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return bytes;
}

function makeGif(width: number, height: number, version: "87a" | "89a" = "89a"): Uint8Array {
  const header = `GIF${version}`;
  const bytes = new Uint8Array(14);
  for (let i = 0; i < header.length; i += 1) bytes[i] = header.charCodeAt(i);
  bytes[6] = width & 0xff;
  bytes[7] = (width >>> 8) & 0xff;
  bytes[8] = height & 0xff;
  bytes[9] = (height >>> 8) & 0xff;
  return bytes;
}

function makeWebpVp8x(width: number, height: number, animated: boolean): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes[4] = 22;
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  bytes[16] = 10; // chunk size
  bytes[20] = animated ? 0x02 : 0x10; // animation vs alpha flag
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >>> 8) & 0xff;
  bytes[26] = (w >>> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >>> 8) & 0xff;
  bytes[29] = (h >>> 16) & 0xff;
  return bytes;
}

function makeWebpVp8(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x20], 12); // "VP8 "
  bytes.set([0x9d, 0x01, 0x2a], 23);
  bytes[26] = width & 0xff;
  bytes[27] = (width >>> 8) & 0x3f;
  bytes[28] = height & 0xff;
  bytes[29] = (height >>> 8) & 0x3f;
  return bytes;
}

function makeWebpVp8l(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(25);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x4c], 12); // "VP8L"
  bytes[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  bytes[21] = bits & 0xff;
  bytes[22] = (bits >>> 8) & 0xff;
  bytes[23] = (bits >>> 16) & 0xff;
  bytes[24] = (bits >>> 24) & 0xff;
  return bytes;
}

function makeJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >>> 8) & 0xff, height & 0xff,
    (width >>> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x00,
    0xff, 0xd9,
  ]);
}

describe("meme image sniffing", () => {
  it("sniffs animated and static WebP, GIF87a/89a, PNG, and JPEG with accurate dimensions", () => {
    expect(sniffStickerImage(makeWebpVp8x(320, 240, true))).toEqual({
      contentType: "image/webp",
      width: 320,
      height: 240,
      animated: true,
    });
    expect(sniffStickerImage(makeWebpVp8x(128, 128, false))).toEqual({
      contentType: "image/webp",
      width: 128,
      height: 128,
      animated: false,
    });
    expect(sniffStickerImage(makeWebpVp8(200, 150))).toEqual({
      contentType: "image/webp",
      width: 200,
      height: 150,
      animated: false,
    });
    expect(sniffStickerImage(makeWebpVp8l(96, 64))).toEqual({
      contentType: "image/webp",
      width: 96,
      height: 64,
      animated: false,
    });
    expect(sniffStickerImage(makeGif(160, 120, "89a"))).toEqual({
      contentType: "image/gif",
      width: 160,
      height: 120,
      animated: true,
    });
    expect(sniffStickerImage(makeGif(80, 80, "87a"))).toEqual({
      contentType: "image/gif",
      width: 80,
      height: 80,
      animated: true,
    });
    expect(sniffStickerImage(makePng(256, 192))).toEqual({
      contentType: "image/png",
      width: 256,
      height: 192,
      animated: false,
    });
    expect(sniffStickerImage(makeJpeg(140, 100))).toEqual({
      contentType: "image/jpeg",
      width: 140,
      height: 100,
      animated: false,
    });
  });

  it("rejects non-image payloads, SVG/HTML, corrupt IHDR/VP8X headers, and >8192px dimensions", () => {
    const enc = new TextEncoder();
    expect(sniffStickerImage(new Uint8Array(0))).toBeNull();
    expect(sniffStickerImage(enc.encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffStickerImage(enc.encode("<!doctype html><script>alert(1)</script>"))).toBeNull();
    expect(sniffStickerImage(makePng(0, 100))).toBeNull();
    expect(sniffStickerImage(makeGif(0, 10))).toBeNull();
    expect(sniffStickerImage(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBeNull();

    // PNG IHDR length must be strictly 13
    const badIhdr = makePng(64, 64);
    badIhdr[11] = 14;
    expect(sniffStickerImage(badIhdr)).toBeNull();

    // WebP VP8X chunk size must be strictly 10
    const badVp8x = makeWebpVp8x(64, 64, true);
    badVp8x[16] = 12;
    expect(sniffStickerImage(badVp8x)).toBeNull();

    // Max dimension cap (<= 8192 px)
    expect(sniffStickerImage(makePng(8192, 8192))).toEqual({
      contentType: "image/png",
      width: 8192,
      height: 8192,
      animated: false,
    });
    expect(sniffStickerImage(makePng(8193, 64))).toBeNull();
    expect(sniffStickerImage(makeGif(8193, 64))).toBeNull();
    expect(sniffStickerImage(makeWebpVp8x(8193, 64, true))).toBeNull();
    expect(sniffStickerImage(makeJpeg(8193, 64))).toBeNull();
  });

  it("accepts only static jpeg/png/webp thumbnails and rejects gif or animated webp thumbnails", () => {
    expect(sniffMemeThumbnailImage(makeJpeg(120, 90))?.contentType).toBe("image/jpeg");
    expect(sniffMemeThumbnailImage(makePng(120, 90))?.contentType).toBe("image/png");
    expect(sniffMemeThumbnailImage(makeWebpVp8x(120, 90, false))?.contentType).toBe("image/webp");
    expect(sniffMemeThumbnailImage(makeWebpVp8x(120, 90, true))).toBeNull();
    expect(sniffMemeThumbnailImage(makeGif(120, 90))).toBeNull();
  });

  it("identifies built-in memes by slug, webp + legacy gif sha256 hashes, protected builtin-memes/ and content-addressed r2Keys, and versioned/legacy URLs", () => {
    for (const builtin of BUILTIN_MEMES) {
      const r2Key = builtinMemeR2Key(builtin.slug);
      const legacyKey = builtinMemeLegacyR2Key(builtin.slug);
      expect(r2Key).toBe(`builtin-memes/${builtin.slug}.webp`);
      expect(legacyKey).toBe(`builtin-memes/${builtin.slug}.gif`);
      expect(builtin.contentType).toBe("image/webp");
      expect(builtin.url).toBe(`/api/community/memes/builtin/${builtin.slug}?v=2`);
      expect(isProtectedBuiltinMemeR2Key(r2Key)).toBe(true);
      expect(isProtectedBuiltinMemeR2Key(legacyKey)).toBe(true);
      expect(findBuiltinMemeBySlug(builtin.slug)?.slug).toBe(builtin.slug);
      expect(findBuiltinMemeByHash(builtin.sourceHash)?.slug).toBe(builtin.slug);
      expect(findBuiltinMemeByHash(builtin.sourceHash.toUpperCase())?.slug).toBe(builtin.slug);
      expect(findBuiltinMemeByHash(builtin.legacySourceHash)?.slug).toBe(builtin.slug);
      expect(findBuiltinMemeByHash(builtin.legacySourceHash.toUpperCase())?.slug).toBe(builtin.slug);
      expect(findBuiltinMemeByR2Key(r2Key)?.slug).toBe(builtin.slug);
      expect(findBuiltinMemeByR2Key(legacyKey)?.slug).toBe(builtin.slug);
      expect(findBuiltinMemeByR2Key(`attachments/sha256/${builtin.sourceHash}`)?.slug).toBe(builtin.slug);
      expect(findBuiltinMemeByR2Key(`attachments/sha256/${builtin.legacySourceHash}`)?.slug).toBe(builtin.slug);
      for (const candidateKey of [r2Key, legacyKey]) {
        expect(resolveAttachmentMediaUrls(
          { id: "att_1", targetId: "ch_1", r2Key: candidateKey, displayMode: "sticker" },
          (t, id) => `/api/community/channels/${t}/attachments/${id}`,
          (t, id) => `/api/community/channels/${t}/attachments/${id}/thumbnail`,
        )).toEqual({ url: builtin.url, thumbnailUrl: null, isSticker: true });
      }
      expect(isBuiltinMemeUrl(builtin.url)).toBe(true);
      expect(isBuiltinMemeUrl(`/api/community/memes/builtin/${builtin.slug}`)).toBe(true);
      expect(isBuiltinMemeUrl(`https://alook.ai${builtin.url}`)).toBe(true);
    }
    expect(isProtectedBuiltinMemeR2Key("attachments/sha256/abc")).toBe(false);
    expect(isProtectedBuiltinMemeR2Key(null)).toBe(false);
    expect(findBuiltinMemeBySlug("unknown-slug")).toBeNull();
    expect(findBuiltinMemeByHash("0".repeat(64))).toBeNull();
    expect(findBuiltinMemeByHash(null)).toBeNull();
    expect(findBuiltinMemeByR2Key("attachments/sha256/not-a-hash")).toBeNull();
    expect(findBuiltinMemeByR2Key("builtin-memes/unknown.gif")).toBeNull();
    expect(findBuiltinMemeByR2Key("builtin-memes/unknown.webp")).toBeNull();
    expect(isBuiltinMemeUrl("/api/community/channels/memes/attachments/att_1")).toBe(false);
    expect(isBuiltinMemeUrl("https://cdn.alook.test/alook-cooking.gif")).toBe(false);
    expect(isBuiltinMemeUrl(undefined)).toBe(false);
  });
});
