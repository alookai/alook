import { createHash } from "node:crypto"
import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  createLogger,
  MAX_ATTACHMENT_THUMBNAIL_EDGE_PX,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_MEME_SIZE_BYTES,
  MAX_USER_MEMES,
  normalizeMemeTag,
  PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES,
  sniffMemeThumbnailImage,
  sniffStickerImage,
  type CommunityMemeResource,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import type { ApiExecutionContextLike } from "./broadcast"
import {
  communityMediaCleanupErrorCategory,
  deleteCommunityMediaObjects,
  scheduleCommunityMediaCleanup,
} from "./media-cleanup"
import { attachmentThumbnailUrl, attachmentUrl, generateApiId } from "./member-dto"
import { withR2Retry } from "./r2-retry"
import { ApiUploadTooLargeError, readUploadFormDataWithMeta } from "./server-icon-upload"

const log = createLogger({ service: "api-community-memes" })

const MEME_URL_CHANNEL_PLACEHOLDER = "memes"
const MEME_MULTIPART_MAX_BYTES =
  MAX_MEME_SIZE_BYTES + MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/webp": "webp",
  "image/gif": "gif",
  "image/png": "png",
  "image/jpeg": "jpg",
}

export type MemeMutationResult =
  | { ok: true; status: 200 | 201; meme: CommunityMemeResource; deduped: boolean }
  | { ok: false; status: 400 | 404 | 409 | 413 | 502; error: string }

function buildMemeR2Key(ownerUserId: string, fileId: string): string {
  return `memes/${ownerUserId}/${fileId}`
}

function buildMemeThumbnailR2Key(ownerUserId: string, fileId: string): string {
  return `meme-thumbnails/${ownerUserId}/${fileId}`
}

export function mapUserMemeRowToDto(
  row: queries.communityMeme.UserMemeWithAttachmentRow,
): CommunityMemeResource {
  return {
    id: row.id,
    attachmentId: row.attachmentId,
    tag: row.tag,
    contentType: row.contentType ?? "application/octet-stream",
    size: row.size ?? 0,
    width: row.width ?? null,
    height: row.height ?? null,
    url: attachmentUrl(MEME_URL_CHANNEL_PLACEHOLDER, row.attachmentId),
    thumbnailUrl: row.thumbnailR2Key
      ? attachmentThumbnailUrl(MEME_URL_CHANNEL_PLACEHOLDER, row.attachmentId)
      : null,
    displayMode: ATTACHMENT_DISPLAY_MODE_STICKER,
    sourceHash: row.sourceHash,
    lastUsedAt: row.lastUsedAt ?? null,
    createdAt: row.createdAt,
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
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

function scheduleOptionalCleanup(
  bucket: R2Bucket,
  executionCtx: ApiExecutionContextLike | undefined,
  input: {
    keys: string[]
    warning: { event: string; fields: Record<string, string | number> }
    db: Database
  },
): void {
  if (input.keys.length === 0) return
  if (executionCtx) {
    scheduleCommunityMediaCleanup(bucket, executionCtx, input)
    return
  }
  void deleteCommunityMediaObjects(bucket, input.keys).catch(async (error) => {
    const errorCategory = communityMediaCleanupErrorCategory(error)
    log.warn(input.warning.event, {
      ...input.warning.fields,
      keyCount: input.keys.length,
      errorCategory,
    })
    await queries.reliability
      .enqueuePendingMediaCleanupKeys(input.db, input.keys, { lastError: errorCategory })
      .catch(() => undefined)
  })
}

function scheduleAmbiguousWriteCleanup(
  bucket: R2Bucket,
  executionCtx: ApiExecutionContextLike | undefined,
  input: { keys: string[]; db: Database; userId: string },
): void {
  const uniqueKeys = [...new Set(input.keys.filter((key) => key.length > 0))]
  if (uniqueKeys.length === 0) return
  const work = (async () => {
    try {
      const referenced = await queries.reliability.findReferencedAttachmentMediaKeys(
        input.db,
        uniqueKeys,
      )
      const unreferenced = uniqueKeys.filter((key) => !referenced.has(key))
      if (unreferenced.length === 0) return
      try {
        await deleteCommunityMediaObjects(bucket, unreferenced)
      } catch (r2Error) {
        const errorCategory = communityMediaCleanupErrorCategory(r2Error)
        log.warn("meme_create_ambiguous_r2_delete_failed", {
          userId: input.userId,
          keyCount: unreferenced.length,
          errorCategory,
        })
        await queries.reliability
          .enqueuePendingMediaCleanupKeys(input.db, unreferenced, { lastError: errorCategory })
          .catch(() => undefined)
      }
    } catch (refError) {
      const errorCategory = communityMediaCleanupErrorCategory(refError)
      log.warn("meme_create_ambiguous_ref_check_failed", {
        userId: input.userId,
        keyCount: uniqueKeys.length,
        errorCategory,
      })
      await queries.reliability
        .enqueuePendingMediaCleanupKeys(input.db, uniqueKeys, { lastError: errorCategory })
        .catch(() => undefined)
    }
  })()
  if (executionCtx) {
    try {
      executionCtx.waitUntil(work)
      return
    } catch {
      log.warn("meme_create_ambiguous_wait_until_unavailable", { userId: input.userId })
    }
  }
  void work
}

function resolveMemeFilename(rawName: string | null | undefined, contentType: string): string {
  const trimmed = rawName?.trim()
  if (trimmed && trimmed.length > 0 && trimmed.length <= 255) return trimmed
  const ext = MIME_EXTENSIONS[contentType] ?? "bin"
  return `meme.${ext}`
}

async function readBoundedR2Bytes(
  obj: R2ObjectBody,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (typeof obj.size === "number" && obj.size > maxBytes) {
    await obj.body?.cancel?.().catch(() => undefined)
    return null
  }
  if (!obj.body) {
    const buf = await obj.arrayBuffer()
    if (buf.byteLength > maxBytes) return null
    return new Uint8Array(buf)
  }
  const reader = obj.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

async function putMemeObject(
  bucket: R2Bucket,
  key: string,
  bytes: Uint8Array,
  contentType: string,
  digestHex: string,
): Promise<void> {
  const stored = await withR2Retry(
    () =>
      bucket.put(key, bytes, {
        httpMetadata: { contentType },
        sha256: digestHex,
      }),
    { op: "put" },
  )
  if (!stored || stored.size !== bytes.byteLength) {
    throw new Error("meme storage write verification failed")
  }
}

async function persistOwnedMeme(input: {
  db: Database
  bucket: R2Bucket
  executionCtx: ApiExecutionContextLike | undefined
  userId: string
  bytes: Uint8Array
  contentType: string
  filename: string
  width: number
  height: number
  sourceHash: string
  tag: string
  thumbnail?: { bytes: Uint8Array; contentType: string }
}): Promise<MemeMutationResult> {
  const existing = await withD1Retry(
    () => queries.communityMeme.getUserMemeByOwnerAndHash(input.db, input.userId, input.sourceHash),
    { route: "community/memes:dedupe-precheck" },
  )
  if (existing) {
    return {
      ok: true,
      status: 200,
      meme: mapUserMemeRowToDto(existing),
      deduped: true,
    }
  }

  const currentCount = await withD1Retry(
    () => queries.communityMeme.countUserMemes(input.db, input.userId),
    { route: "community/memes:cap-precheck" },
  )
  if (currentCount >= MAX_USER_MEMES) {
    return {
      ok: false,
      status: 409,
      error: `meme limit reached (max ${MAX_USER_MEMES})`,
    }
  }

  const fileId = generateApiId()
  const newR2Key = buildMemeR2Key(input.userId, fileId)
  const newThumbKey = input.thumbnail ? buildMemeThumbnailR2Key(input.userId, fileId) : null
  const writtenKeys: string[] = []
  let dbWriteAttempted = false

  try {
    if (input.thumbnail && newThumbKey) {
      const thumbHash = sha256Hex(input.thumbnail.bytes)
      const [mainSettled, thumbSettled] = await Promise.allSettled([
        putMemeObject(input.bucket, newR2Key, input.bytes, input.contentType, input.sourceHash),
        putMemeObject(
          input.bucket,
          newThumbKey,
          input.thumbnail.bytes,
          input.thumbnail.contentType,
          thumbHash,
        ),
      ])
      if (mainSettled.status === "fulfilled") writtenKeys.push(newR2Key)
      if (thumbSettled.status === "fulfilled") writtenKeys.push(newThumbKey)
      if (mainSettled.status === "rejected") throw mainSettled.reason
      if (thumbSettled.status === "rejected") throw thumbSettled.reason
    } else {
      await putMemeObject(input.bucket, newR2Key, input.bytes, input.contentType, input.sourceHash)
      writtenKeys.push(newR2Key)
    }

    dbWriteAttempted = true
    const created = await queries.communityMeme.createUserMemeWithAttachment(input.db, {
      ownerUserId: input.userId,
      r2Key: newR2Key,
      thumbnailR2Key: newThumbKey,
      filename: input.filename,
      contentType: input.contentType,
      size: input.bytes.byteLength,
      width: input.width,
      height: input.height,
      sourceHash: input.sourceHash,
      tag: input.tag,
    })

    if (created.kind === "created") {
      return {
        ok: true,
        status: 201,
        meme: mapUserMemeRowToDto(created.row),
        deduped: false,
      }
    }

    scheduleOptionalCleanup(input.bucket, input.executionCtx, {
      keys: writtenKeys,
      warning: {
        event: "meme_create_rollback_r2_cleanup_failed",
        fields: { userId: input.userId, reason: created.kind },
      },
      db: input.db,
    })

    if (created.kind === "uploader_missing") {
      return { ok: false, status: 404, error: "account not found" }
    }

    const racedExisting = await withD1Retry(
      () => queries.communityMeme.getUserMemeByOwnerAndHash(input.db, input.userId, input.sourceHash),
      { route: "community/memes:dedupe-postcheck" },
    )
    if (racedExisting) {
      return {
        ok: true,
        status: 200,
        meme: mapUserMemeRowToDto(racedExisting),
        deduped: true,
      }
    }
    return {
      ok: false,
      status: 409,
      error: `meme limit reached (max ${MAX_USER_MEMES})`,
    }
  } catch (err) {
    if (writtenKeys.length > 0) {
      if (dbWriteAttempted) {
        scheduleAmbiguousWriteCleanup(input.bucket, input.executionCtx, {
          keys: writtenKeys,
          db: input.db,
          userId: input.userId,
        })
      } else {
        scheduleOptionalCleanup(input.bucket, input.executionCtx, {
          keys: writtenKeys,
          warning: {
            event: "meme_create_error_r2_cleanup_failed",
            fields: { userId: input.userId },
          },
          db: input.db,
        })
      }
    }
    throw err
  }
}

export async function collectAttachmentToUserMeme(input: {
  db: Database
  bucket: R2Bucket
  executionCtx: ApiExecutionContextLike | undefined
  userId: string
  sourceAttachmentId: string
  tag?: string
}): Promise<MemeMutationResult> {
  const normalizedTag = normalizeMemeTag(input.tag)
  if (!normalizedTag.ok) {
    return { ok: false, status: 400, error: normalizedTag.error }
  }

  const source = await withD1Retry(
    () =>
      queries.communityAttachment.getReadableAttachmentById(
        input.db,
        input.sourceAttachmentId,
        input.userId,
      ),
    { route: "community/memes:collect-authz" },
  )
  if (!source) {
    return { ok: false, status: 404, error: "attachment not found" }
  }
  if (source.size !== null && source.size > MAX_MEME_SIZE_BYTES) {
    return { ok: false, status: 413, error: "meme file too large (max 2MB)" }
  }

  const sourceObj = await withR2Retry(() => input.bucket.get(source.r2Key), {
    op: "get",
    retryNetworkLoss: true,
  })
  if (!sourceObj) {
    return { ok: false, status: 502, error: "attachment storage unavailable" }
  }

  const bytes = await readBoundedR2Bytes(sourceObj, MAX_MEME_SIZE_BYTES)
  if (!bytes) {
    return { ok: false, status: 413, error: "meme file too large (max 2MB)" }
  }

  const sniffed = sniffStickerImage(bytes)
  if (!sniffed) {
    return {
      ok: false,
      status: 400,
      error: "unsupported meme image format (allowed: webp, gif, png, jpeg)",
    }
  }

  const sourceHash = sha256Hex(bytes)

  const existing = await withD1Retry(
    () => queries.communityMeme.getUserMemeByOwnerAndHash(input.db, input.userId, sourceHash),
    { route: "community/memes:collect-dedupe" },
  )
  if (existing) {
    return {
      ok: true,
      status: 200,
      meme: mapUserMemeRowToDto(existing),
      deduped: true,
    }
  }

  let thumbnail: { bytes: Uint8Array; contentType: string } | undefined
  if (source.thumbnailR2Key) {
    try {
      const thumbObj = await withR2Retry(() => input.bucket.get(source.thumbnailR2Key!), {
        op: "get",
        retryNetworkLoss: true,
      })
      if (thumbObj) {
        const thumbBytes = await readBoundedR2Bytes(thumbObj, MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES)
        if (thumbBytes) {
          const thumbSniffed = sniffMemeThumbnailImage(thumbBytes)
          if (
            thumbSniffed
            && Math.max(thumbSniffed.width, thumbSniffed.height) <= MAX_ATTACHMENT_THUMBNAIL_EDGE_PX
          ) {
            thumbnail = {
              bytes: thumbBytes,
              contentType: thumbSniffed.contentType,
            }
          }
        }
      }
    } catch (err) {
      log.warn("meme_collect_thumbnail_copy_skipped", {
        userId: input.userId,
        sourceAttachmentId: input.sourceAttachmentId,
        cause: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return persistOwnedMeme({
    db: input.db,
    bucket: input.bucket,
    executionCtx: input.executionCtx,
    userId: input.userId,
    bytes,
    contentType: sniffed.contentType,
    filename: resolveMemeFilename(source.filename, sniffed.contentType),
    width: sniffed.width,
    height: sniffed.height,
    sourceHash,
    tag: normalizedTag.tag,
    thumbnail,
  })
}

export async function uploadUserMeme(input: {
  req: Request
  db: Database
  bucket: R2Bucket
  executionCtx: ApiExecutionContextLike | undefined
  userId: string
}): Promise<MemeMutationResult> {
  let formData: FormData
  let rawBytes = 0
  try {
    const parsed = await readUploadFormDataWithMeta(input.req, MEME_MULTIPART_MAX_BYTES)
    formData = parsed.formData
    rawBytes = parsed.rawBytes
  } catch (error) {
    if (error instanceof ApiUploadTooLargeError) {
      return { ok: false, status: 413, error: "upload request too large" }
    }
    return {
      ok: false,
      status: 400,
      error: "could not read uploaded meme file",
    }
  }

  const seenFields = new Set<string>()
  for (const key of formData.keys()) {
    if (!["file", "thumbnail", "tag", "width", "height"].includes(key) || seenFields.has(key)) {
      return { ok: false, status: 400, error: "unexpected or repeated upload field" }
    }
    seenFields.add(key)
  }

  const file = formData.get("file")
  if (!isFileLike(file)) {
    return { ok: false, status: 400, error: "no file provided" }
  }
  const thumbnailEntry = formData.get("thumbnail")
  if (thumbnailEntry !== null && !isFileLike(thumbnailEntry)) {
    return { ok: false, status: 400, error: "invalid thumbnail" }
  }
  const rawTagEntry = formData.get("tag")
  if (rawTagEntry !== null && typeof rawTagEntry !== "string") {
    return { ok: false, status: 400, error: "invalid tag" }
  }
  const normalizedTag = normalizeMemeTag(rawTagEntry ?? undefined)
  if (!normalizedTag.ok) {
    return { ok: false, status: 400, error: normalizedTag.error }
  }

  const payloadBytes = file.size + (isFileLike(thumbnailEntry) ? thumbnailEntry.size : 0)
  if (rawBytes > payloadBytes + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES) {
    return { ok: false, status: 400, error: "multipart overhead too large" }
  }
  if (file.size > MAX_MEME_SIZE_BYTES) {
    return { ok: false, status: 413, error: "meme file too large (max 2MB)" }
  }

  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.byteLength > MAX_MEME_SIZE_BYTES) {
    return { ok: false, status: 413, error: "meme file too large (max 2MB)" }
  }
  const sniffed = sniffStickerImage(bytes)
  if (!sniffed) {
    return {
      ok: false,
      status: 400,
      error: "unsupported meme image format (allowed: webp, gif, png, jpeg)",
    }
  }

  let thumbnail: { bytes: Uint8Array; contentType: string } | undefined
  if (isFileLike(thumbnailEntry)) {
    if (thumbnailEntry.size > MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES) {
      return { ok: false, status: 400, error: "thumbnail too large" }
    }
    const thumbBytes = new Uint8Array(await thumbnailEntry.arrayBuffer())
    if (thumbBytes.byteLength > MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES) {
      return { ok: false, status: 400, error: "thumbnail too large" }
    }
    const thumbSniffed = sniffMemeThumbnailImage(thumbBytes)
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
    thumbnail = {
      bytes: thumbBytes,
      contentType: thumbSniffed.contentType,
    }
  }

  const width = sniffed.width
  const height = sniffed.height
  const sourceHash = sha256Hex(bytes)

  return persistOwnedMeme({
    db: input.db,
    bucket: input.bucket,
    executionCtx: input.executionCtx,
    userId: input.userId,
    bytes,
    contentType: sniffed.contentType,
    filename: resolveMemeFilename(file.name, sniffed.contentType),
    width,
    height,
    sourceHash,
    tag: normalizedTag.tag,
    thumbnail,
  })
}
