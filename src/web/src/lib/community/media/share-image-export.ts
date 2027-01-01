import * as m from "#paraglide/messages"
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

import { isOutdatedNativeError, parseTauriCommandError } from "../native-error"

export { isOutdatedNativeError }

function shareImageExportErrorCode(error: unknown): string | null {
  const parsed = parseTauriCommandError(error)
  if (!parsed.code) return null
  const name = typeof error === "object" && error !== null
    ? (error as { name?: unknown }).name
    : undefined
  if (
    name === "ShareImageExportError"
    || name === "MobileShareImageError"
    || parsed.code === "image_too_large"
    || parsed.code === "cancelled"
    || parsed.code === "permission_denied"
    || parsed.code === "outdated_client"
  ) {
    return parsed.code
  }
  return null
}

function isNonRecoverableDesktopClipboardError(error: unknown): boolean {
  if (
    typeof error === "object"
    && error !== null
    && (error as { name?: unknown }).name === "AbortError"
  ) {
    return true
  }
  const { code } = parseTauriCommandError(error)
  return code === "image_too_large" || code === "untrusted_caller"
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
    return m.community_messages_share_images_too_large()
  }
  const stage = {
    source: () => m.community_messages_share_stage_source(),
    assets: () => m.community_messages_share_stage_assets(),
    fonts: () => m.community_messages_share_stage_fonts(),
    freeze: () => m.community_messages_share_stage_freeze(),
    rasterize: () => m.community_messages_share_stage_rasterize(),
  }[error.stage]()
  return error.timedOut
    ? m.community_messages_share_generate_timeout({ stage })
    : m.community_messages_share_generate_stage_failed({ stage })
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
    return m.community_messages_share_too_large_messages()
  }
  if (code === "outdated_client") {
    return mobileNative
      ? m.community_messages_share_update_app_images()
      : m.community_messages_share_update_desktop_images()
  }
  if (action === "download" && code === "permission_denied") {
    return m.community_messages_share_photos_permission()
  }
  const renderMessage = shareCardRenderErrorMessage(error)
  if (renderMessage) return renderMessage
  if (action === "copy") {
    return mobileNative
      ? m.community_messages_share_copy_try_save()
      : m.community_messages_share_copy_try_download()
  }
  return mobileNative ? m.community_messages_transfer_save_error() : m.community_messages_share_generate_failed()
}
