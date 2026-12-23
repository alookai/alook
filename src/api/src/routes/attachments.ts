import { queries, withD1Retry } from "@alook/shared/db"
import { createLogger } from "@alook/shared/logger"
import { Hono } from "hono"
import { requireCommunityActor } from "../middleware/auth"
import {
  API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
  API_BUFFERED_ATTACHMENT_MAX_BYTES,
  authorizeAttachment,
  createAbortableStream,
  isInlineAttachmentContentType,
  isStoredMediaAttachment,
  parseByteRange,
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
  | { kind: "not-modified"; etag: string | null }
  | { kind: "aborted" }
  | { kind: "body"; obj: R2ObjectBody; buffer: ArrayBuffer | null; etag: string | null }

type ThumbnailLoadResult =
  | { kind: "missing" }
  | { kind: "not-modified"; etag: string | null }
  | { kind: "aborted" }
  | { kind: "body"; buffer: ArrayBuffer | null; etag: string | null; contentType: string | null }

export const attachmentsRoutes = new Hono<AppEnv>()
  .get(
    "/:id/attachments/:attachmentId",
    requireCommunityActor({ allowWorkThreadMachine: true }),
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
      const db = getPrimaryDb(c.env.DB)
      let row
      if (c.req.query("purpose") === "external_send") {
        if (actor.kind !== "bot") {
          return c.json(
            { error: "forbidden: bot actor required", code: "BOT_ACTOR_REQUIRED" },
            403,
          )
        }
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
      } else if (actor.kind === "work_thread_machine") {
        const channelId = c.req.param("id")
        if (!channelId || channelId !== actor.workThreadId) {
          return c.json({ error: "attachment not found" }, 404)
        }
        const authz = await authorizeAttachment(actor, db, attachmentId, {
          channelId: actor.workThreadId,
          ownUploadScope: "work_thread",
          excludeRemoteClone: true,
        })
        if (!authz.ok || authz.row.uploadScope === "remote_clone") {
          return c.json({ error: "attachment not found" }, 404)
        }
        row = authz.row
      } else {
        const authz = await authorizeAttachment(actor, db, attachmentId)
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

      let knownSize = row.size
      if (requestedRange && (!Number.isSafeInteger(knownSize) || (knownSize ?? -1) < 0)) {
        const metadata = await withR2Retry(() => c.env.COMMUNITY_MEDIA.head(row.r2Key), {
          op: "head",
          retryNetworkLoss: true,
          signal,
        })
        if (!metadata) {
          return c.json({ error: "attachment storage unavailable" }, 502)
        }
        knownSize = metadata.size
      }

      const parsedRange =
        requestedRange && knownSize !== null ? parseByteRange(requestedRange, knownSize) : null
      if (requestedRange && !parsedRange) {
        return new Response(null, {
          status: 416,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes */${knownSize ?? 0}`,
          },
        })
      }

      if (signal?.aborted) {
        return new Response(null, { status: 499 })
      }

      const loaded = await withR2Retry<AttachmentLoadResult>(
        async () => {
          let obj: R2ObjectBody | null
          let etag: string | null = null
          if (parsedRange) {
            obj = await c.env.COMMUNITY_MEDIA.get(row.r2Key, {
              range: { offset: parsedRange.offset, length: parsedRange.length },
            })
            etag = obj?.httpEtag ?? null
          } else {
            const conditional = await getConditionalR2Object(
              c.env.COMMUNITY_MEDIA,
              row.r2Key,
              c.req.raw.headers,
              { maxRetries: 0, signal },
            )
            if (conditional.kind === "missing") return { kind: "missing" }
            if (conditional.kind === "not-modified") {
              return { kind: "not-modified", etag: conditional.etag }
            }
            obj = conditional.object
            etag = conditional.etag
          }

          if (!obj) return { kind: "missing" }
          if (signal?.aborted) {
            await obj.body?.cancel?.().catch(() => undefined)
            return { kind: "aborted" }
          }
          if (isHead) {
            await obj.body?.cancel?.().catch(() => undefined)
            return { kind: "body", obj, buffer: null, etag }
          }
          const expectedLength = parsedRange?.length ?? knownSize ?? row.size ?? obj.size
          const shouldBuffer =
            typeof expectedLength === "number"
            && expectedLength <= API_BUFFERED_ATTACHMENT_MAX_BYTES
          if (shouldBuffer) {
            const buffer = await obj.arrayBuffer()
            return { kind: "body", obj, buffer, etag }
          }
          return { kind: "body", obj, buffer: null, etag }
        },
        { op: "get", retryNetworkLoss: true, signal },
      )

      if (loaded.kind === "missing") {
        return c.json({ error: "attachment storage unavailable" }, 502)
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
        if (loaded.kind === "body" && loaded.buffer === null) {
          await loaded.obj.body?.cancel?.().catch(() => undefined)
        }
        return new Response(null, { status: 499 })
      }

      const { obj, buffer, etag } = loaded
      const storedContentType =
        row.contentType || obj.httpMetadata?.contentType || "application/octet-stream"
      const contentType = resolveMediaContentType(row.filename, storedContentType) ?? storedContentType

      if (actor.kind === "bot" || actor.kind === "work_thread_machine") {
        const size = row.size ?? obj.size
        const headers: Record<string, string> = {
          "Content-Type": contentType,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox; default-src 'none'",
          "X-Alook-Filename": encodeRfc5987(row.filename),
        }
        if (row.displayMode === "sticker") {
          headers["Cache-Control"] = API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE
        }
        if (typeof size === "number") headers["Content-Length"] = String(size)
        if (etag) headers.ETag = etag
        if (isHead) {
          return new Response(null, { headers })
        }
        if (buffer !== null) {
          return new Response(buffer, { headers })
        }
        if (signal?.aborted) {
          await obj.body?.cancel?.().catch(() => undefined)
          return new Response(null, { status: 499 })
        }
        const body = obj.body ? createAbortableStream(obj.body, signal) : null
        return new Response(body, { headers })
      }

      const isImage = isInlineAttachmentContentType(contentType)
      const isMedia = contentType.startsWith("audio/") || contentType.startsWith("video/")
      const size = knownSize ?? row.size ?? obj.size
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'; media-src 'self'; img-src 'self'",
        "Content-Disposition":
          isImage || isMedia ? "inline" : contentDisposition("attachment", row.filename),
        "Cache-Control": API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
        "Content-Length": String(parsedRange?.length ?? size),
      }
      if (isMedia) headers["Accept-Ranges"] = "bytes"
      if (parsedRange) {
        headers["Content-Range"] = `bytes ${parsedRange.offset}-${parsedRange.end}/${size}`
      } else if (etag) {
        headers.ETag = etag
      }

      if (isHead) {
        return new Response(null, {
          status: parsedRange ? 206 : 200,
          headers,
        })
      }
      if (buffer !== null) {
        return new Response(buffer, {
          status: parsedRange ? 206 : 200,
          headers,
        })
      }
      if (signal?.aborted) {
        await obj.body?.cancel?.().catch(() => undefined)
        return new Response(null, { status: 499 })
      }
      const body = obj.body ? createAbortableStream(obj.body, signal) : null
      return new Response(body, {
        status: parsedRange ? 206 : 200,
        headers,
      })
    } catch (err) {
      if (signal?.aborted) {
        return new Response(null, { status: 499 })
      }
      downloadLog.error("attachment_route_failure", {
        route: "channels/[id]/attachments/[attachmentId]",
        actorKind: actor.kind,
        userId: actor.userId,
        cause: err instanceof Error ? err.stack ?? err.message : String(err),
      })
      return c.json({ error: "internal error", code: "internal" }, 500)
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
      const authz = await authorizeAttachment(actor, getPrimaryDb(c.env.DB), attachmentId)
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
      thumbnailLog.error("attachment_thumbnail_route_failure", {
        route: "channels/[id]/attachments/[attachmentId]/thumbnail",
        actorKind: actor.kind,
        userId: actor.userId,
        cause: err instanceof Error ? err.stack ?? err.message : String(err),
      })
      return c.json({ error: "internal error", code: "internal" }, 500)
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
        downloadLog.error("attachment_preview_token_failure", {
          route: "channels/[id]/attachments/[attachmentId]/preview-token",
          actorKind: actor.kind,
          userId: actor.userId,
          cause: err instanceof Error ? err.stack ?? err.message : String(err),
        })
        return c.json({ error: "internal error", code: "internal" }, 500)
      }
    },
  )
