import {
  ALLOWED_MEME_MIME_TYPES,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_MEME_SIZE_BYTES,
} from "@alook/shared"

const ALLOWED_MIMES = new Set<string>(ALLOWED_MEME_MIME_TYPES)
const MEME_MAX_DIMENSION = 512

export type PreparedMemeUpload = { file: File; thumbnailBlob?: Blob; width: number; height: number; isAnimated: boolean }

export function fitMemeDimensions(width: number, height: number, maxEdge = MEME_MAX_DIMENSION) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { width: maxEdge, height: maxEdge }
  const scale = Math.min(1, maxEdge / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

export function isAnimatedWebpBytes(bytes: Uint8Array): boolean {
  const tag = (o: number) => String.fromCharCode(...bytes.subarray(o, o + 4))
  return bytes.length >= 30 && tag(0) === "RIFF" && tag(8) === "WEBP" && tag(12) === "VP8X" && (bytes[20]! & 0x02) !== 0
}

async function renderCanvasBlob(source: CanvasImageSource, width: number, height: number, type: "image/webp" | "image/png", quality: number): Promise<Blob | null> {
  const canvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(width, height)
    : typeof document !== "undefined" ? Object.assign(document.createElement("canvas"), { width, height }) : null
  const ctx = canvas?.getContext("2d")
  if (!canvas || !ctx) return null
  ctx.clearRect(0, 0, width, height)
  ctx.drawImage(source, 0, 0, width, height)
  const blob = "convertToBlob" in canvas
    ? await canvas.convertToBlob({ type, quality }).catch(() => null)
    : await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality))
  return blob?.type === type ? blob : null
}

export async function prepareMemeUpload(file: File): Promise<PreparedMemeUpload> {
  const mime = file.type.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (!ALLOWED_MIMES.has(mime)) throw new Error("Choose a PNG, JPEG, WebP, or GIF image.")

  const isAnimated = mime === "image/gif"
    || (mime === "image/webp" && isAnimatedWebpBytes(new Uint8Array(await file.slice(0, 30).arrayBuffer())))
  if (isAnimated && file.size > MAX_MEME_SIZE_BYTES) throw new Error("Animated stickers must be 2 MB or smaller.")

  const bitmap = await createImageBitmap(file)
  try {
    const target = fitMemeDimensions(bitmap.width, bitmap.height)
    if (isAnimated) {
      const thumb = (await renderCanvasBlob(bitmap, target.width, target.height, "image/webp", 0.82))
        ?? (await renderCanvasBlob(bitmap, target.width, target.height, "image/png", 1))
      return {
        file, width: bitmap.width, height: bitmap.height, isAnimated: true,
        thumbnailBlob: thumb && thumb.size <= MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES ? thumb : undefined,
      }
    }
    const needsResize = bitmap.width > MEME_MAX_DIMENSION || bitmap.height > MEME_MAX_DIMENSION
    const webp = await renderCanvasBlob(bitmap, target.width, target.height, "image/webp", 0.82)
    const encoded = webp && (needsResize || webp.size < file.size)
      ? webp
      : needsResize ? await renderCanvasBlob(bitmap, target.width, target.height, "image/png", 1) : null
    if (encoded) {
      if (encoded.size > MAX_MEME_SIZE_BYTES) throw new Error("Sticker is still over 2 MB after compression.")
      const dot = file.name.lastIndexOf(".")
      const name = `${dot > 0 ? file.name.slice(0, dot) : file.name || "sticker"}.${encoded.type === "image/png" ? "png" : "webp"}`
      return { file: new File([encoded], name, { type: encoded.type, lastModified: file.lastModified }), ...target, isAnimated: false }
    }
    if (file.size > MAX_MEME_SIZE_BYTES) throw new Error("Stickers must be 2 MB or smaller.")
    return { file, width: bitmap.width, height: bitmap.height, isAnimated: false }
  } finally {
    bitmap.close()
  }
}
