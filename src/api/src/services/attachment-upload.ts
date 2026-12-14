import { createHash } from "node:crypto"
import { createLogger, isThread, MAX_ATTACHMENT_SIZE_BYTES, MAX_ATTACHMENT_THUMBNAIL_EDGE_PX, MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES, PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES } from "@alook/shared"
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
    }
  | { ok: false; status: 400 | 413; error: string }

interface ParsedUpload {
  file: File
  thumbnail?: File
  width?: number
  height?: number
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

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
])

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  let dimensions: { width: number; height: number } | null = null
  let frameComponentIds: Set<number> | null = null
  let sawScan = false

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === undefined || marker === 0x00 || marker === 0xd8) return null
    if (marker === 0xd9) {
      return sawScan && dimensions && offset === bytes.length ? dimensions : null
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return null
    if (offset + 1 >= bytes.length) return null
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!
    if (length < 2 || offset + length > bytes.length) return null

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (dimensions || length < 11) return null
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!
      const componentCount = bytes[offset + 7]!
      if (
        width === 0
        || height === 0
        || componentCount === 0
        || componentCount > 4
        || length !== 8 + 3 * componentCount
      ) {
        return null
      }

      frameComponentIds = new Set<number>()
      for (let index = 0; index < componentCount; index++) {
        const componentOffset = offset + 8 + index * 3
        const id = bytes[componentOffset]!
        const sampling = bytes[componentOffset + 1]!
        if (frameComponentIds.has(id) || sampling === 0) return null
        frameComponentIds.add(id)
      }
      dimensions = { width, height }
    }

    if (marker === 0xda) {
      if (!dimensions || !frameComponentIds || length < 8) return null
      const scanComponentCount = bytes[offset + 2]!
      if (
        scanComponentCount === 0
        || scanComponentCount > frameComponentIds.size
        || length !== 6 + 2 * scanComponentCount
      ) {
        return null
      }

      const scanComponentIds = new Set<number>()
      for (let index = 0; index < scanComponentCount; index++) {
        const id = bytes[offset + 3 + index * 2]!
        if (!frameComponentIds.has(id) || scanComponentIds.has(id)) return null
        scanComponentIds.add(id)
      }

      offset += length
      let sawEntropyData = false
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          sawEntropyData = true
          offset++
          continue
        }

        const markerOffset = offset
        while (bytes[offset] === 0xff) offset++
        const scanMarker = bytes[offset]
        if (scanMarker === undefined) return null
        if (scanMarker === 0x00) {
          sawEntropyData = true
          offset++
          continue
        }
        if (scanMarker >= 0xd0 && scanMarker <= 0xd7) {
          offset++
          continue
        }
        if (!sawEntropyData) return null

        sawScan = true
        offset = markerOffset
        break
      }
      if (!sawScan) return null
      continue
    }

    offset += length
  }
  return null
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
    if (!["file", "thumbnail", "width", "height"].includes(key) || fields.has(key)) {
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
  const payloadBytes = file.size + (isFileLike(thumbnailEntry) ? thumbnailEntry.size : 0)
  if (rawBytes > payloadBytes + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES) {
    return { ok: false, status: 400, error: "multipart overhead too large" }
  }
  return {
    file,
    ...(isFileLike(thumbnailEntry) ? { thumbnail: thumbnailEntry } : {}),
    width: parseDimension(formData.get("width")),
    height: parseDimension(formData.get("height")),
  }
}

async function putAttachmentContent(
  bucket: R2Bucket,
  file: File,
  prefix: string,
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
  const { file, thumbnail, width, height } = parsed as ParsedUpload

  if (file.size > MAX_ATTACHMENT_SIZE_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `file too large (max ${Math.floor(MAX_ATTACHMENT_SIZE_BYTES / 1024 / 1024)}MB)`,
    }
  }
  const contentType = file.type || "application/octet-stream"
  const thumbnailRequired =
    isInlineAttachmentContentType(contentType)
    && (file.size > MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES
      || (width !== undefined && width > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX)
      || (height !== undefined && height > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX))

  if (thumbnailRequired && !thumbnail) {
    return { ok: false, status: 400, error: "thumbnail required" }
  }

  if (thumbnail) {
    if (!isInlineAttachmentContentType(contentType)) {
      return { ok: false, status: 400, error: "thumbnail requires a supported raster image" }
    }
    if (thumbnail.type !== "image/jpeg") {
      return { ok: false, status: 400, error: "thumbnail must be image/jpeg" }
    }
    if (thumbnail.size > MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES) {
      return { ok: false, status: 400, error: "thumbnail too large" }
    }
    const signature = new Uint8Array(await thumbnail.arrayBuffer())
    const dimensions = jpegDimensions(signature)
    if (!dimensions) {
      return { ok: false, status: 400, error: "invalid jpeg thumbnail" }
    }
    if (Math.max(dimensions.width, dimensions.height) > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX) {
      return { ok: false, status: 400, error: "thumbnail dimensions too large" }
    }
  }

  let key: string
  let thumbnailR2Key: string | null = null
  if (thumbnail) {
    const [mainResult, thumbResult] = await Promise.allSettled([
      putAttachmentContent(bucket, file, "attachments"),
      putAttachmentContent(bucket, thumbnail, "attachment-thumbnails"),
    ])
    if (mainResult.status === "rejected") throw mainResult.reason
    if (thumbResult.status === "rejected") throw thumbResult.reason
    key = mainResult.value
    thumbnailR2Key = thumbResult.value
  } else {
    key = await putAttachmentContent(bucket, file, "attachments")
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
    })

    return Response.json({
      id: row.id,
      filename: row.filename,
      contentType: result.contentType,
      size: result.size,
      hasThumbnail: result.thumbnailR2Key !== null,
      ...(result.width !== undefined ? { width: result.width } : {}),
      ...(result.height !== undefined ? { height: result.height } : {}),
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
