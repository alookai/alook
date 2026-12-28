import { sniffStickerImage } from "@alook/shared/community-meme";
import {
  MAX_ATTACHMENT_THUMBNAIL_EDGE_PX,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
} from "@alook/shared/constants/community";
import {
  decodeRasterImage,
  encodeRasterJpeg,
  resizeRasterImage,
  type RasterImage,
} from "./raster-image.js";

const RASTER_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const QUALITIES = [80, 70, 60, 50, 40, 30, 20];
const DIMENSION_ATTEMPTS = 10;
const DIMENSION_SCALE = 0.85;

export type CommunityImageUploadPreparation = {
  thumbnail?: Uint8Array;
  width?: number;
  height?: number;
};

function hasValidRasterContainerStructure(bytes: Uint8Array, contentType: string): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (contentType === "image/png") {
    for (let offset = 8; offset + 12 <= bytes.byteLength; ) {
      const length = view.getUint32(offset, false);
      const next = offset + 12 + length;
      if (next > bytes.byteLength) return false;
      if (view.getUint32(offset + 4, false) === 0x49454e44) return length === 0;
      offset = next;
    }
    return false;
  }
  if (contentType === "image/webp") {
    const riffSize = bytes.byteLength >= 20 ? view.getUint32(4, true) : 0;
    return riffSize >= 12 && bytes.byteLength >= 8 + riffSize;
  }
  if (contentType === "image/gif") return bytes.byteLength >= 14 && bytes[bytes.byteLength - 1] === 0x3b;
  return contentType === "image/jpeg";
}

async function encodeBoundedJpegFromImage(image: RasterImage): Promise<Uint8Array> {
  const { width, height } = image;
  const fittedScale = Math.min(1, MAX_ATTACHMENT_THUMBNAIL_EDGE_PX / Math.max(width, height));
  const fittedWidth = Math.max(1, Math.round(width * fittedScale));
  const fittedHeight = Math.max(1, Math.round(height * fittedScale));

  for (let attempt = 0; attempt < DIMENSION_ATTEMPTS; attempt++) {
    const scale = DIMENSION_SCALE ** attempt;
    const targetWidth = Math.max(1, Math.round(fittedWidth * scale));
    const targetHeight = Math.max(1, Math.round(fittedHeight * scale));
    const resized = await resizeRasterImage(image, {
      width: targetWidth,
      height: targetHeight,
      fit: "inside",
      withoutEnlargement: true,
    });
    for (const quality of QUALITIES) {
      const jpeg = await encodeRasterJpeg(resized, quality);
      if (jpeg.byteLength <= MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES) {
        return new Uint8Array(jpeg);
      }
    }
  }
  throw new Error("no policy-compliant JPEG candidate");
}

export async function encodeBoundedJpegThumbnail(
  bytes: Uint8Array,
): Promise<{ thumbnail: Uint8Array; width: number; height: number } | null> {
  try {
    const { image } = await decodeRasterImage(bytes);
    const thumbnail = await encodeBoundedJpegFromImage(image);
    return { thumbnail, width: image.width, height: image.height };
  } catch {
    return null;
  }
}

export async function prepareCommunityImageUpload(
  bytes: Uint8Array,
  contentType: string,
): Promise<CommunityImageUploadPreparation> {
  if (!RASTER_CONTENT_TYPES.has(contentType)) return {};

  let required = bytes.byteLength > MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES;
  if (!required) {
    const sniffed = sniffStickerImage(bytes);
    if (
      sniffed
      && sniffed.contentType === contentType
      && Math.max(sniffed.width, sniffed.height) <= MAX_ATTACHMENT_THUMBNAIL_EDGE_PX
      && hasValidRasterContainerStructure(bytes, contentType)
    ) {
      return { width: sniffed.width, height: sniffed.height };
    }
  }
  try {
    const { image } = await decodeRasterImage(bytes);
    const { width, height } = image;
    if (!width || !height) {
      if (required) throw new Error("missing image dimensions");
      return {};
    }

    required = required || Math.max(width, height) > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX;
    if (!required) return { width, height };

    const thumbnail = await encodeBoundedJpegFromImage(image);
    return { thumbnail, width, height };
  } catch {
    if (required) {
      throw new Error("could not generate a required image preview");
    }
    return {};
  }
}
