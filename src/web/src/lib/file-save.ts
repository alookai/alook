import * as m from "#paraglide/messages"
import { isTauri, tauriInvoke } from "@alook/shared"
import { hasAccountDeletionAuthTransition, redirectToSignIn } from "./api/client"
import { parseTauriCommandError, type ParsedTauriCommandError } from "./community/native-error"
import { formatTauriCommandErrorCode } from "./community/native-error-messages"
import { ApiError, UnauthorizedError } from "./errors"
import { SESSION_ACCOUNT_HEADER, SESSION_ACCOUNT_MISMATCH_HEADER } from "./session-account"

export const FILE_SAVE_CHUNK_BYTES = 65_536
export const FILE_SAVE_MAX_CHUNK_BYTES = 512 * 1024
export const FILE_SAVE_MAX_BYTES = 100 * 1024 * 1024
const ENCODE_CHUNK_SLICE_BYTES = 8 * 1024
export type MobileFileSaveAction = "save_to_photos" | "save_to_files" | "share_out"
type FileSaveErrorCode = "busy" | "permission_denied" | "unsupported_media" | "unavailable" | "invalid_request"
export type FileSaveResult =
  | { status: "started"; destination?: "share" }
  | { status: "saved"; name: string; mime: string; bytes: number; sha256: string; destination: string }
  | { status: "cancelled" }
  | { status: "error"; code?: FileSaveErrorCode; message: string }

export type AttachmentFetchOptions = {
  signal?: AbortSignal
  assertActive?: () => void
  authenticationAccount?: string
  onUnauthorized?: () => Promise<boolean>
  mobileAction?: MobileFileSaveAction
  fallbackMime?: string
}

type FileSource = {
  name: string
  mime: string
  exactSize: number | null
  minSize: number | null
  stream: ReadableStream<Uint8Array>
}
type NativeReceipt = { attemptId: string; status: string; name: string; mime: string; bytes: number; sha256: string; destination: string }

export function fileSaveMessage(result: FileSaveResult): string | null {
  if (result.status === "saved") {
    if (result.destination === "photos") return m.community_messages_lightbox_saved_photos()
    if (result.destination === "pictures") return m.community_messages_transfer_saved_pictures()
    if (result.destination === "movies") return m.community_messages_transfer_saved_movies()
    return m.community_settings_saved_label()
  }
  if (result.status === "started") {
    return result.destination === "share"
      ? m.community_messages_transfer_share_sheet_opened()
      : m.community_messages_transfer_download_started()
  }
  if (result.status === "error") {
    if (result.code === "busy") return m.community_messages_transfer_already_saving()
    if (result.code === "permission_denied") return m.community_messages_transfer_allow_photos()
    if (result.code === "unsupported_media") return m.community_messages_transfer_cannot_save_photos_type()
    return m.community_messages_transfer_save_retry()
  }
  return null
}

function errorToken(parsed: ParsedTauriCommandError): string | null {
  return parsed.code ?? (parsed.message || null)
}

function normalizedError(error: unknown): FileSaveResult {
  if (error instanceof DOMException && error.name === "AbortError") return { status: "cancelled" }
  const token = errorToken(parseTauriCommandError(error))
  if (token === "Save cancelled" || token === "cancelled") return { status: "cancelled" }
  if (token === "busy") {
    return { status: "error", code: "busy", message: m.community_messages_transfer_already_saving() }
  }
  if (token === "permission_denied") {
    return { status: "error", code: "permission_denied", message: m.community_messages_transfer_allow_photos() }
  }
  if (token === "unsupported_media") {
    return {
      status: "error",
      code: "unsupported_media",
      message: m.community_messages_transfer_cannot_save_photos_type(),
    }
  }
  if (token === "unavailable") {
    return { status: "error", code: "unavailable", message: m.community_messages_transfer_save_file_error() }
  }
  if (token === "invalid_request") {
    return { status: "error", code: "invalid_request", message: m.community_messages_transfer_save_file_error() }
  }
  const localized = formatTauriCommandErrorCode(token)
  if (localized) return { status: "error", message: localized }
  return { status: "error", message: m.community_messages_transfer_save_file_error() }
}

function scopedSessionAccount(account?: string): string | undefined {
  return account && account !== "__guest__" && account !== "__pending__" ? account : undefined
}

function isSameOriginUrl(url: string): boolean {
  const trimmed = url.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false
  if (/^\/(?![/\\])/.test(trimmed)) return true
  if (
    typeof URL !== "function"
    || typeof window === "undefined"
    || !window.location?.origin
    || window.location.origin === "null"
  ) {
    return false
  }
  try {
    const base = window.location.href || window.location.origin
    return new URL(trimmed, base).origin === window.location.origin
  } catch {
    return false
  }
}

export async function fetchAttachmentResponse(url: string, options: AttachmentFetchOptions = {}): Promise<Response> {
  abortIfNeeded(options.signal)
  options.assertActive?.()
  const sameOrigin = isSameOriginUrl(url)
  const account = sameOrigin ? scopedSessionAccount(options.authenticationAccount) : undefined
  const init: RequestInit = account
    ? { credentials: "same-origin", signal: options.signal, headers: { [SESSION_ACCOUNT_HEADER]: account } }
    : { credentials: "same-origin", signal: options.signal }
  const response = await fetch(url, init)
  abortIfNeeded(options.signal)
  options.assertActive?.()
  const sameOriginResponse = sameOrigin && (!response.url || isSameOriginUrl(response.url))
  if (sameOriginResponse && response.status === 409 && response.headers.get(SESSION_ACCOUNT_MISMATCH_HEADER) === "1") {
    throw new DOMException("Request account no longer matches session", "AbortError")
  }
  if (sameOriginResponse && response.status === 401) {
    if (hasAccountDeletionAuthTransition(account)) throw new ApiError("Unauthorized", 401)
    if (options.onUnauthorized && !await options.onUnauthorized()) {
      throw new DOMException("Retired authentication transition", "AbortError")
    }
    redirectToSignIn(account)
    throw new UnauthorizedError()
  }
  return response
}

export function fileSaveName(value: string): string {
  const base = value.normalize("NFC").split(/[\\/]/).pop() ?? ""
  let name = Array.from(base).filter(char => !/[\p{Cc}]/u.test(char))
    .join("").replace(/[<>:"|?*]/g, "_").replace(/^[.\s]+|[.\s]+$/g, "")
  if (!name) name = "download"
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `_${name}`
  while (new TextEncoder().encode(name).length > 180) name = Array.from(name).slice(0, -1).join("")
  return name.replace(/[.\s]+$/g, "") || "download"
}

const MEDIA_EXTENSION_MIMES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
}

function fileSaveMime(value: string, fallbackMime?: string, name?: string): string {
  const mime = value.split(";")[0].trim().toLowerCase()
  const valid = mime.length <= 127 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) ? mime : ""
  if (valid && valid !== "application/octet-stream") return valid
  if (fallbackMime) {
    const fallback = fallbackMime.split(";")[0].trim().toLowerCase()
    if (
      fallback
      && fallback !== "application/octet-stream"
      && fallback.length <= 127
      && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(fallback)
    ) {
      return fallback
    }
  }
  if (name) {
    const ext = name.split(".").pop()?.toLowerCase() ?? ""
    if (ext && MEDIA_EXTENSION_MIMES[ext]) return MEDIA_EXTENSION_MIMES[ext]
  }
  return valid || "application/octet-stream"
}

function encodeChunk(bytes: Uint8Array): string {
  let binary = ""
  for (let offset = 0; offset < bytes.byteLength; offset += ENCODE_CHUNK_SLICE_BYTES) {
    const end = Math.min(offset + ENCODE_CHUNK_SLICE_BYTES, bytes.byteLength)
    binary += String.fromCharCode(...bytes.subarray(offset, end))
  }
  return btoa(binary)
}

function resolveNativeChunkBytes(maxChunkBytes: unknown): number {
  if (typeof maxChunkBytes !== "number" || !Number.isInteger(maxChunkBytes) || maxChunkBytes < 1) {
    return FILE_SAVE_CHUNK_BYTES
  }
  return Math.min(maxChunkBytes, FILE_SAVE_MAX_CHUNK_BYTES)
}

function concatPendingParts(parts: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (parts.length === 1) return parts[0]!
  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const part of parts) {
    combined.set(part, offset)
    offset += part.byteLength
  }
  return combined
}

function abortIfNeeded(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Cancelled", "AbortError")
}

async function browserSave(source: FileSource, signal?: AbortSignal): Promise<FileSaveResult> {
  if ((source.exactSize !== null && source.exactSize > FILE_SAVE_MAX_BYTES)
    || (source.minSize !== null && source.minSize > FILE_SAVE_MAX_BYTES)) {
    throw new Error("File too large")
  }
  const reader = source.stream.getReader()
  const parts: Uint8Array<ArrayBuffer>[] = []
  let bytes = 0
  const onAbort = () => { void reader.cancel().catch(() => undefined) }
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    for (;;) {
      abortIfNeeded(signal)
      const part = await reader.read()
      abortIfNeeded(signal)
      if (part.done) break
      bytes += part.value.byteLength
      if (!Number.isSafeInteger(bytes) || bytes > FILE_SAVE_MAX_BYTES) throw new Error("File too large")
      parts.push(new Uint8Array(part.value))
    }
  } finally {
    signal?.removeEventListener("abort", onAbort)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  const blob = new Blob(parts, { type: source.mime })
  abortIfNeeded(signal)
  if (source.exactSize !== null && blob.size !== source.exactSize) throw new Error("Length mismatch")
  if (source.minSize !== null && blob.size < source.minSize) throw new Error("Length mismatch")
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  try {
    anchor.href = url
    anchor.download = source.name
    anchor.hidden = true
    document.body.appendChild(anchor)
    anchor.click()
    return { status: "started" }
  } finally {
    anchor.remove()
    const revoke = () => { URL.revokeObjectURL(url); signal?.removeEventListener("abort", onRetire) }
    const timer = setTimeout(revoke, 60_000)
    const onRetire = () => { clearTimeout(timer); revoke() }
    signal?.addEventListener("abort", onRetire, { once: true })
    if (signal?.aborted) onRetire()
  }
}

function isValidSavedDestination(destination: string, mobileAction?: MobileFileSaveAction): boolean {
  if (mobileAction === "save_to_photos") {
    return ["photos", "pictures", "movies", "document"].includes(destination)
  }
  if (mobileAction === "save_to_files") {
    return ["files", "document", "downloads"].includes(destination)
  }
  if (mobileAction === "share_out") {
    return ["downloads", "files", "document"].includes(destination)
  }
  return ["downloads", "files", "document", "desktop"].includes(destination)
}

async function nativeSave(
  source: FileSource,
  signal?: AbortSignal,
  mobileAction?: MobileFileSaveAction,
): Promise<FileSaveResult> {
  if ((source.exactSize !== null && source.exactSize > FILE_SAVE_MAX_BYTES)
    || (source.minSize !== null && source.minSize > FILE_SAVE_MAX_BYTES)) {
    throw new Error("File too large")
  }
  const attemptId = crypto.randomUUID()
  const reader = source.stream.getReader()
  let begun = false
  let completed = false
  let bytes = 0
  let sequence = 0
  const cancelNative = () => tauriInvoke("file_save_cancel", { attemptId }).catch(() => undefined)
  const onAbort = () => { void reader.cancel().catch(() => undefined); if (begun) void cancelNative() }
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    abortIfNeeded(signal)
    const begin = await tauriInvoke<{ attemptId: string; maxChunkBytes?: unknown }>("file_save_begin", {
      payload: { attemptId, name: source.name, mime: source.mime, size: source.exactSize },
    })
    begun = true
    if (begin.attemptId !== attemptId) throw new Error("Mismatched save attempt")
    const chunkBytes = resolveNativeChunkBytes(begin.maxChunkBytes)
    abortIfNeeded(signal)
    const sendPart = async (part: Uint8Array) => {
      abortIfNeeded(signal)
      const next = bytes + part.byteLength
      if (!Number.isSafeInteger(next) || next > FILE_SAVE_MAX_BYTES) throw new Error("File too large")
      if (source.exactSize !== null && next > source.exactSize) throw new Error("Length mismatch")
      const receipt = await tauriInvoke<{
        attemptId: string
        bytes: number
        sequence: number
      }>("file_save_write_chunk", {
        payload: { attemptId, sequence, offset: bytes, data: encodeChunk(part) },
      })
      abortIfNeeded(signal)
      if (receipt.attemptId !== attemptId || receipt.bytes !== next || receipt.sequence !== sequence + 1) {
        throw new Error("Mismatched write receipt")
      }
      bytes = next
      sequence += 1
    }
    let pendingParts: Uint8Array[] = []
    let pendingBytes = 0
    const flushPending = async () => {
      if (pendingBytes === 0) return
      const combined = concatPendingParts(pendingParts, pendingBytes)
      pendingParts = []
      pendingBytes = 0
      await sendPart(combined)
    }
    for (;;) {
      const chunk = await reader.read()
      abortIfNeeded(signal)
      if (chunk.done) break
      let offset = 0
      while (offset < chunk.value.byteLength) {
        if (pendingBytes === 0 && chunk.value.byteLength - offset >= chunkBytes) {
          await sendPart(chunk.value.subarray(offset, offset + chunkBytes))
          offset += chunkBytes
          continue
        }
        const take = Math.min(chunkBytes - pendingBytes, chunk.value.byteLength - offset)
        pendingParts.push(chunk.value.subarray(offset, offset + take))
        pendingBytes += take
        offset += take
        if (pendingBytes === chunkBytes) await flushPending()
      }
    }
    await flushPending()
    if (source.exactSize !== null && bytes !== source.exactSize) throw new Error("Length mismatch")
    if (source.minSize !== null && bytes < source.minSize) throw new Error("Length mismatch")
    abortIfNeeded(signal)
    const result = mobileAction
      ? await tauriInvoke<NativeReceipt>("file_save_commit_action", {
          payload: { attemptId, bytes, action: mobileAction },
        })
      : await tauriInvoke<NativeReceipt>("file_save_commit", { payload: { attemptId, bytes } })
    abortIfNeeded(signal)
    if (result.attemptId !== attemptId) throw new Error("Mismatched save receipt")
    if (result.status === "cancelled") return { status: "cancelled" }
    const sharing = result.status === "started" && result.destination === "share"
    if (
      (!sharing && result.status !== "saved")
      || result.bytes !== bytes
      || result.name !== source.name
      || result.mime !== source.mime
      || !/^[a-f0-9]{64}$/.test(result.sha256)
      || (!sharing && !isValidSavedDestination(result.destination, mobileAction))
    ) {
      throw new Error("Invalid save receipt")
    }
    completed = true
    if (sharing) return { status: "started", destination: "share" }
    return { status: "saved", name: result.name, mime: result.mime, bytes, sha256: result.sha256, destination: result.destination }
  } finally {
    signal?.removeEventListener("abort", onAbort)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
    if (begun && !completed) await cancelNative()
  }
}

async function saveSource(
  source: FileSource,
  signal?: AbortSignal,
  mobileAction?: MobileFileSaveAction,
): Promise<FileSaveResult> {
  try {
    abortIfNeeded(signal)
    return await (isTauri() ? nativeSave(source, signal, mobileAction) : browserSave(source, signal))
  } catch (error) {
    return signal?.aborted ? { status: "cancelled" } : normalizedError(error)
  }
}

export async function saveFile(
  blob: Blob,
  name: string,
  options: { signal?: AbortSignal; mobileAction?: MobileFileSaveAction; fallbackMime?: string } = {},
): Promise<FileSaveResult> {
  try {
    const safeName = fileSaveName(name)
    const mime = options.mobileAction
      ? fileSaveMime(blob.type, options.fallbackMime, safeName)
      : fileSaveMime(blob.type)
    return await saveSource({
      name: safeName,
      mime,
      exactSize: blob.size,
      minSize: null,
      stream: blob.stream(),
    }, options.signal, options.mobileAction)
  } catch (error) { return normalizedError(error) }
}

function reconcileAnimatedImageExtension(name: string, mime: string): string {
  if (mime === "image/webp" && /\.gif$/i.test(name)) return `${name.slice(0, -4)}.webp`
  if (mime === "image/gif" && /\.webp$/i.test(name)) return `${name.slice(0, -5)}.gif`
  return name
}

export async function downloadUrl(url: string, name: string, options: AttachmentFetchOptions = {}): Promise<FileSaveResult> {
  try {
    const response = await fetchAttachmentResponse(url, options)
    if (!response.ok) throw new Error("Download failed")
    const safeName = fileSaveName(name)
    const mime = options.mobileAction
      ? fileSaveMime(response.headers.get("content-type") ?? "", options.fallbackMime, safeName)
      : fileSaveMime(response.headers.get("content-type") ?? "")
    const length = response.headers.get("content-length")
    const minSize = length !== null && /^\d+$/.test(length) && !response.headers.get("content-encoding") ? Number(length) : null
    if (minSize !== null && !Number.isSafeInteger(minSize)) throw new Error("Invalid length")
    if (minSize !== null && minSize > FILE_SAVE_MAX_BYTES) throw new Error("File too large")
    if (!response.body) throw new Error("Missing response body")
    const result = await saveSource({
      name: reconcileAnimatedImageExtension(safeName, mime),
      mime,
      exactSize: null,
      minSize,
      stream: response.body,
    }, options.signal, options.mobileAction)
    options.assertActive?.()
    return result
  } catch (error) {
    if (error instanceof UnauthorizedError) throw error
    if (error instanceof DOMException && error.name === "AbortError" && !options.signal?.aborted) {
      options.assertActive?.()
      throw error
    }
    options.assertActive?.()
    return options.signal?.aborted ? { status: "cancelled" } : normalizedError(error)
  }
}
