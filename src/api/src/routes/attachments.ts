import { queries, withD1Retry } from "@alook/shared/db"
import { createLogger } from "@alook/shared/logger"
import { fetchR2MediaObject, type ParsedMediaByteRange } from "@alook/shared/media-edge"
import { Hono } from "hono"
import { requireCommunityActor } from "../middleware/auth"
import { handleRouteInternalError } from "../middleware/error-handler"
import {
  API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
  API_BUFFERED_ATTACHMENT_MAX_BYTES,
  authorizeAttachment,
  authorizeAttachmentRead,
  createAbortableStream,
  isInlineAttachmentContentType,
  isStoredMediaAttachment,
  resolveMediaContentType,
} from "../services/attachment-media"
import { ATTACHMENT_REUPLOAD_HINT } from "../services/attachment-upload"
import { contentDisposition, encodeRfc5987 } from "@alook/shared/content-disposition"
import { getPrimaryDb } from "../services/db"
import {
  mintHtmlPreviewTarget,
  validatePreviewableHtmlAttachment,
} from "../services/html-preview-token"
import { getConditionalR2Object } from "../services/r2-conditional-media"
import { withR2Retry } from "../services/r2-retry"
import { checkRateLimit } from "../services/rate-limit"
import type { AppEnv } from "../types"
import { rateLimitExceededResponse } from "./route-helpers"

const downloadLog = createLogger({ service: "community-attachments-download" })
const thumbnailLog = createLogger({ service: "community-attachment-thumbnail-download" })
const ALLOWED_THUMBNAIL_CONTENT_TYPES = new Set(["image/jpeg", "image/png", "image/webp"])

type AttachmentLoadResult =
  | { kind: "missing" }
  | { kind: "range-invalid"; totalSize: number }
  | { kind: "not-modified"; etag: string | null }
  | { kind: "aborted" }
  | {
      kind: "body"
      obj: R2Object | R2ObjectBody
      buffer: ArrayBuffer | null
      etag: string | null
      activeRange: ParsedMediaByteRange | null
      totalSize: number
    }

type ThumbnailLoadResult =
  | { kind: "missing" }
  | { kind: "not-modified"; etag: string | null }
  | { kind: "aborted" }
  | { kind: "body"; buffer: ArrayBuffer | null; etag: string | null; contentType: string | null }

export const attachmentsRoutes = new Hono<AppEnv>()
  .get(
    "/:id/attachments/:attachmentId",
    requireCommunityActor(),
    async (c) => {
    const attachmentId = c.req.param("attachmentId")
    if (!attachmentId) {
      return c.json({ error: "attachment not found" }, 404)
    }

    const isHead = c.req.method === "HEAD"
    const actor = c.get("actor")!
    const signal = c.req.raw.signal
    if (c.req.query("preview") === "html") {
      return c.json({ error: "attachment not found" }, 404)
    }
    try {
      let row
      if (c.req.query("purpose") === "external_send") {
        if (actor.kind !== "bot") {
          return c.json(
            { error: "forbidden: bot actor required", code: "BOT_ACTOR_REQUIRED" },
            403,
          )
        }
        const db = getPrimaryDb(c.env.DB)
        const attachable = await withD1Retry(
          () =>
            queries.communityAttachment.getBotAttachableAttachmentById(db, attachmentId, actor.userId, {
              ownUploadScope: "bot",
            }),
          { route: "community/attachment-media:external-send" },
        )
        if (!attachable || attachable.uploadScope === "remote_clone") {
          return c.json(
            {
              error: `Attachment cannot be forwarded outward: ${attachmentId}`,
              code: "ATTACHMENT_FORWARD_FORBIDDEN",
              hint: ATTACHMENT_REUPLOAD_HINT,
            },
            403,
          )
        }
        row = attachable
      } else {
        const authz = await authorizeAttachmentRead(actor, c.env.DB, attachmentId)
        if (!authz.ok) {
          return c.json({ error: "attachment not found" }, 404)
        }
        row = authz.row
      }
      if (signal?.aborted) {
        return new Response(null, { status: 499 })
      }

      const isStoredMedia = isStoredMediaAttachment(row.filename, row.contentType)
      const requestedRange =
        actor.kind === "human" && isStoredMedia ? c.req.header("range") ?? null : null
      const loaded = await withR2Retry<AttachmentLoadResult>(
        async () => {
          const fetched = await fetchR2MediaObject(c.env.COMMUNITY_MEDIA, row.r2Key, {
            isHead,
            knownSize: row.size,
            rangeHeader: requestedRange,
            ifNoneMatch: c.req.header("if-none-match") ?? null,
            ifRange: requestedRange ? c.req.header("if-range") ?? null : null,
            preferHead: false,
          })
          if (fetched.kind !== "ok") return fetched
          const { obj, etag, activeRange, totalSize } = fetched
          const objBody = "body" in obj ? obj.body : null
          if (signal?.aborted) {
            if (!isHead && objBody) await objBody.cancel().catch(() => undefined)
            return { kind: "aborted" }
          }
          if (isHead) return { kind: "body", obj, buffer: null, etag, activeRange, totalSize }
          const expectedLength = activeRange?.length ?? totalSize
          // Never buffer 206 byte ranges into Worker RAM; stream directly from R2 for instant TTFB.
          const shouldBuffer =
            !activeRange
            && "arrayBuffer" in obj
            && expectedLength <= API_BUFFERED_ATTACHMENT_MAX_BYTES
          const buffer = shouldBuffer ? await obj.arrayBuffer() : null
          return { kind: "body", obj, buffer, etag, activeRange, totalSize }
        },
        { op: "get", retryNetworkLoss: true, signal },
      )

      if (loaded.kind === "missing") {
        return c.json({ error: "attachment storage unavailable" }, 502)
      }
      if (loaded.kind === "range-invalid") {
        return new Response(null, {
          status: 416,
          headers: { "Accept-Ranges": "bytes", "Content-Range": `bytes */${loaded.totalSize}` },
        })
      }
      if (loaded.kind === "not-modified") {
        const headers: Record<string, string> = {
          "X-Content-Type-Options": "nosniff",
        }
        if (actor.kind === "human" || row.displayMode === "sticker") {
          headers["Cache-Control"] = API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE
        }
        if (loaded.etag) {
          headers.ETag = loaded.etag
        }
        return new Response(null, { status: 304, headers })
      }
      if (loaded.kind === "aborted" || signal?.aborted) {
        if (loaded.kind === "body" && loaded.buffer === null && "body" in loaded.obj) {
          await loaded.obj.body?.cancel?.().catch(() => undefined)
        }
        return new Response(null, { status: 499 })
      }

      const { obj, buffer, etag, activeRange, totalSize } = loaded
      const objStream = "body" in obj ? obj.body : null
      const storedContentType =
        row.contentType || obj.httpMetadata?.contentType || "application/octet-stream"
      const contentType = resolveMediaContentType(row.filename, storedContentType) ?? storedContentType
      const sendMedia = async (headers: Record<string, string>, status = 200): Promise<Response> => {
        if (isHead) return new Response(null, { status, headers })
        if (buffer !== null) return new Response(buffer, { status, headers })
        if (signal?.aborted) {
          await objStream?.cancel?.().catch(() => undefined)
          return new Response(null, { status: 499 })
        }
        return new Response(objStream ? createAbortableStream(objStream, signal) : null, { status, headers })
      }

      if (actor.kind === "bot") {
        const headers: Record<string, string> = {
          "Content-Type": contentType,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox; default-src 'none'",
          "X-Alook-Filename": encodeRfc5987(row.filename),
        }
        if (row.displayMode === "sticker") {
          headers["Cache-Control"] = API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE
        }
        if (typeof totalSize === "number") headers["Content-Length"] = String(totalSize)
        if (etag) headers.ETag = etag
        return sendMedia(headers)
      }

      const isImage = isInlineAttachmentContentType(contentType)
      const isMedia = contentType.startsWith("audio/") || contentType.startsWith("video/")
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'; media-src 'self'; img-src 'self'",
        "Content-Disposition":
          isImage || isMedia ? "inline" : contentDisposition("attachment", row.filename),
        "Cache-Control": API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
        "Content-Length": String(activeRange?.length ?? totalSize),
      }
      if (isMedia) headers["Accept-Ranges"] = "bytes"
      if (activeRange) {
        headers["Content-Range"] = `bytes ${activeRange.offset}-${activeRange.end}/${totalSize}`
      }
      if (etag) {
        headers.ETag = etag
      }
      return sendMedia(headers, activeRange ? 206 : 200)
    } catch (err) {
      if (signal?.aborted) {
        return new Response(null, { status: 499 })
      }
      return handleRouteInternalError(c, downloadLog, "attachment_route_failure", {
        route: "channels/[id]/attachments/[attachmentId]",
        actorKind: actor.kind,
        userId: actor.userId,
      }, err)
    }
  })
  .get("/:id/attachments/:attachmentId/thumbnail", requireCommunityActor(), async (c) => {
    const attachmentId = c.req.param("attachmentId")
    if (!attachmentId) {
      return c.json({ error: "attachment not found" }, 404)
    }

    const isHead = c.req.method === "HEAD"
    const actor = c.get("actor")!
    const signal = c.req.raw.signal
    try {
      const authz = await authorizeAttachmentRead(actor, c.env.DB, attachmentId)
      if (!authz.ok || authz.row.thumbnailR2Key === null) {
        return c.json({ error: "attachment not found" }, 404)
      }
      if (signal?.aborted) {
        return new Response(null, { status: 499 })
      }

      const thumbnailR2Key = authz.row.thumbnailR2Key
      const fetched = await withR2Retry<ThumbnailLoadResult>(
        async () => {
          const conditional = await getConditionalR2Object(
            c.env.COMMUNITY_MEDIA,
            thumbnailR2Key,
            c.req.raw.headers,
            { maxRetries: 0, signal },
          )
          if (conditional.kind === "missing") return { kind: "missing" }
          if (conditional.kind === "not-modified") {
            return { kind: "not-modified", etag: conditional.etag }
          }
          if (signal?.aborted) {
            await conditional.object.body?.cancel?.().catch(() => undefined)
            return { kind: "aborted" }
          }
          const thumbContentType = conditional.object.httpMetadata?.contentType ?? null
          if (isHead) {
            await conditional.object.body?.cancel?.().catch(() => undefined)
            return { kind: "body", buffer: null, etag: conditional.etag, contentType: thumbContentType }
          }
          const buffer = await conditional.object.arrayBuffer()
          return { kind: "body", buffer, etag: conditional.etag, contentType: thumbContentType }
        },
        { op: "get", retryNetworkLoss: true, signal },
      )

      if (fetched.kind === "missing") {
        return c.json({ error: "attachment storage unavailable" }, 502)
      }
      if (fetched.kind === "not-modified") {
        const headers: Record<string, string> = {
          "Cache-Control": API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
          "X-Content-Type-Options": "nosniff",
        }
        if (fetched.etag) headers.ETag = fetched.etag
        return new Response(null, { status: 304, headers })
      }
      if (fetched.kind === "aborted" || signal?.aborted) {
        return new Response(null, { status: 499 })
      }

      const normalizedThumbType = fetched.contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
      const safeThumbContentType = ALLOWED_THUMBNAIL_CONTENT_TYPES.has(normalizedThumbType)
        ? normalizedThumbType
        : "image/jpeg"

      return new Response(fetched.buffer, {
        headers: {
          "Content-Type": safeThumbContentType,
          "Content-Disposition": "inline",
          "Content-Security-Policy": "sandbox; default-src 'none'",
          "Cache-Control": API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
          "X-Content-Type-Options": "nosniff",
          ...(fetched.etag ? { ETag: fetched.etag } : {}),
        },
      })
    } catch (err) {
      if (signal?.aborted) {
        return new Response(null, { status: 499 })
      }
      return handleRouteInternalError(c, thumbnailLog, "attachment_thumbnail_route_failure", {
        route: "channels/[id]/attachments/[attachmentId]/thumbnail",
        actorKind: actor.kind,
        userId: actor.userId,
      }, err)
    }
  })
  .post(
    "/:id/attachments/:attachmentId/preview-token",
    requireCommunityActor(),
    async (c) => {
      const actor = c.get("actor")!
      if (actor.kind !== "human" || actor.isBot) {
        return c.json({ error: "forbidden" }, 403)
      }
      const channelId = c.req.param("id")
      const attachmentId = c.req.param("attachmentId")
      if (!channelId || !attachmentId) {
        return c.json({ error: "attachment not found" }, 404)
      }
      const rate = await checkRateLimit(c.env, "community:pageOpen", actor.userId)
      if (!rate.allowed) {
        return rateLimitExceededResponse(rate.retryAfterSec, "Too many preview requests", {
          "Cache-Control": "private, no-store",
        })
      }
      try {
        const db = getPrimaryDb(c.env.DB)
        const authz = await authorizeAttachment(actor, db, attachmentId, {
          requireHuman: true,
          channelId,
        })
        if (!authz.ok) {
          return c.json({ error: "attachment not found" }, 404)
        }
        const invalid = validatePreviewableHtmlAttachment(authz.row)
        if (invalid) return invalid
        const minted = mintHtmlPreviewTarget(c.env, c.req.url, {
          attachmentId,
          channelId,
          userId: actor.userId,
          appVersion: c.req.query("v"),
          headers: c.req.raw.headers,
        })
        if (!minted) {
          return c.json({ error: "HTML preview unavailable" }, 503)
        }
        return Response.json(minted, {
          headers: {
            "Cache-Control": "private, no-store",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
          },
        })
      } catch (err) {
        return handleRouteInternalError(c, downloadLog, "attachment_preview_token_failure", {
          route: "channels/[id]/attachments/[attachmentId]/preview-token",
          actorKind: actor.kind,
          userId: actor.userId,
        }, err)
      }
    },
  )
