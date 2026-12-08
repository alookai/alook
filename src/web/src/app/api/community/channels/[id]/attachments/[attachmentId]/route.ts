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
import { isHtmlPreviewFile, MAX_HTML_PREVIEW_BYTES } from "@/lib/community/media/html-preview-policy"
import { HTML_PREVIEW_CSP, HtmlPreviewValidationError, prepareHtmlPreview, readHtmlPreview } from "@/lib/community/media/html-attachment-preview"
import { withR2Retry } from "@/lib/community/media/r2-retry"

const log = createLogger({ service: "community-attachments-download" })

type ParsedByteRange = { offset: number; length: number; end: number }

function parseByteRange(value: string, size: number): ParsedByteRange | null {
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
export const GET = withPrivateMediaCache(withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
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

    if (ctx.actor.kind === "human" && req.nextUrl.searchParams.get("preview") === "html") {
      if (!isHtmlPreviewFile(row.filename, row.contentType)) {
        return NextResponse.json({ error: "HTML preview unavailable" }, { status: 415 })
      }
      if (row.size !== null && row.size > MAX_HTML_PREVIEW_BYTES) {
        return NextResponse.json({ error: "HTML exceeds the preview limit" }, { status: 422 })
      }
      const object = await withR2Retry(() => ctx.env.COMMUNITY_MEDIA.get(row.r2Key), { op: "get" })
      if (!object) return NextResponse.json({ error: "attachment storage unavailable" }, { status: 502 })
      try {
        const html = prepareHtmlPreview(await readHtmlPreview(object.body, req.signal))
        return new Response(html, { headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition": contentDisposition("inline", row.filename),
          "Content-Security-Policy": HTML_PREVIEW_CSP,
          "Cache-Control": ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        } })
      } catch (error) {
        if (error instanceof HtmlPreviewValidationError) {
          return NextResponse.json({ error: error.message }, { status: 422 })
        }
        throw error
      }
    }

    const storedPresentation = resolveAttachmentPresentation(row.filename, row.contentType)
    const isStoredMedia = storedPresentation.category === "audio" || storedPresentation.category === "video"
    const requestedRange = ctx.actor.kind === "human" && isStoredMedia
      ? req.headers.get("range")
      : null
    let knownSize = row.size
    if (requestedRange && (!Number.isSafeInteger(knownSize) || (knownSize ?? -1) < 0)) {
      const metadata = await withR2Retry(() => ctx.env.COMMUNITY_MEDIA.head(row.r2Key), { op: "head" })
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

    const obj = await withR2Retry(
      () => parsedRange
        ? ctx.env.COMMUNITY_MEDIA.get(row.r2Key, {
            range: { offset: parsedRange.offset, length: parsedRange.length },
          })
        : ctx.env.COMMUNITY_MEDIA.get(row.r2Key),
      { op: "get" },
    )
    if (!obj) {
      // Row exists but R2 has no object — infra fault, distinct from the
      // enumeration-safe 404 above.
      return NextResponse.json({ error: "attachment storage unavailable" }, { status: 502 })
    }

    const storedContentType = row.contentType || obj.httpMetadata?.contentType || "application/octet-stream"
    const contentType = resolveMediaContentType(row.filename, storedContentType) ?? storedContentType

    if (ctx.actor.kind === "bot") {
      // Bot arm — raw body + X-Alook-Filename. Buffer inside the try/catch so an
      // R2 stream mid-read error surfaces as a structured 500 rather than a
      // truncated 200 the daemon-side helper can't parse. The daemon
      // `callDownload` buffers via arrayBuffer (attachments cap at 25 MB), so
      // no streaming behavior is lost.
      const size = row.size ?? obj.size
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Alook-Filename": encodeRfc5987(row.filename),
      }
      if (typeof size === "number") headers["Content-Length"] = String(size)
      const buffer = await obj.arrayBuffer()
      return new Response(buffer, { headers })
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
    return new Response(obj.body, {
      status: parsedRange ? 206 : 200,
      headers,
    })
  } catch (err) {
    log.error("attachment_route_failure", {
      route: "channels/[id]/attachments/[attachmentId]",
      actorKind: ctx.actor.kind,
      userId,
      cause: err instanceof Error ? err.stack ?? err.message : String(err),
    })
    return NextResponse.json({ error: "internal error", code: "internal" }, { status: 500 })
  }
}))
