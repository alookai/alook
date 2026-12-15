import {
  MAX_MEME_SIZE_BYTES,
  MAX_MEME_THUMBNAIL_BYTES,
  MEME_ALLOWED_MIME_TYPES,
  MEME_MAX_DIMENSION,
} from "./types"

const WEBP_QUALITY = 0.82

export type PreparedMemeUpload = {
  file: File
  thumbnailBlob?: Blob
  width: number
  height: number
  isAnimated: boolean
}

export function fitMemeDimensions(
  width: number,
  height: number,
  maxEdge = MEME_MAX_DIMENSION,
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: maxEdge, height: maxEdge }
  }
  const longest = Math.max(width, height)
  if (longest <= maxEdge) {
    return { width: Math.round(width), height: Math.round(height) }
  }
  const scale = maxEdge / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.length) return false
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false
  }
  return true
}

function skipGifSubBlocks(bytes: Uint8Array, start: number): number {
  let offset = start
  while (offset < bytes.length) {
    const subLen = bytes[offset]!
    offset += 1
    if (subLen === 0) break
    offset += subLen
  }
  return offset
}

export function isAnimatedWebpBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 30 || !matchesAscii(bytes, 0, "RIFF") || !matchesAscii(bytes, 8, "WEBP")) {
    return false
  }
  let offset = 12
  while (offset + 8 <= bytes.length) {
    if (matchesAscii(bytes, offset, "ANIM")) return true
    if (matchesAscii(bytes, offset, "VP8X") && offset + 9 <= bytes.length && (bytes[offset + 8]! & 0x02) !== 0) {
      return true
    }
    const chunkSize =
      (bytes[offset + 4]! | (bytes[offset + 5]! << 8) | (bytes[offset + 6]! << 16) | (bytes[offset + 7]! << 24)) >>> 0
    offset += 8 + chunkSize + (chunkSize & 1)
  }
  return false
}

export function isAnimatedGifBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 14 || (!matchesAscii(bytes, 0, "GIF87a") && !matchesAscii(bytes, 0, "GIF89a"))) {
    return false
  }
  const packed = bytes[10]!
  let offset = 13 + ((packed & 0x80) !== 0 ? 3 * (1 << ((packed & 0x07) + 1)) : 0)
  let frameCount = 0
  while (offset < bytes.length) {
    const introducer = bytes[offset]!
    if (introducer === 0x3b) break
    if (introducer === 0x2c) {
      frameCount += 1
      if (frameCount >= 2 || offset + 10 > bytes.length) return frameCount >= 2
      const localPacked = bytes[offset + 9]!
      offset += 10 + ((localPacked & 0x80) !== 0 ? 3 * (1 << ((localPacked & 0x07) + 1)) : 0) + 1
      offset = skipGifSubBlocks(bytes, offset)
    } else if (introducer === 0x21) {
      offset = skipGifSubBlocks(bytes, offset + 2)
    } else {
      offset += 1
    }
  }
  return false
}

function replaceExtension(filename: string, nextExt: string): string {
  const dot = filename.lastIndexOf(".")
  return `${dot > 0 ? filename.slice(0, dot) : filename || "sticker"}.${nextExt}`
}

async function decodeImageSource(blob: Blob): Promise<{
  source: CanvasImageSource
  width: number
  height: number
  close: () => void
}> {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob)
    return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
  }
  const objectUrl = URL.createObjectURL(blob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image()
      element.decoding = "async"
      element.onload = () => resolve(element)
      element.onerror = () => reject(new Error("Could not decode image"))
      element.src = objectUrl
    })
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      close: () => URL.revokeObjectURL(objectUrl),
    }
  } catch (error) {
    URL.revokeObjectURL(objectUrl)
    throw error
  }
}

async function renderCanvasBlob(
  source: CanvasImageSource,
  width: number,
  height: number,
  mimeType: "image/webp" | "image/png",
  quality: number,
): Promise<Blob | null> {
  const canvas = typeof OffscreenCanvas !== "undefined"
    ? new OffscreenCanvas(width, height)
    : typeof document !== "undefined"
      ? Object.assign(document.createElement("canvas"), { width, height })
      : null
  const ctx = canvas?.getContext("2d")
  if (!canvas || !ctx) return null
  ctx.clearRect(0, 0, width, height)
  ctx.drawImage(source, 0, 0, width, height)

  if ("convertToBlob" in canvas) {
    try {
      const blob = await canvas.convertToBlob({ type: mimeType, quality })
      return blob.type === mimeType ? blob : null
    } catch {
      return null
    }
  }
  return new Promise<Blob | null>((resolve) => {
    canvas.toBlob((blob) => resolve(blob?.type === mimeType ? blob : null), mimeType, quality)
  })
}

function finalizeEncodedStaticMeme(
  blob: Blob,
  original: File,
  ext: "webp" | "png",
  mimeType: "image/webp" | "image/png",
  target: { width: number; height: number },
  overLimitMessage: string,
): PreparedMemeUpload {
  if (blob.size > MAX_MEME_SIZE_BYTES) throw new Error(overLimitMessage)
  return {
    file: new File([blob], replaceExtension(original.name, ext), {
      type: mimeType,
      lastModified: original.lastModified,
    }),
    width: target.width,
    height: target.height,
    isAnimated: false,
  }
}

export async function prepareMemeUpload(file: File): Promise<PreparedMemeUpload> {
  const normalizedType = file.type.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (!MEME_ALLOWED_MIME_TYPES.has(normalizedType)) {
    throw new Error("Choose a PNG, JPEG, WebP, or GIF image.")
  }

  const bytes = new Uint8Array(await file.arrayBuffer())
  const isAnimated =
    (normalizedType === "image/gif" && isAnimatedGifBytes(bytes)) ||
    (normalizedType === "image/webp" && isAnimatedWebpBytes(bytes))

  if (isAnimated && file.size > MAX_MEME_SIZE_BYTES) {
    throw new Error("Animated stickers must be 2 MB or smaller.")
  }

  const decoded = await decodeImageSource(file)
  try {
    const target = fitMemeDimensions(decoded.width, decoded.height, MEME_MAX_DIMENSION)

    if (isAnimated) {
      const candidateThumb =
        (await renderCanvasBlob(decoded.source, target.width, target.height, "image/webp", WEBP_QUALITY)) ??
        (await renderCanvasBlob(decoded.source, target.width, target.height, "image/png", 1))
      return {
        file,
        thumbnailBlob: candidateThumb && candidateThumb.size <= MAX_MEME_THUMBNAIL_BYTES ? candidateThumb : undefined,
        width: decoded.width,
        height: decoded.height,
        isAnimated: true,
      }
    }

    const needsResize = decoded.width > MEME_MAX_DIMENSION || decoded.height > MEME_MAX_DIMENSION
    const encodedWebp = await renderCanvasBlob(decoded.source, target.width, target.height, "image/webp", WEBP_QUALITY)
    if (encodedWebp && (needsResize || encodedWebp.size < file.size)) {
      return finalizeEncodedStaticMeme(encodedWebp, file, "webp", "image/webp", target, "Sticker is still over 2 MB after compression.")
    }

    if (needsResize) {
      const fallbackPng = await renderCanvasBlob(decoded.source, target.width, target.height, "image/png", 1)
      if (fallbackPng) {
        return finalizeEncodedStaticMeme(fallbackPng, file, "png", "image/png", target, "Sticker is still over 2 MB after resizing.")
      }
    }

    if (file.size > MAX_MEME_SIZE_BYTES) {
      throw new Error("Stickers must be 2 MB or smaller.")
    }
    return { file, width: decoded.width, height: decoded.height, isAnimated: false }
  } finally {
    decoded.close()
  }
}
