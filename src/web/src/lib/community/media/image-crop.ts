import { community_messages_media_crop_format_error } from "#paraglide/messages/community_messages_media_crop_format_error"
import { community_messages_media_crop_too_large } from "#paraglide/messages/community_messages_media_crop_too_large"
import {
  MAX_ICON_SOURCE_FILE_SIZE_BYTES,
  ALLOWED_ICON_SOURCE_MIME_TYPES,
} from "@alook/shared"

export type CropPixels = { x: number; y: number; width: number; height: number }

const ALLOWED_ICON_SOURCE_EXTENSIONS = /\.(?:png|jpe?g|webp)$/i

/**
 * Client-side pre-cropper gate — shared by the server-icon, user-avatar, and
 * bot-avatar pickers. The server-side upload handlers re-validate with their
 * own (looser) size/MIME constants; this is just fast UX feedback before the
 * crop dialog even opens.
 */
export function validateIconSourceFile(file: File): { ok: true } | { ok: false; error: string } {
  if (file.size > MAX_ICON_SOURCE_FILE_SIZE_BYTES) {
    return {
      ok: false,
      error: community_messages_media_crop_too_large({
        max: String(Math.floor(MAX_ICON_SOURCE_FILE_SIZE_BYTES / 1024 / 1024)),
      }),
    }
  }
  const mime = file.type.trim().toLowerCase()
  const normalizedMime = mime === "image/jpg" ? "image/jpeg" : mime
  const allowedMime = (ALLOWED_ICON_SOURCE_MIME_TYPES as readonly string[]).includes(normalizedMime)
  const allowedByExtension = normalizedMime === "" && ALLOWED_ICON_SOURCE_EXTENSIONS.test(file.name.trim())
  if (!allowedMime && !allowedByExtension) {
    return { ok: false, error: community_messages_media_crop_format_error() }
  }
  return { ok: true }
}

export function deriveCroppedFileName(originalName: string): string {
  const dot = originalName.lastIndexOf(".")
  const base = dot > 0 ? originalName.slice(0, dot) : originalName
  return `${base}.webp`
}

export async function getCroppedIconBlob(
  imageSrc: string,
  cropPixels: CropPixels,
  outputSize: number,
): Promise<Blob | null> {
  const img = await loadImage(imageSrc)
  const canvas = document.createElement("canvas")
  canvas.width = outputSize
  canvas.height = outputSize
  const ctx = canvas.getContext("2d")
  if (!ctx) return null
  ctx.drawImage(
    img,
    cropPixels.x,
    cropPixels.y,
    cropPixels.width,
    cropPixels.height,
    0,
    0,
    outputSize,
    outputSize,
  )
  return new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.8))
}

export function buildCroppedIconFile(blob: Blob, originalName: string): File {
  return new File([blob], deriveCroppedFileName(originalName), { type: "image/webp" })
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = reject
    img.src = src
  })
}

export type IconCropSource = { src: string; fileName: string; release: () => void }

export function acquireIconCropSource(file: File): { ok: true; source: IconCropSource } | { ok: false; error: string } {
  const validated = validateIconSourceFile(file)
  if (!validated.ok) return validated
  const src = URL.createObjectURL(file)
  let released = false
  return { ok: true, source: { src, fileName: file.name, release: () => {
    if (released) return
    released = true
    URL.revokeObjectURL(src)
  } } }
}
