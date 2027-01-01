import {
  ALLOWED_MEME_MIME_TYPES,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_MEME_SIZE_BYTES,
  MAX_STICKER_IMAGE_DIMENSION_PX,
} from "@alook/shared"

const ALLOWED_MIMES = new Set<string>(ALLOWED_MEME_MIME_TYPES)
const MEME_MAX_DIMENSION = 512

export type PreparedMemeUpload = { file: File; thumbnailBlob?: Blob; width: number; height: number; isAnimated: boolean }

export class MemePreparationError extends Error {
  readonly domainCode: string

  constructor(domainCode: string, message: string) {
    super(message)
    this.name = "MemePreparationError"
    this.domainCode = domainCode
  }
}

export function fitMemeDimensions(width: number, height: number, maxEdge = MEME_MAX_DIMENSION) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { width: maxEdge, height: maxEdge }
  const scale = Math.min(1, maxEdge / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

export function isAnimatedWebpBytes(bytes: Uint8Array): boolean {
  const tag = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4))
  return bytes.length >= 30 && tag(0) === "RIFF" && tag(8) === "WEBP" && tag(12) === "VP8X" && (bytes[20]! & 0x02) !== 0
}

function hasAlphaChannel(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, w: number, h: number): boolean {
  try {
    if (typeof ctx.getImageData !== "function") return true
    const { data } = ctx.getImageData(0, 0, w, h)
    for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true
    return false
  } catch {
    return true
  }
}

async function encodeCanvas(canvas: OffscreenCanvas | HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  if ("convertToBlob" in canvas) return canvas.convertToBlob({ type, quality }).catch(() => null)
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality))
}

async function renderStaticBlob(source: CanvasImageSource, width: number, height: number): Promise<Blob | null> {
  const canvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(width, height)
    : typeof document !== "undefined" ? Object.assign(document.createElement("canvas"), { width, height }) : null
  const ctx = canvas?.getContext("2d")
  if (!canvas || !ctx) return null
  ctx.clearRect(0, 0, width, height)
  ctx.drawImage(source, 0, 0, width, height)
  const webp = await encodeCanvas(canvas, "image/webp", 0.82)
  if (webp?.type === "image/webp") return webp
  if (!hasAlphaChannel(ctx, width, height)) {
    const jpeg = await encodeCanvas(canvas, "image/jpeg", 0.85)
    if (jpeg?.type === "image/jpeg") return jpeg
  }
  return webp?.type === "image/png" ? webp : await encodeCanvas(canvas, "image/png", 1)
}

export async function prepareMemeUpload(file: File): Promise<PreparedMemeUpload> {
  const mime = file.type.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (!ALLOWED_MIMES.has(mime)) {
    throw new MemePreparationError("meme_invalid_type", "Choose a PNG, JPEG, WebP, or GIF image.")
  }

  const isAnimated = mime === "image/gif"
    || (mime === "image/webp" && isAnimatedWebpBytes(new Uint8Array(await file.slice(0, 30).arrayBuffer())))
  if (isAnimated && file.size > MAX_MEME_SIZE_BYTES) {
    throw new MemePreparationError("meme_animated_too_large", "Animated memes must be 2 MB or smaller.")
  }

  const bitmap = await createImageBitmap(file)
  try {
    const target = fitMemeDimensions(bitmap.width, bitmap.height)
    if (isAnimated) {
      const thumb = await renderStaticBlob(bitmap, target.width, target.height)
      return {
        file, width: bitmap.width, height: bitmap.height, isAnimated: true,
        thumbnailBlob: thumb && thumb.size <= MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES ? thumb : undefined,
      }
    }
    const exceedsMaxDimension =
      bitmap.width > MAX_STICKER_IMAGE_DIMENSION_PX || bitmap.height > MAX_STICKER_IMAGE_DIMENSION_PX
    const encoded = await renderStaticBlob(bitmap, target.width, target.height)
    if (encoded && (encoded.size < file.size || file.size > MAX_MEME_SIZE_BYTES || exceedsMaxDimension)) {
      if (encoded.size > MAX_MEME_SIZE_BYTES) {
        throw new MemePreparationError(
          "meme_still_too_large",
          "This image is still over 2 MB after shrinking. Try a smaller file.",
        )
      }
      const dot = file.name.lastIndexOf(".")
      const ext = encoded.type === "image/jpeg" ? "jpg" : encoded.type === "image/png" ? "png" : "webp"
      const name = `${dot > 0 ? file.name.slice(0, dot) : file.name || "sticker"}.${ext}`
      return { file: new File([encoded], name, { type: encoded.type, lastModified: file.lastModified }), ...target, isAnimated: false }
    }
    if (file.size > MAX_MEME_SIZE_BYTES) {
      throw new MemePreparationError("meme_size_limit", "Memes must be 2 MB or smaller.")
    }
    return { file, width: bitmap.width, height: bitmap.height, isAnimated: false }
  } finally {
    bitmap.close()
  }
}
