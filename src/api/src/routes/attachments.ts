import { queries, withD1Retry } from "@alook/shared/db"
import { createLogger } from "@alook/shared/logger"
import {
  fetchR2MediaObject,
  normalizeMediaContentType,
  resolveMediaContentType,
  SAFE_THUMBNAIL_MEDIA_EDGE_TYPES,
  type ParsedMediaByteRange,
} from "@alook/shared/media-edge"
import { Hono } from "hono"
import { apiError } from "../middleware/api-error"
import { requireCommunityActor } from "../middleware/auth"
import { handleRouteInternalError } from "../middleware/error-handler"
import { apiErrorResponse } from "../services/api-error"
import {
  API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
  API_BUFFERED_ATTACHMENT_MAX_BYTES,
  authorizeAttachment,
  authorizeAttachmentRead,
  createAbortableStream,
  isInlineAttachmentContentType,
  isStoredMediaAttachment,
} from "../services/attachment-media"
import { ATTACHMENT_REUPLOAD_HINT } from "../services/attachment-upload"
import { contentDisposition, encodeRfc5987 } from "@alook/shared/content-disposition"
import { getPrimaryDb } from "../services/db"
import {
  mintHtmlPreviewTarget,
  validatePreviewableHtmlAttachment,
} from "../services/html-preview-token"
import { withR2Retry } from "../services/r2-retry"
import { checkRateLimit } from "../services/rate-limit"
import type { AppEnv } from "../types"

const downloadLog = createLogger({ service: "community-attachments-download" })
const thumbnailLog = createLogger({ service: "community-attachment-thumbnail-download" })
const abortedResponse = () => apiErrorResponse(499, "request_aborted", "request aborted")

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
      return apiError(c, 404, "attachment_not_found", "attachment not found")
    }

    const isHead = c.req.method === "HEAD"
    const actor = c.get("actor")!
    const signal = c.req.raw.signal
    if (c.req.query("preview") === "html") {
      return apiError(c, 404, "attachment_not_found", "attachment not found")
    }
    const isExternalSend = c.req.query("purpose") === "external_send"
    const cacheControl = isExternalSend ? "private, no-store" : API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE
    try {
      let row
      if (isExternalSend) {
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
          return apiError(c, 404, "attachment_not_found", "attachment not found")
        }
        row = authz.row
      }
      if (signal?.aborted) {
        return abortedResponse()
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
        return apiErrorResponse(
          416,
          "range_not_satisfiable",
          "Requested range not satisfiable",
          undefined,
          { "Accept-Ranges": "bytes", "Content-Range": `bytes */${loaded.totalSize}` },
        )
      }
      if (loaded.kind === "not-modified") {
        const headers: Record<string, string> = {
          "Cache-Control": cacheControl,
          "X-Content-Type-Options": "nosniff",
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
        return abortedResponse()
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
          return abortedResponse()
        }
        return new Response(objStream ? createAbortableStream(objStream, signal) : null, { status, headers })
      }

      if (actor.kind === "bot") {
        const headers: Record<string, string> = {
          "Content-Type": contentType,
          "Cache-Control": cacheControl,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox; default-src 'none'",
          "X-Alook-Filename": encodeRfc5987(row.filename),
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
        return abortedResponse()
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
      return apiError(c, 404, "attachment_not_found", "attachment not found")
    }

    const isHead = c.req.method === "HEAD"
    const actor = c.get("actor")!
    const signal = c.req.raw.signal
    try {
      const authz = await authorizeAttachmentRead(actor, c.env.DB, attachmentId)
      if (!authz.ok || authz.row.thumbnailR2Key === null) {
        return apiError(c, 404, "attachment_not_found", "attachment not found")
      }
      if (signal?.aborted) {
        return abortedResponse()
      }

      const thumbnailR2Key = authz.row.thumbnailR2Key
      const fetched = await withR2Retry<ThumbnailLoadResult>(
        async () => {
          const result = await fetchR2MediaObject(c.env.COMMUNITY_MEDIA, thumbnailR2Key, {
            isHead,
            ifNoneMatch: c.req.header("if-none-match") ?? null,
          })
          if (result.kind === "missing" || result.kind === "range-invalid") return { kind: "missing" }
          if (result.kind === "not-modified") return { kind: "not-modified", etag: result.etag }
          const body = "body" in result.obj ? result.obj.body : null
          if (signal?.aborted) {
            if (!isHead && body) await body.cancel().catch(() => undefined)
            return { kind: "aborted" }
          }
          const contentType = result.obj.httpMetadata?.contentType ?? null
          if (isHead || !("arrayBuffer" in result.obj)) {
            return { kind: "body", buffer: null, etag: result.etag, contentType }
          }
          const buffer = await result.obj.arrayBuffer()
          return { kind: "body", buffer, etag: result.etag, contentType }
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
        return abortedResponse()
      }

      const normalizedThumbType = normalizeMediaContentType(fetched.contentType)
      const safeThumbContentType = SAFE_THUMBNAIL_MEDIA_EDGE_TYPES.has(normalizedThumbType)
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
        return abortedResponse()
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
        return apiError(c, 403, "human_only_endpoint", "forbidden")
      }
      const channelId = c.req.param("id")
      const attachmentId = c.req.param("attachmentId")
      if (!channelId || !attachmentId) {
        return apiError(c, 404, "attachment_not_found", "attachment not found")
      }
      const rate = await checkRateLimit(c.env, "community:pageOpen", actor.userId)
      if (!rate.allowed) {
        return apiError(c, 429, "rate_limited", "Too many preview requests", undefined, {
          "Retry-After": String(rate.retryAfterSec),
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
          return apiError(c, 404, "attachment_not_found", "attachment not found")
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
