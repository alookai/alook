import { z } from "zod";
import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  COMMUNITY_MEME_ATTACHMENT_TARGET_ID,
  MAX_ATTACHMENT_THUMBNAIL_EDGE_PX,
} from "../constants/community";

export type AttachmentDisplayMode = typeof ATTACHMENT_DISPLAY_MODE_STICKER;
export type MemeImageMimeType = "image/webp" | "image/gif" | "image/png" | "image/jpeg";
export type MemeThumbnailMimeType = "image/jpeg" | "image/png" | "image/webp";

export interface SniffedMemeImage {
  contentType: MemeImageMimeType;
  width: number;
  height: number;
  animated: boolean;
}

export interface SniffedMemeThumbnail {
  contentType: MemeThumbnailMimeType;
  width: number;
  height: number;
}

export interface CommunityMemeResource {
  id: string;
  attachmentId: string;
  contentType: string;
  size: number;
  width: number | null;
  height: number | null;
  url: string;
  thumbnailUrl: string | null;
  displayMode: AttachmentDisplayMode;
  sourceHash: string;
  lastUsedAt: number | null;
  createdAt: number;
}

export type CommunityMemesListResponse = { memes: CommunityMemeResource[] };
export type CommunityMemeCreateResponse =
  | { meme: CommunityMemeResource; deduped: boolean; builtin?: false }
  | { meme: null; deduped: true; builtin: true; builtinSlug: BuiltinMemeSlug };
export type CommunityMemeDeleteResponse = { deleted: true; id: string };

export const BUILTIN_MEMES = [
  {
    slug: "alook-cooking", label: "Cooking", width: 320, height: 320, contentType: "image/webp",
    url: "/api/community/memes/builtin/alook-cooking?v=2",
    sourceHash: "9d26de8ebd8326495032f82350f9882dd66b134d3e271e2b0a35fb4bc90cfd6c",
    legacySourceHash: "029828496789eac0822b158df351a12dfcc9c45126a71c3f8df6ef884c8029b8",
  },
  {
    slug: "alook-lgtm", label: "LGTM", width: 320, height: 320, contentType: "image/webp",
    url: "/api/community/memes/builtin/alook-lgtm?v=2",
    sourceHash: "3497301e409f19a94d42b036a8fa1d9e53c432db0f593006b67d336097250604",
    legacySourceHash: "6d37532ff72d8408a84034f65d6bfae4ce7df8ebdb21b259b5d6149806f9fbb2",
  },
  {
    slug: "alook-sip-tea", label: "Sip Tea", width: 320, height: 320, contentType: "image/webp",
    url: "/api/community/memes/builtin/alook-sip-tea?v=2",
    sourceHash: "c53df300d3e8657840f6c080e52e6496a9ee8286bdb56782d4dae412e0b75014",
    legacySourceHash: "cb058e8fcf509ee26924ed0ce2ceeea9770e2c253bba59b8a74daaa00dc9b15a",
  },
  {
    slug: "alook-thinking", label: "Thinking", width: 320, height: 320, contentType: "image/webp",
    url: "/api/community/memes/builtin/alook-thinking?v=2",
    sourceHash: "924ad6e130dce8e2824b095e382f2c2561a9082b3cc111016343bee9810c6799",
    legacySourceHash: "c5259baa42ff38bd65628370b46e1486512683a3df62c31a1cef0915ab7bcf8e",
  },
  {
    slug: "alook-ship-it", label: "Ship It", width: 320, height: 320, contentType: "image/webp",
    url: "/api/community/memes/builtin/alook-ship-it?v=2",
    sourceHash: "f8815e4d9526e1ddcdab3fa5f52a6750b7e12120c5266b64b06f4c04cbdd0aa6",
    legacySourceHash: "04ebb66122ada0c9b79b327ce9644abfcad861e50e99ff995c29dae3f559567d",
  },
  {
    slug: "alook-party", label: "Party", width: 320, height: 320, contentType: "image/webp",
    url: "/api/community/memes/builtin/alook-party?v=2",
    sourceHash: "58bfe83bbd6e80f31bb088d95b2349d780b02e24e295a6d44d65f5e1c1006237",
    legacySourceHash: "81f8e53de701e7d5c125c9f5b76f643df7b994b98af8e10672be4d07548465d2",
  },
] as const;

export type BuiltinMemeResource = (typeof BUILTIN_MEMES)[number];
export type BuiltinMemeSlug = BuiltinMemeResource["slug"];
export const BUILTIN_MEME_R2_KEY_PREFIX = "builtin-memes/";

const BUILTIN_MEME_BY_SLUG: ReadonlyMap<string, BuiltinMemeResource> = new Map(
  BUILTIN_MEMES.map((m) => [m.slug, m]),
);
const BUILTIN_MEME_BY_HASH: ReadonlyMap<string, BuiltinMemeResource> = new Map(
  BUILTIN_MEMES.flatMap((m) => [
    [m.sourceHash, m] as const,
    [m.legacySourceHash, m] as const,
  ]),
);
const BUILTIN_MEME_PATHS: ReadonlySet<string> = new Set(
  BUILTIN_MEMES.map((m) => `/api/community/memes/builtin/${m.slug}`),
);
const BUILTIN_MEME_R2_KEY_RE = /^builtin-memes\/([a-z0-9-]+)\.(?:webp|gif)$/;
const CONTENT_ADDRESSED_ATTACHMENT_SHA256_RE = /^attachments\/sha256\/([a-f0-9]{64})$/;

export function builtinMemeR2Key(slug: BuiltinMemeSlug): string {
  return `${BUILTIN_MEME_R2_KEY_PREFIX}${slug}.webp`;
}

export function builtinMemeLegacyR2Key(slug: BuiltinMemeSlug): string {
  return `${BUILTIN_MEME_R2_KEY_PREFIX}${slug}.gif`;
}

export function isProtectedBuiltinMemeR2Key(r2Key: string | null | undefined): boolean {
  return typeof r2Key === "string" && r2Key.startsWith(BUILTIN_MEME_R2_KEY_PREFIX);
}

export function findBuiltinMemeBySlug(slug: string | null | undefined): BuiltinMemeResource | null {
  if (!slug) return null;
  return BUILTIN_MEME_BY_SLUG.get(slug) ?? null;
}

export function findBuiltinMemeByHash(sourceHash: string | null | undefined): BuiltinMemeResource | null {
  if (!sourceHash) return null;
  return BUILTIN_MEME_BY_HASH.get(sourceHash.toLowerCase()) ?? null;
}

export function findBuiltinMemeByR2Key(r2Key: string | null | undefined): BuiltinMemeResource | null {
  if (!r2Key) return null;
  const builtinMatch = BUILTIN_MEME_R2_KEY_RE.exec(r2Key);
  if (builtinMatch) return BUILTIN_MEME_BY_SLUG.get(builtinMatch[1]!) ?? null;
  const match = CONTENT_ADDRESSED_ATTACHMENT_SHA256_RE.exec(r2Key);
  return match ? (BUILTIN_MEME_BY_HASH.get(match[1]!) ?? null) : null;
}

export function isBuiltinMemeUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const path = url.split("?", 1)[0]!;
  if (BUILTIN_MEME_PATHS.has(path)) return true;
  try {
    return BUILTIN_MEME_PATHS.has(new URL(url, "https://alook.local").pathname);
  } catch {
    return false;
  }
}

export function resolveAttachmentMediaUrls(
  attachment: {
    id: string;
    targetId: string;
    r2Key?: string | null;
    thumbnailR2Key?: string | null;
    displayMode?: string | null;
  },
  buildUrl: (targetId: string, attachmentId: string) => string,
  buildThumbnailUrl: (targetId: string, attachmentId: string) => string,
): { url: string; thumbnailUrl: string | null; isSticker: boolean } {
  const isSticker = attachment.displayMode === ATTACHMENT_DISPLAY_MODE_STICKER;
  const builtin = isSticker ? findBuiltinMemeByR2Key(attachment.r2Key) : null;
  if (builtin) return { url: builtin.url, thumbnailUrl: null, isSticker };
  const urlTarget = isSticker ? COMMUNITY_MEME_ATTACHMENT_TARGET_ID : attachment.targetId;
  return {
    url: buildUrl(urlTarget, attachment.id),
    thumbnailUrl: attachment.thumbnailR2Key ? buildThumbnailUrl(urlTarget, attachment.id) : null,
    isSticker,
  };
}

export const CollectMemeBodySchema = z.strictObject({
  sourceAttachmentId: z.string().trim().min(1).max(128),
});

export const AttachBuiltinMemeBodySchema = z.strictObject({
  builtinMemeSlug: z.string().trim().min(1).max(64),
});

export const MAX_STICKER_IMAGE_DIMENSION_PX = 8192;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

const hasAscii = (b: Uint8Array, offset: number, text: string): boolean => {
  if (b.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) if (b[offset + i] !== text.charCodeAt(i)) return false;
  return true;
};

const validDims = (w: number, h: number): boolean =>
  w > 0 && h > 0 && w <= MAX_STICKER_IMAGE_DIMENSION_PX && h <= MAX_STICKER_IMAGE_DIMENSION_PX;

export function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  let dims: { width: number; height: number } | null = null;
  let frameIds: Set<number> | null = null;
  let sawScan = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0x00 || marker === 0xd8) return null;
    if (marker === 0xd9) return sawScan && dims && offset === bytes.length ? dims : null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || offset + 1 >= bytes.length) return null;

    const length = view.getUint16(offset, false);
    if (length < 2 || offset + length > bytes.length) return null;

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (dims || length < 11) return null;
      const height = view.getUint16(offset + 3, false);
      const width = view.getUint16(offset + 5, false);
      const count = bytes[offset + 7]!;
      if (width === 0 || height === 0 || count === 0 || count > 4 || length !== 8 + 3 * count) return null;
      frameIds = new Set<number>();
      for (let i = 0; i < count; i++) {
        const id = bytes[offset + 8 + i * 3]!;
        if (frameIds.has(id) || bytes[offset + 9 + i * 3] === 0) return null;
        frameIds.add(id);
      }
      dims = { width, height };
    } else if (marker === 0xda) {
      if (!dims || !frameIds || length < 8) return null;
      const scanCount = bytes[offset + 2]!;
      if (scanCount === 0 || scanCount > frameIds.size || length !== 6 + 2 * scanCount) return null;
      const scanIds = new Set<number>();
      for (let i = 0; i < scanCount; i++) {
        const id = bytes[offset + 3 + i * 2]!;
        if (!frameIds.has(id) || scanIds.has(id)) return null;
        scanIds.add(id);
      }
      offset += length;
      let sawEntropy = false;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          sawEntropy = true;
          offset++;
          continue;
        }
        const markerOffset = offset;
        while (bytes[offset] === 0xff) offset++;
        const next = bytes[offset];
        if (next === undefined) return null;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          if (next === 0x00) sawEntropy = true;
          offset++;
          continue;
        }
        if (!sawEntropy) return null;
        sawScan = true;
        offset = markerOffset;
        break;
      }
      if (!sawScan) return null;
      continue;
    }

    offset += length;
  }
  return null;
}

export function sniffStickerImage(bytes: Uint8Array): SniffedMemeImage | null {
  if (bytes.byteLength === 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (bytes.length >= 16 && hasAscii(bytes, 0, "RIFF") && hasAscii(bytes, 8, "WEBP")) {
    let parsed: { width: number; height: number; animated: boolean } | null = null;
    if (hasAscii(bytes, 12, "VP8X") && bytes.length >= 30 && view.getUint32(16, true) === 10) {
      parsed = {
        width: 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)),
        height: 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)),
        animated: (bytes[20]! & 0x02) !== 0,
      };
    } else if (
      hasAscii(bytes, 12, "VP8 ")
      && bytes.length >= 30
      && bytes[23] === 0x9d
      && bytes[24] === 0x01
      && bytes[25] === 0x2a
    ) {
      parsed = {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
        animated: false,
      };
    } else if (hasAscii(bytes, 12, "VP8L") && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      parsed = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, animated: false };
    }
    return parsed && validDims(parsed.width, parsed.height) ? { contentType: "image/webp", ...parsed } : null;
  }

  if (bytes.length >= 10 && (hasAscii(bytes, 0, "GIF87a") || hasAscii(bytes, 0, "GIF89a"))) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    return validDims(width, height) ? { contentType: "image/gif", width, height, animated: true } : null;
  }

  if (
    bytes.length >= 24
    && PNG_SIGNATURE.every((byte, idx) => bytes[idx] === byte)
    && hasAscii(bytes, 12, "IHDR")
    && view.getUint32(8, false) === 13
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return validDims(width, height) ? { contentType: "image/png", width, height, animated: false } : null;
  }

  const jpeg = parseJpegDimensions(bytes);
  return jpeg && validDims(jpeg.width, jpeg.height)
    ? { contentType: "image/jpeg", ...jpeg, animated: false }
    : null;
}

export function sniffMemeThumbnailImage(bytes: Uint8Array): SniffedMemeThumbnail | null {
  const sniffed = sniffStickerImage(bytes);
  if (!sniffed || sniffed.contentType === "image/gif" || sniffed.animated) return null;
  return { contentType: sniffed.contentType, width: sniffed.width, height: sniffed.height };
}

export function validateMemeThumbnailBytes(
  bytes: Uint8Array,
): { ok: true; contentType: MemeThumbnailMimeType; width: number; height: number } | { ok: false; error: string } {
  const sniffed = sniffMemeThumbnailImage(bytes);
  if (!sniffed) return { ok: false, error: "invalid thumbnail (allowed static jpeg, png, or webp)" };
  return Math.max(sniffed.width, sniffed.height) > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX
    ? { ok: false, error: "thumbnail dimensions too large" }
    : { ok: true, contentType: sniffed.contentType, width: sniffed.width, height: sniffed.height };
}
