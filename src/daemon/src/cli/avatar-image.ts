import {
  ALLOWED_ICON_MIME_TYPES,
  ICON_CROP_OUTPUT_SIZE,
  MAX_ICON_SOURCE_FILE_SIZE_BYTES,
  MAX_SERVER_ICON_SIZE_BYTES,
} from "@alook/shared/constants/community";
import { decodeRasterImage, encodeRasterWebp, resizeRasterImage } from "./raster-image.js";

const CLI_AVATAR_WEBP_QUALITY = 80;

export type PreparedCliAvatar = {
  filename: string;
  contentType: string;
  data: Uint8Array;
};

function toWebpFilename(filename: string): string {
  const dot = filename.lastIndexOf(".");
  const base = dot > 0 ? filename.slice(0, dot) : filename;
  return `${base}.webp`;
}

export async function prepareCliAvatarUpload(
  filename: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<PreparedCliAvatar> {
  if (bytes.byteLength === 0) {
    throw new Error("setting profile: avatar file is empty");
  }
  if (!(ALLOWED_ICON_MIME_TYPES as readonly string[]).includes(contentType)) {
    throw new Error("setting profile: avatar must be png / jpeg / webp / gif");
  }

  if (contentType === "image/gif") {
    if (bytes.byteLength > MAX_SERVER_ICON_SIZE_BYTES) {
      throw new Error(
        `setting profile: avatar too large — ${bytes.byteLength} bytes, max ${MAX_SERVER_ICON_SIZE_BYTES}`,
      );
    }
    return { filename, contentType, data: new Uint8Array(bytes) };
  }

  if (bytes.byteLength > MAX_ICON_SOURCE_FILE_SIZE_BYTES) {
    throw new Error(
      `setting profile: avatar too large — ${bytes.byteLength} bytes, max ${MAX_ICON_SOURCE_FILE_SIZE_BYTES}`,
    );
  }

  let encoded: Uint8Array;
  try {
    const { image } = await decodeRasterImage(bytes, { autoRotate: true });
    const resized = await resizeRasterImage(image, {
      width: ICON_CROP_OUTPUT_SIZE,
      height: ICON_CROP_OUTPUT_SIZE,
      fit: "inside",
      withoutEnlargement: true,
    });
    encoded = await encodeRasterWebp(resized, CLI_AVATAR_WEBP_QUALITY);
  } catch (err) {
    throw new Error(`setting profile: invalid avatar image: ${(err as Error).message}`);
  }

  if (encoded.byteLength > MAX_SERVER_ICON_SIZE_BYTES) {
    throw new Error(
      `setting profile: avatar too large — ${encoded.byteLength} bytes, max ${MAX_SERVER_ICON_SIZE_BYTES}`,
    );
  }

  return {
    filename: toWebpFilename(filename),
    contentType: "image/webp",
    data: new Uint8Array(encoded),
  };
}
