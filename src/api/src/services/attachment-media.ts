import { GENERIC_CONTENT_TYPES, MEDIA_EXTENSION_CONTENT_TYPES } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { getDb, getPrimaryDb } from "./db"
import type { ApiCommunityActor } from "../types"

export const API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE = "private, max-age=31536000, immutable"
export const API_BUFFERED_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024

const INLINE_ATTACHMENT_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
])

const ISO_BMFF_VIDEO_EXT_MIMES: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
}

export interface ApiParsedByteRange {
  offset: number
  length: number
  end: number
}

function filenameExtension(filename: string): string {
  const basename = filename.toLowerCase().split(/[\\/]/).pop() ?? ""
  const dot = basename.lastIndexOf(".")
  return dot > -1 ? basename.slice(dot + 1) : ""
}

export function isInlineAttachmentContentType(contentType: string | null | undefined): boolean {
  return contentType != null && INLINE_ATTACHMENT_CONTENT_TYPES.has(contentType.toLowerCase())
}

export function isVideoContentType(contentType: string | null | undefined): boolean {
  const normalized = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  return normalized.startsWith("video/")
}

function hasIsoBmffFtypMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false
  const boxSize =
    ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
  if (boxSize !== 0 && boxSize !== 1 && boxSize < 12) return false
  return (
    bytes[4] === 0x66
    && bytes[5] === 0x74
    && bytes[6] === 0x79
    && bytes[7] === 0x70
  )
}

function hasWebmEbmlMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4
    && bytes[0] === 0x1a
    && bytes[1] === 0x45
    && bytes[2] === 0xdf
    && bytes[3] === 0xa3
  )
}

export function sniffVideoContentType(
  filename: string,
  headerBytes: Uint8Array,
  declaredContentType?: string | null,
): string | null {
  const normalized = declaredContentType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (normalized.startsWith("video/")) return normalized
  if (!GENERIC_CONTENT_TYPES.has(normalized)) return null

  const ext = filenameExtension(filename)
  const isoMime = ISO_BMFF_VIDEO_EXT_MIMES[ext]
  if (isoMime && hasIsoBmffFtypMagic(headerBytes)) {
    return isoMime
  }
  if (ext === "webm" && hasWebmEbmlMagic(headerBytes)) {
    return "video/webm"
  }
  return null
}

export function resolveMediaContentType(
  filename: string,
  contentType?: string | null,
): string | null {
  const normalizedType = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (normalizedType.startsWith("audio/") || normalizedType.startsWith("video/")) {
    return normalizedType
  }
  if (!GENERIC_CONTENT_TYPES.has(normalizedType)) return null
  return MEDIA_EXTENSION_CONTENT_TYPES[filenameExtension(filename)] ?? null
}

export function isStoredMediaAttachment(
  filename: string,
  contentType?: string | null,
): boolean {
  return resolveMediaContentType(filename, contentType) !== null
}

function stripWeakEtagPrefix(tag: string): string {
  const trimmed = tag.trim()
  return trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed
}

export function matchesIfNoneMatch(
  ifNoneMatch: string | null | undefined,
  etag: string | null | undefined,
): boolean {
  if (!ifNoneMatch) return false
  const trimmedHeader = ifNoneMatch.trim()
  if (!trimmedHeader) return false
  if (trimmedHeader === "*") return Boolean(etag?.trim())
  const target = etag ? stripWeakEtagPrefix(etag) : ""
  if (!target) return false
  // RFC 9110 §13.1.2 uses weak comparison across comma-separated entity-tags.
  return trimmedHeader
    .split(",")
    .some((candidate) => stripWeakEtagPrefix(candidate) === target)
}

export function matchesIfRangeEtag(
  ifRange: string | null | undefined,
  etag: string | null | undefined,
): boolean {
  if (!ifRange) return true
  const trimmedCondition = ifRange.trim()
  const trimmedEtag = etag?.trim() ?? ""
  if (!trimmedCondition || !trimmedEtag) return false
  // RFC 9110 §13.1.5 requires a strong validator for If-Range entity-tag comparison.
  if (trimmedCondition.startsWith("W/") || trimmedEtag.startsWith("W/")) return false
  return trimmedCondition === trimmedEtag
}

export function parseByteRange(value: string, size: number): ApiParsedByteRange | null {
  if (!Number.isSafeInteger(size) || size <= 0) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!match || (!match[1] && !match[2])) return null

  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    const length = Math.min(suffix, size)
    const offset = size - length
    return { offset, length, end: size - 1 }
  }

  const offset = Number(match[1])
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size) return null
  const requestedEnd = match[2] ? Number(match[2]) : size - 1
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < offset) return null
  const end = Math.min(requestedEnd, size - 1)
  return { offset, length: end - offset + 1, end }
}

export function createAbortableStream(
  source: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let onAbort: (() => void) | null = null
  const cleanup = () => {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort)
      onAbort = null
    }
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      reader = source.getReader()
      if (signal) {
        onAbort = () => {
          cleanup()
          void reader?.cancel().catch(() => undefined)
          try {
            controller.close()
          } catch {
            // Stream already closed or errored.
          }
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }
    },
    async pull(controller) {
      const active = reader
      if (!active) return
      try {
        const { done, value } = await active.read()
        if (reader !== active || signal?.aborted) {
          try {
            active.releaseLock()
          } catch {
            // Reader already canceled or released.
          }
          return
        }
        if (done) {
          cleanup()
          reader = null
          try {
            active.releaseLock()
          } catch {
            // Reader already released.
          }
          try {
            controller.close()
          } catch {
            // Already closed on abort.
          }
          return
        }
        try {
          controller.enqueue(value)
        } catch {
          // Stream closed concurrently on abort.
        }
      } catch (err) {
        cleanup()
        if (reader === active) reader = null
        if (signal?.aborted) {
          try {
            controller.close()
          } catch {
            // Already closed.
          }
          return
        }
        controller.error(err)
      }
    },
    async cancel(reason) {
      cleanup()
      const active = reader
      reader = null
      if (active) {
        await active.cancel(reason).catch(() => undefined)
      } else {
        await source.cancel(reason).catch(() => undefined)
      }
    },
  })
}

export async function authorizeAttachment(
  actor: Pick<ApiCommunityActor, "userId"> | ApiCommunityActor,
  db: Database,
  attachmentId: string,
  options?: {
    requireHuman?: boolean
    channelId?: string
    ownUploadScope?: "bot"
    excludeRemoteClone?: boolean
  },
) {
  const row = await withD1Retry(
    () =>
      options
        ? queries.communityAttachment.getReadableAttachmentById(db, attachmentId, actor.userId, options)
        : queries.communityAttachment.getReadableAttachmentById(db, attachmentId, actor.userId),
    { route: "community/attachment-media" },
  )
  return row ? { ok: true as const, row } : { ok: false as const }
}

/**
 * Authorizes read-only attachment/thumbnail fetches against the read replica
 * first and falls back to the primary session on miss so freshly uploaded
 * attachments are immediately readable despite replication lag.
 */
export async function authorizeAttachmentRead(
  actor: Pick<ApiCommunityActor, "userId"> | ApiCommunityActor,
  d1: D1Database,
  attachmentId: string,
  options?: {
    requireHuman?: boolean
    channelId?: string
    ownUploadScope?: "bot"
    excludeRemoteClone?: boolean
  },
) {
  const replica = await authorizeAttachment(actor, getDb(d1), attachmentId, options)
  if (replica.ok) return replica
  return authorizeAttachment(actor, getPrimaryDb(d1), attachmentId, options)
}
