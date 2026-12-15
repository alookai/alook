import { createHash } from "node:crypto"
import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  createLogger,
  isThread,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENT_THUMBNAIL_EDGE_PX,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_MEME_SIZE_BYTES,
  parseJpegDimensions,
  PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES,
  sniffMemeThumbnailImage,
  sniffStickerImage,
  type AttachmentDisplayMode,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { isInlineAttachmentContentType } from "./attachment-media"
import { requireChildSurface, requireMessageBearingSurface } from "./channel-write-guard"
import { requireMessageSurfaceCommunicationAccess } from "./permissions"
import { withR2Retry } from "./r2-retry"
import { ApiUploadTooLargeError, readUploadFormDataWithMeta } from "./server-icon-upload"

const log = createLogger({ service: "api-community-attachment-upload" })

export type ApiAttachmentUploadResult =
  | {
      ok: true
      r2Key: string
      thumbnailR2Key: string | null
      filename: string
      contentType: string
      size: number
      width?: number
      height?: number
      displayMode?: AttachmentDisplayMode
    }
  | { ok: false; status: 400 | 413; error: string }

interface ParsedUpload {
  file: File
  thumbnail?: File
  width?: number
  height?: number
  displayMode?: AttachmentDisplayMode
}

function isFileLike(value: string | File | null): value is File {
  return (
    value !== null
    && typeof value !== "string"
    && typeof value.name === "string"
    && typeof value.type === "string"
    && typeof value.size === "number"
    && typeof value.arrayBuffer === "function"
  )
}

function parseDimension(raw: string | File | null): number | undefined {
  if (typeof raw !== "string") return undefined
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : undefined
}



async function readUploadFile(
  req: Request,
): Promise<ParsedUpload | { ok: false; status: 400 | 413; error: string }> {
  let formData: FormData
  let rawBytes = 0
  try {
    const parsedBody = await readUploadFormDataWithMeta(req)
    formData = parsedBody.formData
    rawBytes = parsedBody.rawBytes
  } catch (error) {
    if (error instanceof ApiUploadTooLargeError) {
      return { ok: false, status: 413, error: "upload request too large" }
    }
    log.warn("attachment_multipart_parse_failed", {
      contentType: req.headers.get("content-type"),
      contentLength: req.headers.get("content-length"),
      cause: error instanceof Error ? error.message : String(error),
    })
    return {
      ok: false,
      status: 400,
      error: "could not read uploaded file — try saving it locally and uploading again",
    }
  }
  const fields = new Set<string>()
  for (const key of formData.keys()) {
    if (!["file", "thumbnail", "width", "height", "displayMode"].includes(key) || fields.has(key)) {
      return { ok: false, status: 400, error: "unexpected or repeated upload field" }
    }
    fields.add(key)
  }
  const file = formData.get("file")
  if (!isFileLike(file)) return { ok: false, status: 400, error: "no file provided" }
  const thumbnailEntry = formData.get("thumbnail")
  if (thumbnailEntry !== null && !isFileLike(thumbnailEntry)) {
    return { ok: false, status: 400, error: "invalid thumbnail" }
  }
  const rawDisplayMode = formData.get("displayMode")
  let displayMode: AttachmentDisplayMode | undefined
  if (rawDisplayMode !== null) {
    if (rawDisplayMode !== ATTACHMENT_DISPLAY_MODE_STICKER) {
      return { ok: false, status: 400, error: "invalid displayMode" }
    }
    displayMode = ATTACHMENT_DISPLAY_MODE_STICKER
  }
  const payloadBytes = file.size + (isFileLike(thumbnailEntry) ? thumbnailEntry.size : 0)
  if (rawBytes > payloadBytes + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES) {
    return { ok: false, status: 400, error: "multipart overhead too large" }
  }
  return {
    file,
    ...(isFileLike(thumbnailEntry) ? { thumbnail: thumbnailEntry } : {}),
    width: parseDimension(formData.get("width")),
    height: parseDimension(formData.get("height")),
    ...(displayMode ? { displayMode } : {}),
  }
}

async function putAttachmentContent(
  bucket: R2Bucket,
  file: File,
  prefix: string,
  contentType?: string,
): Promise<string> {
  const hash = createHash("sha256")
  const reader = file.stream().getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      hash.update(value)
    }
  } finally {
    reader.releaseLock()
  }
  const digest = hash.digest("hex")
  const key = `${prefix}/sha256/${digest}`
  const stored =
    (await withR2Retry(
      () =>
        bucket.put(key, file, {
          onlyIf: { etagDoesNotMatch: "*" },
          sha256: digest,
          ...(contentType ? { httpMetadata: { contentType } } : {}),
        }),
      { op: "put" },
    ))
    ?? (await withR2Retry(() => bucket.head(key), { op: "head" }))
  if (
    !stored
    || stored.size !== file.size
    || !stored.checksums.sha256
    || Buffer.from(stored.checksums.sha256).toString("hex") !== digest
  ) {
    throw new Error("attachment content verification failed")
  }
  return key
}

export async function handleAttachmentUpload(
  req: Request,
  bucket: R2Bucket,
): Promise<ApiAttachmentUploadResult> {
  const parsed = await readUploadFile(req)
  if ("ok" in parsed && parsed.ok === false) return parsed
  const { file, thumbnail, displayMode } = parsed as ParsedUpload
  let { width, height } = parsed as ParsedUpload

  const maxSizeBytes =
    displayMode === ATTACHMENT_DISPLAY_MODE_STICKER ? MAX_MEME_SIZE_BYTES : MAX_ATTACHMENT_SIZE_BYTES
  if (file.size > maxSizeBytes) {
    return {
      ok: false,
      status: 413,
      error: `file too large (max ${Math.floor(maxSizeBytes / 1024 / 1024)}MB)`,
    }
  }

  let contentType = file.type || "application/octet-stream"
  if (displayMode === ATTACHMENT_DISPLAY_MODE_STICKER) {
    const fileBytes = new Uint8Array(await file.arrayBuffer())
    if (fileBytes.byteLength > MAX_MEME_SIZE_BYTES) {
      return { ok: false, status: 413, error: "file too large (max 2MB)" }
    }
    const sniffed = sniffStickerImage(fileBytes)
    if (!sniffed) {
      return {
        ok: false,
        status: 400,
        error: "sticker must be a valid webp, gif, png, or jpeg image",
      }
    }
    contentType = sniffed.contentType
    width = sniffed.width
    height = sniffed.height
  }

  const thumbnailRequired =
    displayMode !== ATTACHMENT_DISPLAY_MODE_STICKER
    && isInlineAttachmentContentType(contentType)
    && (file.size > MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES
      || (width !== undefined && width > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX)
      || (height !== undefined && height > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX))

  if (thumbnailRequired && !thumbnail) {
    return { ok: false, status: 400, error: "thumbnail required" }
  }

  let thumbnailContentType: string | undefined
  if (thumbnail) {
    if (!isInlineAttachmentContentType(contentType)) {
      return { ok: false, status: 400, error: "thumbnail requires a supported raster image" }
    }
    if (thumbnail.size > MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES) {
      return { ok: false, status: 400, error: "thumbnail too large" }
    }
    const signature = new Uint8Array(await thumbnail.arrayBuffer())
    if (displayMode === ATTACHMENT_DISPLAY_MODE_STICKER) {
      const thumbSniffed = sniffMemeThumbnailImage(signature)
      if (!thumbSniffed) {
        return {
          ok: false,
          status: 400,
          error: "invalid thumbnail (allowed static jpeg, png, or webp)",
        }
      }
      if (Math.max(thumbSniffed.width, thumbSniffed.height) > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX) {
        return { ok: false, status: 400, error: "thumbnail dimensions too large" }
      }
      thumbnailContentType = thumbSniffed.contentType
    } else {
      if (thumbnail.type !== "image/jpeg") {
        return { ok: false, status: 400, error: "thumbnail must be image/jpeg" }
      }
      const dimensions = parseJpegDimensions(signature)
      if (!dimensions) {
        return { ok: false, status: 400, error: "invalid jpeg thumbnail" }
      }
      if (Math.max(dimensions.width, dimensions.height) > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX) {
        return { ok: false, status: 400, error: "thumbnail dimensions too large" }
      }
      thumbnailContentType = "image/jpeg"
    }
  }

  let key: string
  let thumbnailR2Key: string | null = null
  if (thumbnail) {
    const [mainResult, thumbResult] = await Promise.allSettled([
      putAttachmentContent(bucket, file, "attachments", contentType),
      putAttachmentContent(bucket, thumbnail, "attachment-thumbnails", thumbnailContentType),
    ])
    if (mainResult.status === "rejected") throw mainResult.reason
    if (thumbResult.status === "rejected") throw thumbResult.reason
    key = mainResult.value
    thumbnailR2Key = thumbResult.value
  } else {
    key = await putAttachmentContent(bucket, file, "attachments", contentType)
  }

  return {
    ok: true,
    r2Key: key,
    thumbnailR2Key,
    filename: file.name,
    contentType,
    size: file.size,
    width,
    height,
    ...(displayMode ? { displayMode } : {}),
  }
}

export async function runHumanAttachmentUpload(
  req: Request,
  deps: {
    db: Database
    bucket: R2Bucket
    userId: string
    channelId: string
    rateLimitPromise?: Promise<{ allowed: true } | { allowed: false; retryAfterSec: number }>
  },
): Promise<Response> {
  if (!deps.channelId) {
    if (deps.rateLimitPromise) {
      const rate = await deps.rateLimitPromise
      if (!rate.allowed) {
        return Response.json(
          { error: "Upload limit reached. Try again shortly." },
          { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } },
        )
      }
    }
    return Response.json({ error: "missing channel id" }, { status: 400 })
  }

  const [rateSettled, authSettled] = await Promise.allSettled([
    deps.rateLimitPromise ?? Promise.resolve({ allowed: true as const }),
    requireMessageSurfaceCommunicationAccess(deps.db, deps.channelId, deps.userId),
  ])
  if (rateSettled.status === "rejected") throw rateSettled.reason
  if (!rateSettled.value.allowed) {
    return Response.json(
      { error: "Upload limit reached. Try again shortly." },
      { status: 429, headers: { "Retry-After": String(rateSettled.value.retryAfterSec) } },
    )
  }
  if (authSettled.status === "rejected") throw authSettled.reason
  const auth = authSettled.value
  if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status })

  if (auth.value.surface !== "dm") {
    const channelType = auth.value.channel.type
    const surface = isThread(channelType)
      ? requireChildSurface(channelType)
      : requireMessageBearingSurface(channelType)
    if (!surface.ok) return Response.json({ error: surface.error }, { status: surface.status })
  }

  try {
    const result = await handleAttachmentUpload(req, deps.bucket)
    if (!result.ok) return Response.json({ error: result.error }, { status: result.status })
    const row = await queries.communityAttachment.createAttachment(deps.db, {
      uploaderId: deps.userId,
      r2Key: result.r2Key,
      thumbnailR2Key: result.thumbnailR2Key,
      filename: result.filename,
      contentType: result.contentType,
      size: result.size,
      width: result.width,
      height: result.height,
      ...(result.displayMode ? { displayMode: result.displayMode } : {}),
    })

    return Response.json({
      id: row.id,
      filename: row.filename,
      contentType: result.contentType,
      size: result.size,
      hasThumbnail: result.thumbnailR2Key !== null,
      ...(result.width !== undefined ? { width: result.width } : {}),
      ...(result.height !== undefined ? { height: result.height } : {}),
      ...(result.displayMode ? { displayMode: result.displayMode } : {}),
    })
  } catch (err) {
    log.error("attachment_upload_failure", {
      route: "channels/[id]/attachments",
      userId: deps.userId,
      cause: err instanceof Error ? err.stack ?? err.message : String(err),
    })
    return Response.json({ error: "internal error" }, { status: 500 })
  }
}
