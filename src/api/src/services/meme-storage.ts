import { createHash } from "node:crypto"
import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  createLogger,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_MEME_SIZE_BYTES,
  MAX_USER_MEMES,
  normalizeMemeTag,
  PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES,
  sniffStickerImage,
  validateMemeThumbnailBytes,
  type CommunityMemeResource,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import type { ApiExecutionContextLike } from "./broadcast"
import {
  cleanupUnreferencedCommunityMediaKeys,
  scheduleCommunityMediaCleanup,
} from "./media-cleanup"
import { attachmentThumbnailUrl, attachmentUrl, generateApiId } from "./member-dto"
import { withR2Retry } from "./r2-retry"
import { readMultipartFileUpload } from "./server-icon-upload"

const log = createLogger({ service: "api-community-memes" })

const MEME_URL_CHANNEL_PLACEHOLDER = "memes"
const MEME_MULTIPART_MAX_BYTES =
  MAX_MEME_SIZE_BYTES + MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES
const ALLOWED_UPLOAD_FIELDS = new Set(["file", "thumbnail", "tag", "width", "height"])
const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/webp": "webp",
  "image/gif": "gif",
  "image/png": "png",
  "image/jpeg": "jpg",
}

type MemeThumbnailPayload = { bytes: Uint8Array; contentType: string }

export type MemeMutationResult =
  | { ok: true; status: 200 | 201; meme: CommunityMemeResource; deduped: boolean }
  | { ok: false; status: 400 | 404 | 409 | 413 | 502; error: string }

const memeOk = (
  row: queries.communityMeme.UserMemeWithAttachmentRow,
  deduped: boolean,
): MemeMutationResult => ({
  ok: true,
  status: deduped ? 200 : 201,
  meme: mapUserMemeRowToDto(row),
  deduped,
})

const memeErr = (
  status: 400 | 404 | 409 | 413 | 502,
  error: string,
): MemeMutationResult => ({ ok: false, status, error })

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

function resolveMemeFilename(rawName: string | null | undefined, contentType: string): string {
  const trimmed = rawName?.trim()
  if (trimmed && trimmed.length <= 255) return trimmed
  return `meme.${MIME_EXTENSIONS[contentType] ?? "bin"}`
}

async function readBoundedFile(file: File, maxBytes: number): Promise<Uint8Array | null> {
  if (file.size > maxBytes) return null
  const bytes = new Uint8Array(await file.arrayBuffer())
  return bytes.byteLength <= maxBytes ? bytes : null
}

async function readBoundedR2Bytes(obj: R2ObjectBody, maxBytes: number): Promise<Uint8Array | null> {
  if (typeof obj.size === "number" && obj.size > maxBytes) {
    await obj.body?.cancel?.().catch(() => undefined)
    return null
  }
  if (!obj.body) {
    const buf = await obj.arrayBuffer()
    return buf.byteLength <= maxBytes ? new Uint8Array(buf) : null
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
    () => bucket.put(key, bytes, { httpMetadata: { contentType }, sha256: digestHex }),
    { op: "put" },
  )
  if (!stored || stored.size !== bytes.byteLength) {
    throw new Error("meme storage write verification failed")
  }
}

function scheduleAmbiguousWriteCleanup(
  bucket: R2Bucket,
  executionCtx: ApiExecutionContextLike | undefined,
  input: { keys: string[]; db: Database; userId: string },
): void {
  const work = cleanupUnreferencedCommunityMediaKeys(input.db, bucket, {
    keys: input.keys,
    refCheckFailedEvent: "meme_create_ambiguous_ref_check_failed",
    r2DeleteFailedEvent: "meme_create_ambiguous_r2_delete_failed",
    fields: { userId: input.userId },
  })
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

async function validateAndPersistOwnedMeme(input: {
  db: Database
  bucket: R2Bucket
  executionCtx: ApiExecutionContextLike | undefined
  userId: string
  bytes: Uint8Array
  rawFilename: string | null | undefined
  tag: string
  thumbnail?: MemeThumbnailPayload
  loadThumbnail?: () => Promise<MemeThumbnailPayload | undefined>
}): Promise<MemeMutationResult> {
  const sniffed = sniffStickerImage(input.bytes)
  if (!sniffed) {
    return memeErr(400, "unsupported meme image format (allowed: webp, gif, png, jpeg)")
  }
  const sourceHash = sha256Hex(input.bytes)

  const existing = await withD1Retry(
    () => queries.communityMeme.getUserMemeByOwnerAndHash(input.db, input.userId, sourceHash),
    { route: "community/memes:dedupe-precheck" },
  )
  if (existing) return memeOk(existing, true)

  const currentCount = await withD1Retry(
    () => queries.communityMeme.countUserMemes(input.db, input.userId),
    { route: "community/memes:cap-precheck" },
  )
  if (currentCount >= MAX_USER_MEMES) {
    return memeErr(409, `meme limit reached (max ${MAX_USER_MEMES})`)
  }

  const thumbnail = input.thumbnail ?? (await input.loadThumbnail?.())
  const fileId = generateApiId()
  const newR2Key = `memes/${input.userId}/${fileId}`
  const newThumbKey = thumbnail ? `meme-thumbnails/${input.userId}/${fileId}` : null
  const writtenKeys: string[] = []
  let dbWriteAttempted = false

  try {
    const uploads = [
      { key: newR2Key, bytes: input.bytes, contentType: sniffed.contentType, digest: sourceHash },
      ...(thumbnail && newThumbKey
        ? [
            {
              key: newThumbKey,
              bytes: thumbnail.bytes,
              contentType: thumbnail.contentType,
              digest: sha256Hex(thumbnail.bytes),
            },
          ]
        : []),
    ]
    const settled = await Promise.allSettled(
      uploads.map((u) => putMemeObject(input.bucket, u.key, u.bytes, u.contentType, u.digest)),
    )
    let firstError: unknown
    settled.forEach((res, idx) => {
      if (res.status === "fulfilled") writtenKeys.push(uploads[idx]!.key)
      else firstError ??= res.reason
    })
    if (firstError !== undefined) throw firstError

    dbWriteAttempted = true
    const created = await queries.communityMeme.createUserMemeWithAttachment(input.db, {
      ownerUserId: input.userId,
      r2Key: newR2Key,
      thumbnailR2Key: newThumbKey,
      filename: resolveMemeFilename(input.rawFilename, sniffed.contentType),
      contentType: sniffed.contentType,
      size: input.bytes.byteLength,
      width: sniffed.width,
      height: sniffed.height,
      sourceHash,
      tag: input.tag,
    })

    if (created.kind === "created") return memeOk(created.row, false)

    scheduleCommunityMediaCleanup(input.bucket, input.executionCtx, {
      keys: writtenKeys,
      warning: {
        event: "meme_create_rollback_r2_cleanup_failed",
        fields: { userId: input.userId, reason: created.kind },
      },
      db: input.db,
    })
    if (created.kind === "uploader_missing") return memeErr(404, "account not found")

    const racedExisting = await withD1Retry(
      () => queries.communityMeme.getUserMemeByOwnerAndHash(input.db, input.userId, sourceHash),
      { route: "community/memes:dedupe-postcheck" },
    )
    if (racedExisting) return memeOk(racedExisting, true)
    return memeErr(409, `meme limit reached (max ${MAX_USER_MEMES})`)
  } catch (err) {
    if (writtenKeys.length > 0) {
      if (dbWriteAttempted) {
        scheduleAmbiguousWriteCleanup(input.bucket, input.executionCtx, {
          keys: writtenKeys,
          db: input.db,
          userId: input.userId,
        })
      } else {
        scheduleCommunityMediaCleanup(input.bucket, input.executionCtx, {
          keys: writtenKeys,
          warning: { event: "meme_create_error_r2_cleanup_failed", fields: { userId: input.userId } },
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
  if (!normalizedTag.ok) return memeErr(400, normalizedTag.error)

  const source = await withD1Retry(
    () =>
      queries.communityAttachment.getReadableAttachmentById(
        input.db,
        input.sourceAttachmentId,
        input.userId,
      ),
    { route: "community/memes:collect-authz" },
  )
  if (!source) return memeErr(404, "attachment not found")
  if (source.size !== null && source.size > MAX_MEME_SIZE_BYTES) {
    return memeErr(413, "meme file too large (max 2MB)")
  }

  const sourceObj = await withR2Retry(() => input.bucket.get(source.r2Key), {
    op: "get",
    retryNetworkLoss: true,
  })
  if (!sourceObj) return memeErr(502, "attachment storage unavailable")

  const bytes = await readBoundedR2Bytes(sourceObj, MAX_MEME_SIZE_BYTES)
  if (!bytes) return memeErr(413, "meme file too large (max 2MB)")

  const loadThumbnail = source.thumbnailR2Key
    ? async (): Promise<MemeThumbnailPayload | undefined> => {
        try {
          const thumbObj = await withR2Retry(() => input.bucket.get(source.thumbnailR2Key!), {
            op: "get",
            retryNetworkLoss: true,
          })
          const thumbBytes = thumbObj
            ? await readBoundedR2Bytes(thumbObj, MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES)
            : null
          const validated = thumbBytes ? validateMemeThumbnailBytes(thumbBytes) : null
          return validated?.ok ? { bytes: thumbBytes!, contentType: validated.contentType } : undefined
        } catch (err) {
          log.warn("meme_collect_thumbnail_copy_skipped", {
            userId: input.userId,
            sourceAttachmentId: input.sourceAttachmentId,
            cause: err instanceof Error ? err.message : String(err),
          })
          return undefined
        }
      }
    : undefined

  return validateAndPersistOwnedMeme({
    db: input.db,
    bucket: input.bucket,
    executionCtx: input.executionCtx,
    userId: input.userId,
    bytes,
    rawFilename: source.filename,
    tag: normalizedTag.tag,
    loadThumbnail,
  })
}

export async function uploadUserMeme(input: {
  req: Request
  db: Database
  bucket: R2Bucket
  executionCtx: ApiExecutionContextLike | undefined
  userId: string
}): Promise<MemeMutationResult> {
  const uploaded = await readMultipartFileUpload(input.req, {
    allowedFields: ALLOWED_UPLOAD_FIELDS,
    maxBytes: MEME_MULTIPART_MAX_BYTES,
    parseErrorMessage: "could not read uploaded meme file",
  })
  if (!uploaded.ok) return uploaded

  const { formData, file, thumbnail: thumbnailEntry } = uploaded
  const rawTagEntry = formData.get("tag")
  if (rawTagEntry !== null && typeof rawTagEntry !== "string") return memeErr(400, "invalid tag")
  const normalizedTag = normalizeMemeTag(rawTagEntry ?? undefined)
  if (!normalizedTag.ok) return memeErr(400, normalizedTag.error)

  const bytes = await readBoundedFile(file, MAX_MEME_SIZE_BYTES)
  if (!bytes) return memeErr(413, "meme file too large (max 2MB)")

  let thumbnail: MemeThumbnailPayload | undefined
  if (thumbnailEntry) {
    const thumbBytes = await readBoundedFile(thumbnailEntry, MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES)
    if (!thumbBytes) return memeErr(400, "thumbnail too large")
    const validated = validateMemeThumbnailBytes(thumbBytes)
    if (!validated.ok) return memeErr(400, validated.error)
    thumbnail = { bytes: thumbBytes, contentType: validated.contentType }
  }

  return validateAndPersistOwnedMeme({
    db: input.db,
    bucket: input.bucket,
    executionCtx: input.executionCtx,
    userId: input.userId,
    bytes,
    rawFilename: file.name,
    tag: normalizedTag.tag,
    thumbnail,
  })
}
