import { tauriInvoke } from "@alook/shared"
import { encodePngBase64, isOutdatedNativeError } from "./share-image-export"

export const MOBILE_SHARE_IMAGE_MAX_BYTES = 10 * 1024 * 1024
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

function normalizeMimeEssence(type: string): string {
  return type.split(";", 1)[0]!.trim().toLowerCase()
}

function hasPngSignature(bytes: Uint8Array): boolean {
  return bytes.length >= PNG_SIGNATURE.length
    && PNG_SIGNATURE.every((byte, idx) => bytes[idx] === byte)
}

export type MobileShareImageErrorCode =
  | "untrusted_caller"
  | "invalid_png"
  | "image_too_large"
  | "busy"
  | "permission_denied"
  | "cancelled"
  | "write_failed"
  | "unavailable"
  | "outdated_client"

export class MobileShareImageError extends Error {
  constructor(readonly code: MobileShareImageErrorCode, message: string) {
    super(message)
    this.name = "MobileShareImageError"
  }
}

export type MobileShareImageCopyResult = {
  attemptId: string
  status: "copied"
  destination: "clipboard"
}

export type MobileShareImageSaveResult = {
  attemptId: string
  status: "saved"
  destination: "photos" | "pictures" | "document"
}

function attemptId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const value = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`
}

function normalizeError(error: unknown): MobileShareImageError {
  if (error instanceof MobileShareImageError) return error
  if (isOutdatedNativeError(error)) {
    return new MobileShareImageError(
      "outdated_client",
      "Mobile app update required for image export",
    )
  }
  if (typeof error === "object" && error !== null) {
    const value = error as { code?: unknown; message?: unknown }
    const allowed = new Set<MobileShareImageErrorCode>([
      "untrusted_caller",
      "invalid_png",
      "image_too_large",
      "busy",
      "permission_denied",
      "cancelled",
      "write_failed",
      "unavailable",
      "outdated_client",
    ])
    if (typeof value.code === "string" && allowed.has(value.code as MobileShareImageErrorCode)) {
      return new MobileShareImageError(
        value.code as MobileShareImageErrorCode,
        typeof value.message === "string" ? value.message : "Native image operation failed",
      )
    }
  }
  return new MobileShareImageError("unavailable", "Native image operation is unavailable")
}

export async function saveMobileShareImage(
  blob: Blob,
  filename: string,
  assertActive?: () => void,
): Promise<MobileShareImageSaveResult> {
  return invokeMobileShareImage("mobile_share_image_save", blob, { filename }, (result, id) => (
    result?.attemptId === id
    && result.status === "saved"
    && ["photos", "pictures", "document"].includes(result.destination)
  ), assertActive)
}

export async function copyMobileShareImage(blob: Blob, assertActive?: () => void): Promise<MobileShareImageCopyResult> {
  return invokeMobileShareImage("mobile_share_image_copy", blob, {}, (result, id) => (
    result?.attemptId === id
    && result.status === "copied"
    && result.destination === "clipboard"
  ), assertActive)
}

async function invokeMobileShareImage<T extends MobileShareImageCopyResult | MobileShareImageSaveResult>(
  command: "mobile_share_image_copy" | "mobile_share_image_save",
  blob: Blob,
  extra: { filename?: string },
  accepts: (result: T, attemptId: string) => boolean,
  assertActive?: () => void,
): Promise<T> {
  const mime = normalizeMimeEssence(blob.type)
  if (mime !== "" && mime !== "image/png") {
    throw new MobileShareImageError("invalid_png", "Image must be a PNG")
  }
  if (blob.size === 0) {
    throw new MobileShareImageError("invalid_png", "Image is empty")
  }
  if (blob.size > MOBILE_SHARE_IMAGE_MAX_BYTES) {
    throw new MobileShareImageError("image_too_large", "Image exceeds the mobile limit")
  }
  const id = attemptId()
  const start = performance.now()
  if (process.env.NODE_ENV !== "production") {
    console.debug(`mobile-share-image web dispatch attempt=${id} t=${start}`)
  }
  try {
    assertActive?.()
    const bytes = new Uint8Array(await blob.arrayBuffer())
    assertActive?.()
    if (mime === "" && !hasPngSignature(bytes)) {
      throw new MobileShareImageError("invalid_png", "Image must be a PNG")
    }
    const pngBase64 = encodePngBase64(bytes)
    const headers: Record<string, string> = { "x-attempt-id": id }
    if (extra.filename !== undefined) {
      headers["x-filename"] = encodeURIComponent(extra.filename)
    }
    // Send a JSON string payload ({ pngBase64 }) instead of raw Uint8Array so
    // iOS WKWebView's WKURLSchemeHandler never strips the POST httpBody and
    // postMessage fallback avoids 4x JSON number-array bloat.
    const result = await tauriInvoke<T>(command, { pngBase64 }, { headers })
    assertActive?.()
    if (!accepts(result, id)) {
      throw new MobileShareImageError("write_failed", "Native image result did not match the request")
    }
    return result
  } catch (error) {
    assertActive?.()
    throw normalizeError(error)
  } finally {
    if (process.env.NODE_ENV !== "production") {
      console.debug(`mobile-share-image web settle attempt=${id} t=${performance.now()}`)
    }
  }
}
