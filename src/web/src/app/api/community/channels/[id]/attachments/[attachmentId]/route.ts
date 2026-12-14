import { withAuth } from "@/lib/middleware/auth-policy"
import { contentDisposition, encodeRfc5987 } from "@/lib/content-disposition"
import { NextResponse, type NextRequest } from "next/server"
import { createLogger } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { withPrivateMediaCache } from "@/lib/middleware/private-media-cache"
import { authorizeAttachment } from "@/lib/community/server/attachment-authorization.server"
import { ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "@/lib/community/storage"
import { resolveAttachmentPresentation, resolveMediaContentType } from "@/lib/community/media/attachment-presentation"
import { isInlineAttachmentContentType } from "@/lib/community/media/attachment-content-type"
import { serveSandboxedHtmlPreview } from "@/lib/community/server/html-attachment-preview-response.server"
import { withR2Retry } from "@/lib/community/media/r2-retry"

const log = createLogger({ service: "community-attachments-download" })
// Buffer standard attachments up to 8 MiB inside try/catch (with R2 retry) so
// mid-read R2 "Network connection lost" drops never leave OpenNext's Node stream
// adapter hanging in workerd. Larger media/video slices remain streamed with
// explicit request-abort stream cancellation.
const BUFFERED_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024
// Cap each 206 media Range response to 4 MiB per RFC 9110 §14.2 (covering Chrome
// open-ended `bytes=0-`, Safari/iOS WebKit full-file `bytes=0-<size-1>`, and
// oversized suffix ranges) so every media chunk stays within
// BUFFERED_ATTACHMENT_MAX_BYTES and buffers cleanly inside withR2Retry.
const MEDIA_RANGE_MAX_BYTES = 4 * 1024 * 1024

type ParsedByteRange = { offset: number; length: number; end: number }

function parseByteRange(value: string, size: number): ParsedByteRange | null {
  if (!Number.isSafeInteger(size) || size <= 0) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!match || (!match[1] && !match[2])) return null

  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    const length = Math.min(suffix, size, MEDIA_RANGE_MAX_BYTES)
    const offset = size - length
    return { offset, length, end: size - 1 }
  }

  const offset = Number(match[1])
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size) return null
  const requestedEnd = match[2] ? Number(match[2]) : size - 1
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < offset) return null
  const end = Math.min(requestedEnd, size - 1, offset + MEDIA_RANGE_MAX_BYTES - 1)
  return { offset, length: end - offset + 1, end }
}

function createAbortableStream(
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
          void reader?.cancel().catch(() => {})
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
        await active.cancel(reason).catch(() => {})
      } else {
        await source.cancel(reason).catch(() => {})
      }
    },
  })
}

/**
 * GET /api/community/channels/[id]/attachments/[attachmentId] — the canonical
 * attachment-download door. Dual-actor (route/disc trunk — folds the bot
 * `attachmentDownload` verb + the human `media/[...key]` GET's attachment
 * part):
 *   - human/web (`<img>`, native media, or link) → cookie session → bytes +
 *     inline/attach `Content-Disposition` + immutable cache. Audio/video also
 *     accept one byte range for native playback and seeking.
 *   - bot/CLI (crk_ bearer) → raw body + `X-Alook-Filename` (RFC 5987), the
 *     shape the daemon `callDownload` buffers and writes to disk.
 *
 * Enumeration-safe: every "you can't have this" path (unreadable file,
 * not-a-member, genuine miss) returns the SAME 404. A distinct 502 fires only
 * when the DB row exists but R2 has drifted (infra fault, not a user-facing
 * gate). Response FORM forks by actor; the authz core is identical.
 */
export const GET = withPrivateMediaCache(withAuth(communityActorPolicy({ allowWorkThreadMachine: true }), async (req: NextRequest, ctx) => {
  const attachmentId = ctx.params?.attachmentId
  if (!attachmentId) {
    return NextResponse.json({ error: "attachment not found" }, { status: 404 })
  }

  const userId = ctx.actor.userId
  try {
    const db = getPrimaryDb(ctx.env.DB)

    const authz = await authorizeAttachment(ctx.actor, db, attachmentId)
    if (!authz.ok) {
      // Enumeration-safe: every deny is an indistinguishable 404.
      return NextResponse.json({ error: "attachment not found" }, { status: 404 })
    }
    const row = authz.row
    if (req.signal?.aborted) {
      return new Response(null, { status: 499 })
    }

    if (ctx.actor.kind === "human" && req.nextUrl.searchParams.get("preview") === "html") {
      return await serveSandboxedHtmlPreview(req, ctx.env, row)
    }

    const storedPresentation = resolveAttachmentPresentation(row.filename, row.contentType)
    const isStoredMedia = storedPresentation.category === "audio" || storedPresentation.category === "video"
    const requestedRange = ctx.actor.kind === "human" && isStoredMedia
      ? req.headers.get("range")
      : null

    let knownSize = row.size
    if (requestedRange && (!Number.isSafeInteger(knownSize) || (knownSize ?? -1) < 0)) {
      const metadata = await withR2Retry(() => ctx.env.COMMUNITY_MEDIA.head(row.r2Key), {
        op: "head",
        retryNetworkLoss: true,
        signal: req.signal,
      })
      if (!metadata) {
        return NextResponse.json({ error: "attachment storage unavailable" }, { status: 502 })
      }
      knownSize = metadata.size
    }

    const parsedRange = requestedRange && knownSize !== null
      ? parseByteRange(requestedRange, knownSize)
      : null
    if (requestedRange && !parsedRange) {
      return new Response(null, {
        status: 416,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes */${knownSize ?? 0}`,
        },
      })
    }

    if (req.signal?.aborted) {
      return new Response(null, { status: 499 })
    }

    const loaded = await withR2Retry(
      async () => {
        const obj = parsedRange
          ? await ctx.env.COMMUNITY_MEDIA.get(row.r2Key, {
              range: { offset: parsedRange.offset, length: parsedRange.length },
            })
          : await ctx.env.COMMUNITY_MEDIA.get(row.r2Key)
        if (!obj) return null
        if (req.signal?.aborted) {
          await obj.body?.cancel?.().catch(() => {})
          return { obj, buffer: null as ArrayBuffer | null, aborted: true as const }
        }
        const expectedLength = parsedRange?.length ?? knownSize ?? row.size ?? obj.size
        const shouldBuffer =
          ctx.actor.kind === "bot" ||
          ctx.actor.kind === "work_thread_machine" ||
          (typeof expectedLength === "number" && expectedLength <= BUFFERED_ATTACHMENT_MAX_BYTES)
        if (shouldBuffer) {
          const buffer = await obj.arrayBuffer()
          return { obj, buffer, aborted: false as const }
        }
        return { obj, buffer: null as ArrayBuffer | null, aborted: false as const }
      },
      { op: "get", retryNetworkLoss: true, signal: req.signal },
    )
    if (!loaded) {
      // Row exists but R2 has no object — infra fault, distinct from the
      // enumeration-safe 404 above.
      return NextResponse.json({ error: "attachment storage unavailable" }, { status: 502 })
    }
    if (loaded.aborted || req.signal?.aborted) {
      if (!loaded.aborted && loaded.buffer === null) {
        await loaded.obj.body?.cancel?.().catch(() => {})
      }
      return new Response(null, { status: 499 })
    }
    const { obj, buffer } = loaded

    const storedContentType = row.contentType || obj.httpMetadata?.contentType || "application/octet-stream"
    const contentType = resolveMediaContentType(row.filename, storedContentType) ?? storedContentType

    if (ctx.actor.kind === "bot" || ctx.actor.kind === "work_thread_machine") {
      // Bot arm — raw body + X-Alook-Filename. Already buffered inside try/catch
      // above so an R2 mid-read fault surfaces as a structured 500 rather than a
      // truncated 200.
      const size = row.size ?? obj.size
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Alook-Filename": encodeRfc5987(row.filename),
      }
      if (typeof size === "number") headers["Content-Length"] = String(size)
      return new Response(buffer ?? (await obj.arrayBuffer()), { headers })
    }

    const isImage = isInlineAttachmentContentType(contentType)
    const isMedia = contentType.startsWith("audio/") || contentType.startsWith("video/")
    const size = knownSize ?? row.size ?? obj.size
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'; media-src 'self'; img-src 'self'",
      "Content-Disposition": isImage || isMedia
        ? "inline"
        : contentDisposition("attachment", row.filename),
      "Cache-Control": ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
      "Content-Length": String(parsedRange?.length ?? size),
    }
    if (isMedia) headers["Accept-Ranges"] = "bytes"
    if (parsedRange) {
      headers["Content-Range"] = `bytes ${parsedRange.offset}-${parsedRange.end}/${size}`
    }
    if (buffer !== null) {
      return new Response(buffer, {
        status: parsedRange ? 206 : 200,
        headers,
      })
    }
    if (req.signal?.aborted) {
      await obj.body?.cancel?.().catch(() => {})
      return new Response(null, { status: 499 })
    }
    const body = obj.body ? createAbortableStream(obj.body, req.signal) : null
    return new Response(body, {
      status: parsedRange ? 206 : 200,
      headers,
    })
  } catch (err) {
    if (req.signal?.aborted) {
      return new Response(null, { status: 499 })
    }
    log.error("attachment_route_failure", {
      route: "channels/[id]/attachments/[attachmentId]",
      actorKind: ctx.actor.kind,
      userId,
      cause: err instanceof Error ? err.stack ?? err.message : String(err),
    })
    return NextResponse.json({ error: "internal error", code: "internal" }, { status: 500 })
  }
}))
