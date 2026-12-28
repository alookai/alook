import { isDesktop, isMobile, isTauri, tauriInvoke } from "@alook/shared"
import { canWriteWebClipboardImage, writePngBlobToWebClipboard } from "@/lib/clipboard"
import { ShareImageSessionBudgetError, ShareImageSessionError } from "./share-image-errors"
import { DESKTOP_CLIPBOARD_MAX_BYTES } from "@/lib/transfer/capabilities"

export { DESKTOP_CLIPBOARD_MAX_BYTES }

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

import { isOutdatedNativeError } from "../native-error"

export { isOutdatedNativeError }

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

function isNonRecoverableDesktopClipboardError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const value = error as { name?: unknown; code?: unknown }
  if (value.name === "AbortError") return true
  return value.code === "image_too_large" || value.code === "untrusted_caller"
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
      if (!isNonRecoverableDesktopClipboardError(error) && canWriteWebClipboardImage()) {
        try {
          await writePngBlobToWebClipboard(blob, assertActive)
          return
        } catch (fallbackError) {
          throw normalizeDesktopClipboardError(error, fallbackError)
        }
      }
      throw normalizeDesktopClipboardError(error)
    }
  }

  await writePngBlobToWebClipboard(blobOrPromise, assertActive)
}

type ShareImageSessionErrorLike = Error & {
  readonly stage: "source" | "assets" | "fonts" | "freeze" | "rasterize"
  readonly timedOut?: boolean
  readonly cause?: unknown
}

function isShareImageSessionError(error: unknown): error is ShareImageSessionErrorLike {
  if (error instanceof ShareImageSessionError) return true
  if (!(error instanceof Error) || error.name !== "ShareImageSessionError") return false
  const stage = (error as { stage?: unknown }).stage
  return stage === "source" || stage === "assets" || stage === "fonts" || stage === "freeze" || stage === "rasterize"
}

export function shareCardRenderErrorMessage(error: unknown): string | null {
  if (!isShareImageSessionError(error)) return null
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
    freeze: "preparing the image",
    rasterize: "creating the image",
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
    return "Couldn’t save — allow Photos access in Settings"
  }
  const renderMessage = shareCardRenderErrorMessage(error)
  if (renderMessage) return renderMessage
  if (action === "copy") {
    return mobileNative
      ? "Couldn’t copy — try Save instead"
      : "Couldn’t copy — try Download instead"
  }
  return mobileNative ? "Couldn’t save" : "Couldn’t generate image"
}
