import * as m from "#paraglide/messages"
import { isMobile, isTauri, tauriInvoke } from "@alook/shared"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import {
  downloadUrl,
  fetchAttachmentResponse,
  fileSaveMessage,
  fileSaveName,
  saveFile,
  type AttachmentFetchOptions,
  type FileSaveResult,
} from "@/lib/file-save"
import {
  DESKTOP_CLIPBOARD_MAX_BYTES,
  ShareImageExportError,
  writeShareCardToClipboard,
} from "@/lib/community/media/share-image-export"
import { copyMobileShareImage, saveMobileShareImage } from "@/lib/community/media/mobile-share-image"
import { parseTauriCommandError } from "@/lib/community/native-error"
import { formatTauriCommandErrorCode } from "@/lib/community/native-error-messages"
import { getTransferCapabilities, probeMobileTransferCapabilities } from "./capabilities"

export type MediaTransferSource =
  | { kind: "blob"; blob: Blob; name: string; contentType?: string }
  | { kind: "url"; url: string; name: string; contentType?: string }

export type TransferActionResult =
  | { status: "ok"; message: string; destination?: string }
  | { status: "cancelled" }
  | { status: "error"; code?: string; message: string }

export type ShareTextPayload = {
  title?: string
  text?: string
  url?: string
}

export type TransferExecutionOptions = AttachmentFetchOptions & {
  maxBytes?: number
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

async function isPngBlob(blob: Blob): Promise<boolean> {
  if (blob.type.toLowerCase().split(";")[0]?.trim() === "image/png") return true
  if (blob.size < PNG_MAGIC.length) return false
  const head = new Uint8Array(await blob.slice(0, PNG_MAGIC.length).arrayBuffer())
  return PNG_MAGIC.every((byte, idx) => head[idx] === byte)
}

async function transcodeImageBlobToPng(blob: Blob, signal?: AbortSignal): Promise<Blob> {
  if (signal?.aborted) throw new DOMException("Cancelled", "AbortError")
  if (await isPngBlob(blob)) {
    return blob.type === "image/png" ? blob : blob.slice(0, blob.size, "image/png")
  }
  if (typeof document === "undefined") {
    throw new Error("Image transcoding unavailable")
  }
  const objectUrl = URL.createObjectURL(blob)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      const onAbort = () => reject(new DOMException("Cancelled", "AbortError"))
      signal?.addEventListener("abort", onAbort, { once: true })
      el.onload = () => {
        signal?.removeEventListener("abort", onAbort)
        resolve(el)
      }
      el.onerror = () => {
        signal?.removeEventListener("abort", onAbort)
        reject(new Error("Couldn't decode image"))
      }
      el.src = objectUrl
    })
    const width = img.naturalWidth || img.width
    const height = img.naturalHeight || img.height
    if (width <= 0 || height <= 0) throw new Error("Invalid image dimensions")
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("Canvas 2D context unavailable")
    ctx.drawImage(img, 0, 0, width, height)
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
    if (!png || png.size <= 0) throw new Error("Couldn't encode PNG")
    return png
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

async function resolveBlobFromSource(
  source: MediaTransferSource,
  options: TransferExecutionOptions = {},
): Promise<{ blob: Blob; name: string; contentType: string }> {
  if (source.kind === "blob") {
    return {
      blob: source.blob,
      name: fileSaveName(source.name),
      contentType: source.contentType || source.blob.type || "application/octet-stream",
    }
  }
  const response = await fetchAttachmentResponse(source.url, options)
  if (!response.ok) throw new Error("Download failed")
  const declared = Number(response.headers.get("content-length"))
  const maxBytes = options.maxBytes
  if (maxBytes && Number.isFinite(declared) && declared > maxBytes) {
    throw new ShareImageExportError("image_too_large", "Image is too large")
  }
  const blob = await response.blob()
  options.assertActive?.()
  if (maxBytes && blob.size > maxBytes) {
    throw new ShareImageExportError("image_too_large", "Image is too large")
  }
  const contentType =
    source.contentType
    || response.headers.get("content-type")
    || blob.type
    || "application/octet-stream"
  return { blob, name: fileSaveName(source.name), contentType }
}

function mapFileSaveResult(result: FileSaveResult): TransferActionResult {
  if (result.status === "cancelled") return { status: "cancelled" }
  if (result.status === "error") {
    return { status: "error", code: result.code, message: fileSaveMessage(result) ?? result.message }
  }
  return {
    status: "ok",
    message: fileSaveMessage(result) ?? m.community_settings_saved_label(),
    destination: result.destination,
  }
}

async function resolveMobileNativeCapability(): Promise<boolean> {
  if (!(isTauri() && isMobile())) return false
  const caps = await probeMobileTransferCapabilities()
  return caps.nativeMobileTransfer
}

export async function copyImage(
  source: MediaTransferSource,
  options: TransferExecutionOptions = {},
): Promise<TransferActionResult> {
  try {
    options.assertActive?.()
    const caps = getTransferCapabilities()
    if (!caps.copyImage) {
      return { status: "error", code: "unsupported", message: m.community_messages_transfer_copy_images_unsupported() }
    }
    const resolved = await resolveBlobFromSource(source, {
      ...options,
      maxBytes: caps.maxCopyImageBytes,
    })
    options.assertActive?.()
    const pngBlob = await transcodeImageBlobToPng(resolved.blob, options.signal)
    options.assertActive?.()
    if (isTauri() && isMobile()) {
      await copyMobileShareImage(pngBlob, options.assertActive)
    } else {
      await writeShareCardToClipboard(pngBlob, options.assertActive)
    }
    options.assertActive?.()
    triggerMobileHaptic("success")
    return { status: "ok", message: m.common_state_copied() }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return { status: "cancelled" }
    const parsed = parseTauriCommandError(error)
    const token = parsed.code ?? (parsed.message || undefined)
    if (token === "cancelled") return { status: "cancelled" }
    if (token === "image_too_large") {
      return {
        status: "error",
        code: "image_too_large",
        message: m.community_messages_transfer_image_too_large_copy(),
      }
    }
    if (token === "busy") {
      return { status: "error", code: "busy", message: m.community_messages_transfer_in_progress() }
    }
    return {
      status: "error",
      ...(parsed.code ? { code: parsed.code } : {}),
      message: m.community_messages_transfer_copy_error(),
    }
  }
}

export async function saveToPhotos(
  source: MediaTransferSource,
  options: TransferExecutionOptions = {},
): Promise<TransferActionResult> {
  try {
    options.assertActive?.()
    const nativeMobile = await resolveMobileNativeCapability()
    if (nativeMobile) {
      const result = source.kind === "blob"
        ? await saveFile(source.blob, source.name, {
            signal: options.signal,
            mobileAction: "save_to_photos",
            fallbackMime: source.contentType,
          })
        : await downloadUrl(source.url, source.name, {
            ...options,
            mobileAction: "save_to_photos",
            fallbackMime: source.contentType,
          })
      return mapFileSaveResult(result)
    }
    if (!(isTauri() && isMobile())) {
      return { status: "error", code: "unsupported", message: m.community_messages_transfer_save_photos_unsupported() }
    }
    // Legacy v0.1.101/v0.1.127 fallback: PNG images <= 10 MiB via mobile_share_image_save.
    const mimeHint = (source.contentType ?? "").toLowerCase()
    if (mimeHint.startsWith("video/")) {
      return { status: "error", code: "unsupported", message: m.community_messages_transfer_update_app_video() }
    }
    const resolved = await resolveBlobFromSource(source, {
      ...options,
      maxBytes: DESKTOP_CLIPBOARD_MAX_BYTES,
    })
    options.assertActive?.()
    const pngBlob = await transcodeImageBlobToPng(resolved.blob, options.signal)
    options.assertActive?.()
    const legacyName = resolved.name.replace(/\.[^.]+$/, "") + ".png"
    const receipt = await saveMobileShareImage(pngBlob, legacyName, options.assertActive)
    options.assertActive?.()
    const message = receipt.destination === "photos"
      ? m.community_messages_lightbox_saved_photos()
      : receipt.destination === "pictures"
        ? m.community_messages_transfer_saved_pictures()
        : m.community_settings_saved_label()
    return { status: "ok", message, destination: receipt.destination }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return { status: "cancelled" }
    const parsed = parseTauriCommandError(error)
    const token = parsed.code ?? (parsed.message || undefined)
    if (token === "cancelled") return { status: "cancelled" }
    if (token === "permission_denied") {
      return { status: "error", code: "permission_denied", message: m.community_messages_transfer_allow_photos() }
    }
    if (token === "image_too_large") {
      return {
        status: "error",
        code: "image_too_large",
        message: m.community_messages_transfer_image_too_large_save(),
      }
    }
    return {
      status: "error",
      ...(parsed.code ? { code: parsed.code } : {}),
      message: m.community_messages_transfer_save_error(),
    }
  }
}

export async function saveToFiles(
  source: MediaTransferSource,
  options: TransferExecutionOptions = {},
): Promise<FileSaveResult> {
  const nativeMobile = await resolveMobileNativeCapability()
  const mobileAction = nativeMobile ? ("save_to_files" as const) : undefined
  if (source.kind === "blob") {
    return saveFile(source.blob, source.name, {
      signal: options.signal,
      ...(mobileAction ? { mobileAction } : {}),
      fallbackMime: source.contentType,
    })
  }
  return downloadUrl(source.url, source.name, {
    ...options,
    ...(mobileAction ? { mobileAction } : {}),
    fallbackMime: source.contentType,
  })
}

export async function shareOutText(
  payload: ShareTextPayload,
): Promise<TransferActionResult> {
  const nativeMobile = await resolveMobileNativeCapability()
  if (nativeMobile) {
    try {
      const receipt = await tauriInvoke<{ status: string; destination?: string }>("mobile_share_out_text", {
        payload: {
          title: payload.title ?? null,
          text: payload.text ?? null,
          url: payload.url ?? null,
        },
      })
      if (receipt.status === "cancelled") return { status: "cancelled" }
      return {
        status: "ok",
        message: m.community_messages_transfer_share_sheet_opened(),
        destination: receipt.destination ?? "share",
      }
    } catch (error) {
      const parsed = parseTauriCommandError(error)
      const token = parsed.code ?? parsed.message
      if (token === "cancelled") return { status: "cancelled" }
      if (token === "busy") {
        return { status: "error", code: "busy", message: m.community_messages_transfer_share_already_open() }
      }
      const localized = formatTauriCommandErrorCode(token)
      if (localized) {
        return { status: "error", ...(parsed.code ? { code: parsed.code } : {}), message: localized }
      }
      return { status: "error", message: m.community_messages_transfer_share_error() }
    }
  }
  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      await navigator.share(payload)
      return { status: "ok", message: m.community_messages_transfer_shared(), destination: "share" }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return { status: "cancelled" }
      return { status: "error", message: m.community_messages_transfer_share_error() }
    }
  }
  return { status: "error", code: "unsupported", message: m.community_messages_transfer_share_unsupported() }
}

export async function shareOutMedia(
  source: MediaTransferSource,
  options: TransferExecutionOptions = {},
): Promise<TransferActionResult> {
  try {
    options.assertActive?.()
    const nativeMobile = await resolveMobileNativeCapability()
    if (nativeMobile) {
      const result = source.kind === "blob"
        ? await saveFile(source.blob, source.name, {
            signal: options.signal,
            mobileAction: "share_out",
            fallbackMime: source.contentType,
          })
        : await downloadUrl(source.url, source.name, {
            ...options,
            mobileAction: "share_out",
            fallbackMime: source.contentType,
          })
      return mapFileSaveResult(result)
    }
    if (typeof navigator !== "undefined" && typeof navigator.share === "function" && typeof File !== "undefined") {
      const resolved = await resolveBlobFromSource(source, options)
      options.assertActive?.()
      const file = new File([resolved.blob], resolved.name, { type: resolved.contentType })
      if (typeof navigator.canShare === "function" && !navigator.canShare({ files: [file] })) {
        return { status: "error", code: "unsupported", message: m.community_messages_transfer_share_file_unsupported() }
      }
      await navigator.share({ files: [file], title: resolved.name })
      return { status: "ok", message: m.community_messages_transfer_shared(), destination: "share" }
    }
    return { status: "error", code: "unsupported", message: m.community_messages_transfer_share_unsupported() }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return { status: "cancelled" }
    return { status: "error", message: m.community_messages_transfer_share_error() }
  }
}
