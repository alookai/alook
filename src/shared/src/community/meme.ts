import { z } from "zod";
import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  MAX_ATTACHMENT_THUMBNAIL_EDGE_PX,
  MAX_MEME_TAG_LENGTH,
} from "../constants/community";

export type AttachmentDisplayMode = typeof ATTACHMENT_DISPLAY_MODE_STICKER;

export const AttachmentDisplayModeSchema = z.literal(ATTACHMENT_DISPLAY_MODE_STICKER);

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

export const CommunityMemeResourceSchema = z.object({
  id: z.string().min(1),
  attachmentId: z.string().min(1),
  tag: z.string(),
  contentType: z.string(),
  size: z.number().int().nonnegative(),
  width: z.number().int().nonnegative().nullable(),
  height: z.number().int().nonnegative().nullable(),
  url: z.string().min(1),
  thumbnailUrl: z.string().nullable(),
  displayMode: AttachmentDisplayModeSchema,
  sourceHash: z.string().min(1),
  lastUsedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
});

export type CommunityMemeResource = z.infer<typeof CommunityMemeResourceSchema>;

export const CommunityMemesListResponseSchema = z.object({
  memes: z.array(CommunityMemeResourceSchema),
});
export type CommunityMemesListResponse = z.infer<typeof CommunityMemesListResponseSchema>;

export const CommunityMemeCreateResponseSchema = z.object({
  meme: CommunityMemeResourceSchema,
  deduped: z.boolean(),
});
export type CommunityMemeCreateResponse = z.infer<typeof CommunityMemeCreateResponseSchema>;

export const CommunityMemePatchResponseSchema = z.object({
  meme: CommunityMemeResourceSchema,
});
export type CommunityMemePatchResponse = z.infer<typeof CommunityMemePatchResponseSchema>;

export const CommunityMemeDeleteResponseSchema = z.object({
  deleted: z.literal(true),
  id: z.string().min(1),
});
export type CommunityMemeDeleteResponse = z.infer<typeof CommunityMemeDeleteResponseSchema>;

export const CollectMemeBodySchema = z.strictObject({
  sourceAttachmentId: z.string().trim().min(1).max(128),
  tag: z.string().optional(),
});

export const PatchMemeBodySchema = z.strictObject({
  tag: z.string(),
});

export function normalizeMemeTag(
  raw: string | undefined,
): { ok: true; tag: string } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, tag: "" };
  const tag = raw.trim();
  if (tag.length > MAX_MEME_TAG_LENGTH) {
    return { ok: false, error: `tag must be ≤ ${MAX_MEME_TAG_LENGTH} characters` };
  }
  return { ok: true, tag };
}

const MAX_STICKER_IMAGE_DIMENSION_PX = 8192;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

const u16BE = (b: Uint8Array, o: number) => (b[o]! << 8) | b[o + 1]!;
const u16LE = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32BE = (b: Uint8Array, o: number) =>
  ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const u32LE = (b: Uint8Array, o: number) =>
  (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;

function hasAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function validStickerDimensions(width: number, height: number): boolean {
  return (
    width > 0
    && height > 0
    && width <= MAX_STICKER_IMAGE_DIMENSION_PX
    && height <= MAX_STICKER_IMAGE_DIMENSION_PX
  );
}

export function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  let dimensions: { width: number; height: number } | null = null;
  let frameComponentIds: Set<number> | null = null;
  let sawScan = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0x00 || marker === 0xd8) return null;
    if (marker === 0xd9) return sawScan && dimensions && offset === bytes.length ? dimensions : null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || offset + 1 >= bytes.length) return null;

    const length = u16BE(bytes, offset);
    if (length < 2 || offset + length > bytes.length) return null;

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (dimensions || length < 11) return null;
      const height = u16BE(bytes, offset + 3);
      const width = u16BE(bytes, offset + 5);
      const count = bytes[offset + 7]!;
      if (width === 0 || height === 0 || count === 0 || count > 4 || length !== 8 + 3 * count) {
        return null;
      }
      frameComponentIds = new Set<number>();
      for (let i = 0; i < count; i++) {
        const id = bytes[offset + 8 + i * 3]!;
        const sampling = bytes[offset + 9 + i * 3]!;
        if (frameComponentIds.has(id) || sampling === 0) return null;
        frameComponentIds.add(id);
      }
      dimensions = { width, height };
    }

    if (marker === 0xda) {
      if (!dimensions || !frameComponentIds || length < 8) return null;
      const scanCount = bytes[offset + 2]!;
      if (scanCount === 0 || scanCount > frameComponentIds.size || length !== 6 + 2 * scanCount) {
        return null;
      }
      const scanIds = new Set<number>();
      for (let i = 0; i < scanCount; i++) {
        const id = bytes[offset + 3 + i * 2]!;
        if (!frameComponentIds.has(id) || scanIds.has(id)) return null;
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
        const scanMarker = bytes[offset];
        if (scanMarker === undefined) return null;
        if (scanMarker === 0x00) {
          sawEntropy = true;
          offset++;
          continue;
        }
        if (scanMarker >= 0xd0 && scanMarker <= 0xd7) {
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

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (
    bytes.length < 24
    || !PNG_SIGNATURE.every((byte, idx) => bytes[idx] === byte)
    || !hasAscii(bytes, 12, "IHDR")
    || u32BE(bytes, 8) !== 13
  ) {
    return null;
  }
  const width = u32BE(bytes, 16);
  const height = u32BE(bytes, 20);
  return validStickerDimensions(width, height) ? { width, height } : null;
}

function parseGifDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 10 || (!hasAscii(bytes, 0, "GIF87a") && !hasAscii(bytes, 0, "GIF89a"))) {
    return null;
  }
  const width = u16LE(bytes, 6);
  const height = u16LE(bytes, 8);
  return validStickerDimensions(width, height) ? { width, height } : null;
}

function parseWebpHeader(
  bytes: Uint8Array,
): { width: number; height: number; animated: boolean } | null {
  if (bytes.length < 16 || !hasAscii(bytes, 0, "RIFF") || !hasAscii(bytes, 8, "WEBP")) return null;

  if (hasAscii(bytes, 12, "VP8X")) {
    if (bytes.length < 30 || u32LE(bytes, 16) !== 10) return null;
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return validStickerDimensions(width, height)
      ? { width, height, animated: (bytes[20]! & 0x02) !== 0 }
      : null;
  }

  if (hasAscii(bytes, 12, "VP8 ")) {
    if (bytes.length < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return null;
    }
    const width = u16LE(bytes, 26) & 0x3fff;
    const height = u16LE(bytes, 28) & 0x3fff;
    return validStickerDimensions(width, height) ? { width, height, animated: false } : null;
  }

  if (hasAscii(bytes, 12, "VP8L")) {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const bits = u32LE(bytes, 21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return validStickerDimensions(width, height) ? { width, height, animated: false } : null;
  }

  return null;
}

export function sniffStickerImage(bytes: Uint8Array): SniffedMemeImage | null {
  if (bytes.byteLength === 0) return null;
  const webp = parseWebpHeader(bytes);
  if (webp) return { contentType: "image/webp", ...webp };
  const gif = parseGifDimensions(bytes);
  if (gif) return { contentType: "image/gif", ...gif, animated: true };
  const png = parsePngDimensions(bytes);
  if (png) return { contentType: "image/png", ...png, animated: false };
  const jpeg = parseJpegDimensions(bytes);
  if (jpeg && validStickerDimensions(jpeg.width, jpeg.height)) {
    return { contentType: "image/jpeg", ...jpeg, animated: false };
  }
  return null;
}

export function sniffMemeThumbnailImage(bytes: Uint8Array): SniffedMemeThumbnail | null {
  const sniffed = sniffStickerImage(bytes);
  if (!sniffed || sniffed.contentType === "image/gif" || sniffed.animated) return null;
  return { contentType: sniffed.contentType, width: sniffed.width, height: sniffed.height };
}

export function validateMemeThumbnailBytes(
  bytes: Uint8Array,
): { ok: true; contentType: MemeThumbnailMimeType } | { ok: false; error: string } {
  const sniffed = sniffMemeThumbnailImage(bytes);
  if (!sniffed) return { ok: false, error: "invalid thumbnail (allowed static jpeg, png, or webp)" };
  if (Math.max(sniffed.width, sniffed.height) > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX) {
    return { ok: false, error: "thumbnail dimensions too large" };
  }
  return { ok: true, contentType: sniffed.contentType };
}
