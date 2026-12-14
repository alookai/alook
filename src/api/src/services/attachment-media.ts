import { queries, withD1Retry, type Database } from "@alook/shared/db"
import type { ApiCommunityActor } from "../types"

export const API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE = "private, max-age=31536000, immutable"
export const API_BUFFERED_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024
export const API_MEDIA_RANGE_MAX_BYTES = 4 * 1024 * 1024

const INLINE_ATTACHMENT_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
])

const GENERIC_CONTENT_TYPES = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
])

const MEDIA_EXTENSION_CONTENT_TYPES: Readonly<Record<string, string>> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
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

export function parseByteRange(value: string, size: number): ApiParsedByteRange | null {
  if (!Number.isSafeInteger(size) || size <= 0) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!match || (!match[1] && !match[2])) return null

  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    const length = Math.min(suffix, size, API_MEDIA_RANGE_MAX_BYTES)
    const offset = size - length
    return { offset, length, end: size - 1 }
  }

  const offset = Number(match[1])
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size) return null
  const requestedEnd = match[2] ? Number(match[2]) : size - 1
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < offset) return null
  const end = Math.min(requestedEnd, size - 1, offset + API_MEDIA_RANGE_MAX_BYTES - 1)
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
) {
  if ("kind" in actor && actor.kind === "work_thread_machine") {
    const row = await withD1Retry(
      () =>
        queries.communityWorkThread.getWorkThreadAttachmentById(
          db,
          actor.workThreadId,
          attachmentId,
        ),
      { route: "community/attachment-media:work-thread" },
    )
    return row ? { ok: true as const, row } : { ok: false as const }
  }
  const row = await withD1Retry(
    () => queries.communityAttachment.getReadableAttachmentById(db, attachmentId, actor.userId),
    { route: "community/attachment-media" },
  )
  return row ? { ok: true as const, row } : { ok: false as const }
}
