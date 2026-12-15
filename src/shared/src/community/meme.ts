import { z } from "zod";
import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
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

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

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
    if (marker === 0xd9) {
      return sawScan && dimensions && offset === bytes.length ? dimensions : null;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return null;
    if (offset + 1 >= bytes.length) return null;
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (length < 2 || offset + length > bytes.length) return null;

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (dimensions || length < 11) return null;
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      const componentCount = bytes[offset + 7]!;
      if (
        width === 0
        || height === 0
        || componentCount === 0
        || componentCount > 4
        || length !== 8 + 3 * componentCount
      ) {
        return null;
      }

      frameComponentIds = new Set<number>();
      for (let index = 0; index < componentCount; index++) {
        const componentOffset = offset + 8 + index * 3;
        const id = bytes[componentOffset]!;
        const sampling = bytes[componentOffset + 1]!;
        if (frameComponentIds.has(id) || sampling === 0) return null;
        frameComponentIds.add(id);
      }
      dimensions = { width, height };
    }

    if (marker === 0xda) {
      if (!dimensions || !frameComponentIds || length < 8) return null;
      const scanComponentCount = bytes[offset + 2]!;
      if (
        scanComponentCount === 0
        || scanComponentCount > frameComponentIds.size
        || length !== 6 + 2 * scanComponentCount
      ) {
        return null;
      }

      const scanComponentIds = new Set<number>();
      for (let index = 0; index < scanComponentCount; index++) {
        const id = bytes[offset + 3 + index * 2]!;
        if (!frameComponentIds.has(id) || scanComponentIds.has(id)) return null;
        scanComponentIds.add(id);
      }

      offset += length;
      let sawEntropyData = false;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          sawEntropyData = true;
          offset++;
          continue;
        }

        const markerOffset = offset;
        while (bytes[offset] === 0xff) offset++;
        const scanMarker = bytes[offset];
        if (scanMarker === undefined) return null;
        if (scanMarker === 0x00) {
          sawEntropyData = true;
          offset++;
          continue;
        }
        if (scanMarker >= 0xd0 && scanMarker <= 0xd7) {
          offset++;
          continue;
        }
        if (!sawEntropyData) return null;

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

const MAX_STICKER_IMAGE_DIMENSION_PX = 8192

function validStickerDimensions(width: number, height: number): boolean {
  return (
    width > 0
    && height > 0
    && width <= MAX_STICKER_IMAGE_DIMENSION_PX
    && height <= MAX_STICKER_IMAGE_DIMENSION_PX
  )
}

function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (
    bytes.length < 24
    || bytes[0] !== 0x89
    || bytes[1] !== 0x50
    || bytes[2] !== 0x4e
    || bytes[3] !== 0x47
    || bytes[4] !== 0x0d
    || bytes[5] !== 0x0a
    || bytes[6] !== 0x1a
    || bytes[7] !== 0x0a
    || bytes[12] !== 0x49
    || bytes[13] !== 0x48
    || bytes[14] !== 0x44
    || bytes[15] !== 0x52
  ) {
    return null;
  }
  const ihdrLength =
    ((bytes[8]! << 24) | (bytes[9]! << 16) | (bytes[10]! << 8) | bytes[11]!) >>> 0;
  if (ihdrLength !== 13) return null;
  const width =
    ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0;
  const height =
    ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0;
  if (!validStickerDimensions(width, height)) return null;
  return { width, height };
}

function parseGifDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (
    bytes.length < 10
    || bytes[0] !== 0x47
    || bytes[1] !== 0x49
    || bytes[2] !== 0x46
    || bytes[3] !== 0x38
    || (bytes[4] !== 0x37 && bytes[4] !== 0x39)
    || bytes[5] !== 0x61
  ) {
    return null;
  }
  const width = bytes[6]! | (bytes[7]! << 8);
  const height = bytes[8]! | (bytes[9]! << 8);
  if (!validStickerDimensions(width, height)) return null;
  return { width, height };
}

function parseWebpHeader(
  bytes: Uint8Array,
): { width: number; height: number; animated: boolean } | null {
  if (
    bytes.length < 16
    || bytes[0] !== 0x52
    || bytes[1] !== 0x49
    || bytes[2] !== 0x46
    || bytes[3] !== 0x46
    || bytes[8] !== 0x57
    || bytes[9] !== 0x45
    || bytes[10] !== 0x42
    || bytes[11] !== 0x50
  ) {
    return null;
  }

  const c0 = bytes[12]!;
  const c1 = bytes[13]!;
  const c2 = bytes[14]!;
  const c3 = bytes[15]!;

  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
    if (bytes.length < 30) return null;
    const chunkSize =
      (bytes[16]! | (bytes[17]! << 8) | (bytes[18]! << 16) | (bytes[19]! << 24)) >>> 0;
    if (chunkSize !== 10) return null;
    const flags = bytes[20]!;
    const animated = (flags & 0x02) !== 0;
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    if (!validStickerDimensions(width, height)) return null;
    return { width, height, animated };
  }

  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20) {
    if (bytes.length < 30) return null;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = (bytes[26]! | (bytes[27]! << 8)) & 0x3fff;
    const height = (bytes[28]! | (bytes[29]! << 8)) & 0x3fff;
    if (!validStickerDimensions(width, height)) return null;
    return { width, height, animated: false };
  }

  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c) {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
    const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    if (!validStickerDimensions(width, height)) return null;
    return { width, height, animated: false };
  }

  return null;
}

export function sniffStickerImage(bytes: Uint8Array): SniffedMemeImage | null {
  if (bytes.byteLength === 0) return null;

  const webp = parseWebpHeader(bytes);
  if (webp) {
    return {
      contentType: "image/webp",
      width: webp.width,
      height: webp.height,
      animated: webp.animated,
    };
  }

  const gif = parseGifDimensions(bytes);
  if (gif) {
    return {
      contentType: "image/gif",
      width: gif.width,
      height: gif.height,
      animated: true,
    };
  }

  const png = parsePngDimensions(bytes);
  if (png) {
    return {
      contentType: "image/png",
      width: png.width,
      height: png.height,
      animated: false,
    };
  }

  const jpeg = parseJpegDimensions(bytes);
  if (jpeg && validStickerDimensions(jpeg.width, jpeg.height)) {
    return {
      contentType: "image/jpeg",
      width: jpeg.width,
      height: jpeg.height,
      animated: false,
    };
  }

  return null;
}

export function sniffMemeThumbnailImage(bytes: Uint8Array): SniffedMemeThumbnail | null {
  const sniffed = sniffStickerImage(bytes);
  if (!sniffed) return null;
  if (sniffed.contentType === "image/gif") return null;
  if (sniffed.contentType === "image/webp" && sniffed.animated) return null;
  return {
    contentType: sniffed.contentType,
    width: sniffed.width,
    height: sniffed.height,
  };
}
