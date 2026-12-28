import {
  isMobile,
  isTauri,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_SIZE_BYTES,
  tauriInvoke,
} from "@alook/shared"
import { NOTIFICATION_UUID_RE } from "@/lib/community/notifications/system-notification-route"
import { fileSaveName } from "@/lib/file-save"
import type { TauriWindow } from "@/lib/native-window-lifecycle"

export const SHARE_IN_CHUNK_BYTES = 262_144
const SHARE_IN_MAX_TEXT_BYTES = 32 * 1024
const SHARE_IN_MAX_URL_BYTES = 4_096

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/
const BATCH_ALLOWED_KEYS = new Set([
  "batchId",
  "receivedAtMs",
  "text",
  "url",
  "files",
  "truncatedFileCount",
])
const FILE_ALLOWED_KEYS = new Set([
  "fileId",
  "name",
  "mime",
  "bytes",
  "width",
  "height",
])
const CHUNK_ALLOWED_KEYS = new Set(["offset", "data", "eof"])

export type ShareInFileMeta = Readonly<{
  fileId: string
  name: string
  mime: string
  bytes: number
  width?: number
  height?: number
}>

export type ShareInBatch = Readonly<{
  batchId: string
  receivedAtMs: number
  text?: string
  url?: string
  files: readonly ShareInFileMeta[]
  truncatedFileCount?: number
}>

export type ShareInChunk = Readonly<{
  offset: number
  data: Uint8Array
  eof: boolean
}>

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function hasOnlyAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(record).every((key) => allowed.has(key))
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && NOTIFICATION_UUID_RE.test(value)
}

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID_RE.test(value)
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length
}

function parseOptionalText(value: unknown): string | undefined | false {
  if (value === null || value === undefined) return undefined
  if (typeof value !== "string") return false
  if (value.includes("\u0000")) return false
  if (utf8ByteLength(value) > SHARE_IN_MAX_TEXT_BYTES) return false
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseOptionalHttpUrl(value: unknown): string | undefined | false {
  if (value === null || value === undefined) return undefined
  if (typeof value !== "string") return false
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.includes("\u0000") || utf8ByteLength(trimmed) > SHARE_IN_MAX_URL_BYTES) {
    return false
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
    return trimmed
  } catch {
    return false
  }
}

function parseMime(value: unknown): string | null {
  if (typeof value !== "string") return null
  const primary = value.split(";")[0]?.trim().toLowerCase() ?? ""
  if (!primary) return "application/octet-stream"
  if (primary.length > 127 || !MIME_RE.test(primary)) return null
  return primary
}

function parseOptionalPositiveInt(value: unknown): number | undefined | false {
  if (value === null || value === undefined) return undefined
  return isPositiveSafeInt(value) ? value : false
}

function parseShareInFileMeta(value: unknown): ShareInFileMeta | null {
  if (!isRecord(value) || !hasOnlyAllowedKeys(value, FILE_ALLOWED_KEYS)) return null
  if (!isSafeId(value.fileId)) return null
  if (typeof value.name !== "string" || value.name.trim().length === 0) return null
  const mime = parseMime(value.mime)
  if (!mime) return null
  if (!isPositiveSafeInt(value.bytes) || value.bytes > MAX_ATTACHMENT_SIZE_BYTES) return null
  const width = parseOptionalPositiveInt(value.width)
  const height = parseOptionalPositiveInt(value.height)
  if (width === false || height === false) return null
  return {
    fileId: value.fileId,
    name: fileSaveName(value.name),
    mime,
    bytes: value.bytes,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  }
}

export function parseShareInBatch(value: unknown): ShareInBatch | null {
  if (!isRecord(value) || !hasOnlyAllowedKeys(value, BATCH_ALLOWED_KEYS)) return null
  if (!isUuid(value.batchId)) return null
  if (!isPositiveSafeInt(value.receivedAtMs)) return null
  if (!Array.isArray(value.files) || value.files.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return null
  }
  const text = parseOptionalText(value.text)
  const url = parseOptionalHttpUrl(value.url)
  const truncatedFileCount = parseOptionalPositiveInt(value.truncatedFileCount)
  if (text === false || url === false || truncatedFileCount === false) return null

  const files: ShareInFileMeta[] = []
  const seenFileIds = new Set<string>()
  for (const rawFile of value.files) {
    const parsed = parseShareInFileMeta(rawFile)
    if (!parsed || seenFileIds.has(parsed.fileId)) return null
    seenFileIds.add(parsed.fileId)
    files.push(parsed)
  }

  if (text === undefined && url === undefined && files.length === 0) return null

  return {
    batchId: value.batchId.toLowerCase(),
    receivedAtMs: value.receivedAtMs,
    ...(text !== undefined ? { text } : {}),
    ...(url !== undefined ? { url } : {}),
    files,
    ...(truncatedFileCount !== undefined ? { truncatedFileCount } : {}),
  }
}

function decodeBase64Bytes(raw: string): Uint8Array | null {
  if (raw.length === 0) return new Uint8Array(0)
  try {
    const binary = atob(raw)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  } catch {
    return null
  }
}

export function parseShareInChunk(
  value: unknown,
  expectedOffset: number,
  maxBytes: number,
): ShareInChunk | null {
  if (!isRecord(value) || !hasOnlyAllowedKeys(value, CHUNK_ALLOWED_KEYS)) return null
  if (
    typeof value.offset !== "number"
    || !Number.isSafeInteger(value.offset)
    || value.offset !== expectedOffset
  ) {
    return null
  }
  if (typeof value.data !== "string" || typeof value.eof !== "boolean") return null
  const decoded = decodeBase64Bytes(value.data)
  if (!decoded || decoded.byteLength > maxBytes) return null
  return { offset: value.offset, data: decoded, eof: value.eof }
}

export function composeShareInDraftText(batch: Pick<ShareInBatch, "text" | "url">): string {
  const text = batch.text?.trim() ?? ""
  const url = batch.url?.trim() ?? ""
  if (text && url) {
    return text.includes(url) ? text : `${text}\n${url}`
  }
  return text || url
}

function isMissingNativeCommandError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "")
  return /not found|unknown command|not allowed|not registered/i.test(message)
}

function isMobileShareInAvailable(): boolean {
  return typeof window !== "undefined" && isTauri() && isMobile()
}

export async function listenMobileShareIn(ready: () => void): Promise<() => void> {
  if (!isMobileShareInAvailable()) return () => undefined
  const Channel = (window as TauriWindow).__TAURI__?.core?.Channel
  if (!Channel) return () => undefined
  const channel = new Channel()
  channel.onmessage = () => ready()
  try {
    const registrationId = await tauriInvoke<number>("mobile_share_in_listen", { channel })
    if (!Number.isSafeInteger(registrationId) || registrationId < 0) {
      throw new Error("invalid_native_response")
    }
    return () => {
      void tauriInvoke("mobile_share_in_unlisten", { registrationId }).catch(() => undefined)
    }
  } catch (error) {
    if (isMissingNativeCommandError(error)) return () => undefined
    throw error
  }
}

export async function peekMobileShareIn(): Promise<ShareInBatch | null> {
  if (!isMobileShareInAvailable()) return null
  try {
    const raw = await tauriInvoke<unknown>("mobile_share_in_peek")
    if (raw === null || raw === undefined) return null
    const parsed = parseShareInBatch(raw)
    if (!parsed) throw new Error("invalid_native_response")
    return parsed
  } catch (error) {
    if (isMissingNativeCommandError(error)) return null
    throw error
  }
}

export async function readMobileShareInChunk(
  batchId: string,
  fileId: string,
  offset: number,
  length = SHARE_IN_CHUNK_BYTES,
): Promise<ShareInChunk> {
  if (!isMobileShareInAvailable()) throw new Error("native_bridge_unavailable")
  if (!isUuid(batchId)) throw new Error("invalid_batch_id")
  if (!isSafeId(fileId)) throw new Error("invalid_file_id")
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("invalid_chunk_offset")
  const boundedLength = Math.min(SHARE_IN_CHUNK_BYTES, Math.max(1, Math.trunc(length)))
  const raw = await tauriInvoke<unknown>("mobile_share_in_read_chunk", {
    batchId: batchId.toLowerCase(),
    fileId,
    offset,
    length: boundedLength,
  })
  const parsed = parseShareInChunk(raw, offset, boundedLength)
  if (!parsed) throw new Error("invalid_native_response")
  return parsed
}

export async function readMobileShareInFile(
  batchId: string,
  meta: ShareInFileMeta,
  signal?: AbortSignal,
): Promise<File> {
  if (!isUuid(batchId)) throw new Error("invalid_batch_id")
  if (!isSafeId(meta.fileId)) throw new Error("invalid_file_id")
  if (!isPositiveSafeInt(meta.bytes) || meta.bytes > MAX_ATTACHMENT_SIZE_BYTES) {
    throw new Error("invalid_file_size")
  }
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let offset = 0
  while (offset < meta.bytes) {
    if (signal?.aborted) {
      throw new DOMException("Aborted share-in read", "AbortError")
    }
    const remaining = meta.bytes - offset
    const requestLength = Math.min(SHARE_IN_CHUNK_BYTES, remaining)
    const chunk = await readMobileShareInChunk(batchId, meta.fileId, offset, requestLength)
    if (chunk.data.byteLength === 0) {
      throw new Error("unexpected_eof")
    }
    const nextOffset = offset + chunk.data.byteLength
    if (nextOffset > meta.bytes) {
      throw new Error("invalid_native_response")
    }
    chunks.push(new Uint8Array(chunk.data))
    offset = nextOffset
    if (chunk.eof) break
  }
  if (offset !== meta.bytes) {
    throw new Error("unexpected_eof")
  }
  return new File(chunks, meta.name, { type: meta.mime })
}

async function invokeOptionalMobileCommand(
  command: string,
  args?: Record<string, unknown>,
): Promise<void> {
  if (!isMobileShareInAvailable()) return
  try {
    await tauriInvoke(command, args)
  } catch (error) {
    if (isMissingNativeCommandError(error)) return
    throw error
  }
}

export async function ackMobileShareIn(batchId: string): Promise<void> {
  if (!isMobileShareInAvailable()) return
  if (!isUuid(batchId)) throw new Error("invalid_batch_id")
  await invokeOptionalMobileCommand("mobile_share_in_ack", { batchId: batchId.toLowerCase() })
}

export async function discardMobileShareIn(batchId: string): Promise<void> {
  if (!isMobileShareInAvailable()) return
  if (!isUuid(batchId)) throw new Error("invalid_batch_id")
  await invokeOptionalMobileCommand("mobile_share_in_discard", { batchId: batchId.toLowerCase() })
}

export async function discardAllMobileShareIn(): Promise<void> {
  await invokeOptionalMobileCommand("mobile_share_in_discard_all")
}
