import { isDesktop, isMobile, isTauri, tauriInvoke } from "@alook/shared"
import { ShareImageSessionBudgetError, ShareImageSessionError } from "@/lib/community/share-image-session"

export const DESKTOP_CLIPBOARD_MAX_BYTES = 10 * 1024 * 1024

const BASE64_CHUNK_BYTES = 0x8000

export function encodePngBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, offset + BASE64_CHUNK_BYTES)
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(""))
}

export type ShareImageExportErrorCode =
  | "image_too_large"
  | "outdated_client"
  | "permission_denied"
  | "cancelled"

export class ShareImageExportError extends Error {
  constructor(
    readonly code: ShareImageExportErrorCode,
    message: string,
    cause?: unknown,
  ) {
    super(message)
    this.name = "ShareImageExportError"
    this.cause = cause
  }
}

export function isOutdatedNativeError(error: unknown): boolean {
  const message = typeof error === "string"
    ? error
    : typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
      ? error.message
      : ""
  return /command\s+\S+\s+not\s+found|not allowed on window|invalid args|missing field|binary ipc/i.test(message)
}

function shareImageExportErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null
  const value = error as { name?: unknown; code?: unknown }
  if (typeof value.code !== "string") return null
  if (
    value.name === "ShareImageExportError"
    || value.name === "MobileShareImageError"
    || value.code === "image_too_large"
  ) {
    return value.code
  }
  return null
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === "object" && value !== null && "then" in value && typeof value.then === "function"
}

function isNonRecoverableDesktopClipboardError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const value = error as { name?: unknown; code?: unknown }
  if (value.name === "AbortError") return true
  return value.code === "image_too_large" || value.code === "untrusted_caller"
}

function canUseWebClipboard(): boolean {
  return typeof navigator !== "undefined"
    && typeof navigator.clipboard?.write === "function"
    && typeof ClipboardItem !== "undefined"
}

function normalizeDesktopClipboardError(nativeError: unknown, fallbackError?: unknown): unknown {
  if (isOutdatedNativeError(nativeError)) {
    return new ShareImageExportError(
      "outdated_client",
      "Desktop app update required for image clipboard",
      nativeError,
    )
  }
  return fallbackError ?? nativeError
}

export async function writeShareCardToClipboard(
  blobOrPromise: Blob | Promise<Blob>,
  assertActive?: () => void,
): Promise<void> {
  assertActive?.()
  if (isTauri() && isDesktop()) {
    const blob = await blobOrPromise
    assertActive?.()
    if (blob.size <= 0) throw new Error("Empty share card image")
    if (blob.size > DESKTOP_CLIPBOARD_MAX_BYTES) {
      throw new ShareImageExportError("image_too_large", "Image exceeds the desktop limit")
    }
    const bytes = new Uint8Array(await blob.arrayBuffer())
    assertActive?.()
    const pngBase64 = encodePngBase64(bytes)
    try {
      await tauriInvoke("desktop_clipboard_write_image", { pngBase64 })
      return
    } catch (error) {
      assertActive?.()
      if (!isNonRecoverableDesktopClipboardError(error) && canUseWebClipboard()) {
        try {
          await navigator.clipboard.write([
            new ClipboardItem({ "image/png": blob }),
          ])
          return
        } catch (fallbackError) {
          throw normalizeDesktopClipboardError(error, fallbackError)
        }
      }
      throw normalizeDesktopClipboardError(error)
    }
  }

  if (isPromiseLike(blobOrPromise)) {
    let captureError: unknown = null
    const trackedPromise = blobOrPromise.then(
      (blob) => {
        assertActive?.()
        return blob
      },
      (error) => {
        captureError = error
        throw error
      },
    )
    let item: ClipboardItem
    try {
      item = new ClipboardItem({ "image/png": trackedPromise })
    } catch {
      const blob = await trackedPromise
      assertActive?.()
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])
      return
    }
    try {
      await Promise.all([
        trackedPromise,
        navigator.clipboard.write([item]),
      ])
    } catch (error) {
      if (captureError !== null) throw captureError
      throw error
    }
    return
  }

  await navigator.clipboard.write([
    new ClipboardItem({ "image/png": blobOrPromise }),
  ])
}

export function shareCardRenderErrorMessage(error: unknown): string | null {
  if (!(error instanceof ShareImageSessionError)) return null
  if (
    error.cause instanceof ShareImageSessionBudgetError
    || (
      typeof error.cause === "object"
      && error.cause !== null
      && (error.cause as { name?: unknown }).name === "ShareImageSessionBudgetError"
    )
  ) {
    return "Selected images are too large — select fewer messages or images"
  }
  const stage = {
    source: "preparing the preview",
    assets: "preparing images",
    fonts: "loading fonts",
    freeze: "freezing the preview",
    rasterize: "rendering the image",
  }[error.stage]
  return error.timedOut
    ? `Couldn't generate image — ${stage} took too long`
    : `Couldn't generate image — ${stage} failed`
}

export function shareImageErrorMessage(
  error: unknown,
  action: "copy" | "download",
  mobileNative = isTauri() && isMobile(),
): string | null {
  const code = shareImageExportErrorCode(error)
  if (code === "cancelled" || (error as { name?: unknown })?.name === "AbortError") {
    return null
  }
  if (code === "image_too_large") {
    return "Image is too large — select fewer messages"
  }
  if (code === "outdated_client") {
    return mobileNative
      ? "Update Alook App to the latest version to copy or save images"
      : "Update Alook Desktop to the latest version to copy images"
  }
  if (action === "download" && code === "permission_denied") {
    return "Couldn't save image — allow Photos access in Settings"
  }
  const renderMessage = shareCardRenderErrorMessage(error)
  if (renderMessage) return renderMessage
  if (action === "copy") {
    return mobileNative
      ? "Couldn't copy image — try Save image instead"
      : "Couldn't copy image — try Download instead"
  }
  return mobileNative ? "Couldn't save image" : "Couldn't generate image"
}
