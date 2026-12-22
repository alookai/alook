import { createHash } from "node:crypto"
import {
  AttachBuiltinMemeBodySchema,
  ATTACHMENT_DISPLAY_MODE_STICKER,
  builtinMemeLegacyR2Key,
  builtinMemeR2Key,
  COMMUNITY_MEME_ATTACHMENT_TARGET_ID,
  createLogger,
  findBuiltinMemeByHash,
  findBuiltinMemeBySlug,
  isSamePhysicalHost,
  isThread,
  isValidLocalMachineId,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENT_THUMBNAIL_EDGE_PX,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  MAX_MEME_SIZE_BYTES,
  MAX_USER_MEMES,
  parseJpegDimensions,
  PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES,
  sameHostForbiddenBody,
  sniffStickerImage,
  validateMemeThumbnailBytes,
  type AttachmentDisplayMode,
  type BuiltinMemeSlug,
  type CommunityMemeResource,
} from "@alook/shared"
import { queries, withD1Retry, type AttachmentUploadScope, type Database } from "@alook/shared/db"
import { isInlineAttachmentContentType } from "./attachment-media"
import { requireChildSurface, requireMessageBearingSurface } from "./channel-write-guard"
import { attachmentThumbnailUrl, attachmentUrl } from "./member-dto"
import { requireMessageSurfaceCommunicationAccess } from "./permissions"
import { withR2Retry } from "./r2-retry"
import { ApiUploadTooLargeError, readMultipartFileUpload } from "./server-icon-upload"

const log = createLogger({ service: "api-community-attachment-upload" })

type ApiAttachmentUploadResult =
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

export type MemeMutationResult =
  | { ok: true; status: 200 | 201; meme: CommunityMemeResource; deduped: boolean }
  | { ok: true; status: 200; meme: null; deduped: true; builtin: true; builtinSlug: BuiltinMemeSlug }
  | { ok: false; status: 400 | 404 | 409 | 413 | 502; error: string }

type MemeThumbnailPayload = { bytes: Uint8Array; contentType: string }

interface ParsedUpload {
  file: File
  thumbnail?: File
  width?: number
  height?: number
  displayMode?: AttachmentDisplayMode
}

const ALLOWED_ATTACHMENT_UPLOAD_FIELDS = new Set([
  "file",
  "thumbnail",
  "width",
  "height",
  "displayMode",
])
const ALLOWED_MEME_UPLOAD_FIELDS = new Set(["file", "thumbnail", "width", "height"])
const MEME_MULTIPART_MAX_BYTES =
  MAX_MEME_SIZE_BYTES + MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES
const MEME_MIME_EXT: Readonly<Record<string, string>> = {
  "image/webp": "webp",
  "image/gif": "gif",
  "image/png": "png",
  "image/jpeg": "jpg",
}

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

function parseDimension(raw: string | File | null): number | undefined {
  if (typeof raw !== "string") return undefined
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : undefined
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
  let total = 0
  const limited = obj.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength
        if (total > maxBytes) throw new ApiUploadTooLargeError()
        controller.enqueue(chunk)
      },
    }),
  )
  try {
    return new Uint8Array(await new Response(limited).arrayBuffer())
  } catch (err) {
    if (err instanceof ApiUploadTooLargeError) return null
    throw err
  }
}

async function validateStickerThumbnailFile(
  thumbnail: File,
): Promise<{ ok: true; payload: MemeThumbnailPayload } | { ok: false; status: 400; error: string }> {
  const bytes = await readBoundedFile(thumbnail, MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES)
  if (!bytes) return { ok: false, status: 400, error: "thumbnail too large" }
  const validated = validateMemeThumbnailBytes(bytes)
  return validated.ok
    ? { ok: true, payload: { bytes, contentType: validated.contentType } }
    : { ok: false, status: 400, error: validated.error }
}

async function readUploadFile(
  req: Request,
): Promise<ParsedUpload | { ok: false; status: 400 | 413; error: string }> {
  const uploaded = await readMultipartFileUpload(req, {
    allowedFields: ALLOWED_ATTACHMENT_UPLOAD_FIELDS,
    parseErrorMessage: "could not read uploaded file — try saving it locally and uploading again",
    onParseError: (error) => {
      log.warn("attachment_multipart_parse_failed", {
        contentType: req.headers.get("content-type"),
        contentLength: req.headers.get("content-length"),
        cause: error instanceof Error ? error.message : String(error),
      })
    },
  })
  if (!uploaded.ok) return uploaded

  const { formData, file, thumbnail } = uploaded
  const rawDisplayMode = formData.get("displayMode")
  let displayMode: AttachmentDisplayMode | undefined
  if (rawDisplayMode !== null) {
    if (rawDisplayMode !== ATTACHMENT_DISPLAY_MODE_STICKER) {
      return { ok: false, status: 400, error: "invalid displayMode" }
    }
    displayMode = ATTACHMENT_DISPLAY_MODE_STICKER
  }
  return {
    file,
    ...(thumbnail ? { thumbnail } : {}),
    width: parseDimension(formData.get("width")),
    height: parseDimension(formData.get("height")),
    ...(displayMode ? { displayMode } : {}),
  }
}

async function putAttachmentContent(
  bucket: R2Bucket,
  data: File | Uint8Array,
  prefix: string,
  contentType?: string,
  knownDigest?: string,
): Promise<string> {
  let digest = knownDigest
  if (!digest) {
    if (data instanceof Uint8Array) {
      digest = sha256Hex(data)
    } else {
      const hash = createHash("sha256")
      const reader = data.stream().getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          hash.update(value)
        }
      } finally {
        reader.releaseLock()
      }
      digest = hash.digest("hex")
    }
  }
  const size = data instanceof Uint8Array ? data.byteLength : data.size
  const key = `${prefix}/sha256/${digest}`
  const stored =
    (await withR2Retry(
      () =>
        bucket.put(key, data instanceof Uint8Array ? data : data.slice(), {
          onlyIf: { etagDoesNotMatch: "*" },
          sha256: digest,
          ...(contentType ? { httpMetadata: { contentType } } : {}),
        }),
      { op: "put", retryNetworkLoss: true },
    ))
    ?? (await withR2Retry(() => bucket.head(key), { op: "head", retryNetworkLoss: true }))
  if (
    !stored
    || stored.size !== size
    || !stored.checksums?.sha256
    || Buffer.from(stored.checksums.sha256).toString("hex") !== digest
  ) {
    throw new Error("attachment content verification failed")
  }
  return key
}

async function putAttachmentPair(
  bucket: R2Bucket,
  main: { data: File | Uint8Array; contentType?: string; digest?: string },
  thumbnail?: { data: File | Uint8Array; contentType?: string },
): Promise<{ r2Key: string; thumbnailR2Key: string | null }> {
  if (!thumbnail) {
    return {
      r2Key: await putAttachmentContent(bucket, main.data, "attachments", main.contentType, main.digest),
      thumbnailR2Key: null,
    }
  }
  const [mainRes, thumbRes] = await Promise.allSettled([
    putAttachmentContent(bucket, main.data, "attachments", main.contentType, main.digest),
    putAttachmentContent(bucket, thumbnail.data, "attachment-thumbnails", thumbnail.contentType),
  ])
  if (mainRes.status === "rejected") throw mainRes.reason
  if (thumbRes.status === "rejected") throw thumbRes.reason
  return { r2Key: mainRes.value, thumbnailR2Key: thumbRes.value }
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
  let mainData: File | Uint8Array = file
  if (displayMode === ATTACHMENT_DISPLAY_MODE_STICKER) {
    const fileBytes = await readBoundedFile(file, MAX_MEME_SIZE_BYTES)
    if (!fileBytes) return { ok: false, status: 413, error: "file too large (max 2MB)" }
    const sniffed = sniffStickerImage(fileBytes)
    if (!sniffed) {
      return { ok: false, status: 400, error: "sticker must be a valid webp, gif, png, or jpeg image" }
    }
    mainData = fileBytes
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
  let thumbnailData: File | Uint8Array | undefined = thumbnail
  if (thumbnail) {
    if (!isInlineAttachmentContentType(contentType)) {
      return { ok: false, status: 400, error: "thumbnail requires a supported raster image" }
    }
    if (displayMode === ATTACHMENT_DISPLAY_MODE_STICKER) {
      const validated = await validateStickerThumbnailFile(thumbnail)
      if (!validated.ok) return validated
      thumbnailData = validated.payload.bytes
      thumbnailContentType = validated.payload.contentType
    } else {
      if (thumbnail.size > MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES) {
        return { ok: false, status: 400, error: "thumbnail too large" }
      }
      if (thumbnail.type !== "image/jpeg") {
        return { ok: false, status: 400, error: "thumbnail must be image/jpeg" }
      }
      const thumbBytes = new Uint8Array(await thumbnail.arrayBuffer())
      const dimensions = parseJpegDimensions(thumbBytes)
      if (!dimensions) return { ok: false, status: 400, error: "invalid jpeg thumbnail" }
      if (Math.max(dimensions.width, dimensions.height) > MAX_ATTACHMENT_THUMBNAIL_EDGE_PX) {
        return { ok: false, status: 400, error: "thumbnail dimensions too large" }
      }
      thumbnailData = thumbBytes
      thumbnailContentType = "image/jpeg"
    }
  }

  const { r2Key, thumbnailR2Key } = await putAttachmentPair(
    bucket,
    { data: mainData, contentType },
    thumbnailData ? { data: thumbnailData, contentType: thumbnailContentType } : undefined,
  )

  return {
    ok: true,
    r2Key,
    thumbnailR2Key,
    filename: file.name,
    contentType,
    size: file.size,
    width,
    height,
    ...(displayMode ? { displayMode } : {}),
  }
}

export interface AttachmentUploadProvenance {
  uploadScope?: AttachmentUploadScope
  remoteMachineId?: string | null
}

async function attachBuiltinMeme(
  req: Request,
  db: Database,
  bucket: R2Bucket,
  uploaderId: string,
  provenance?: AttachmentUploadProvenance,
): Promise<Response> {
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: "invalid JSON body" }, { status: 400 })
  }
  const parsed = AttachBuiltinMemeBodySchema.safeParse(body)
  if (!parsed.success) return Response.json({ error: "invalid builtin meme payload" }, { status: 400 })
  const builtin = findBuiltinMemeBySlug(parsed.data.builtinMemeSlug)
  if (!builtin) return Response.json({ error: "builtin meme not found" }, { status: 400 })
  let r2Key = builtinMemeR2Key(builtin.slug)
  let contentType: string = builtin.contentType
  let filename = `${builtin.slug}.webp`
  let stored = await withR2Retry(() => bucket.head(r2Key), { op: "head", retryNetworkLoss: true })
  if (!stored) {
    r2Key = builtinMemeLegacyR2Key(builtin.slug)
    contentType = "image/gif"
    filename = `${builtin.slug}.gif`
    stored = await withR2Retry(() => bucket.head(r2Key), { op: "head", retryNetworkLoss: true })
  }
  if (!stored) return Response.json({ error: "builtin meme storage unavailable" }, { status: 502 })
  const row = await queries.communityAttachment.createAttachment(db, {
    uploaderId,
    r2Key,
    thumbnailR2Key: null,
    filename,
    contentType,
    size: stored.size,
    width: builtin.width,
    height: builtin.height,
    displayMode: ATTACHMENT_DISPLAY_MODE_STICKER,
    ...(provenance?.uploadScope ? { uploadScope: provenance.uploadScope } : {}),
    ...(provenance?.remoteMachineId !== undefined ? { remoteMachineId: provenance.remoteMachineId } : {}),
  })
  return Response.json({
    id: row.id,
    filename: row.filename,
    contentType,
    size: stored.size,
    hasThumbnail: false,
    width: builtin.width,
    height: builtin.height,
    displayMode: ATTACHMENT_DISPLAY_MODE_STICKER,
  })
}

export async function uploadAndPersistAttachment(
  req: Request,
  db: Database,
  bucket: R2Bucket,
  uploaderId: string,
  fallbackContentType?: string,
  provenance?: AttachmentUploadProvenance,
): Promise<Response> {
  if ((req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return attachBuiltinMeme(req, db, bucket, uploaderId, provenance)
  }
  const result = await handleAttachmentUpload(req, bucket)
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status })
  const row = await queries.communityAttachment.createAttachment(db, {
    uploaderId,
    r2Key: result.r2Key,
    thumbnailR2Key: result.thumbnailR2Key,
    filename: result.filename,
    contentType: result.contentType,
    size: result.size,
    width: result.width,
    height: result.height,
    ...(result.displayMode ? { displayMode: result.displayMode } : {}),
    ...(provenance?.uploadScope ? { uploadScope: provenance.uploadScope } : {}),
    ...(provenance?.remoteMachineId !== undefined ? { remoteMachineId: provenance.remoteMachineId } : {}),
  })
  return Response.json({
    id: row.id,
    filename: row.filename,
    contentType: fallbackContentType ? result.contentType || fallbackContentType : result.contentType,
    size: result.size,
    hasThumbnail: result.thumbnailR2Key !== null,
    ...(result.width !== undefined ? { width: result.width } : {}),
    ...(result.height !== undefined ? { height: result.height } : {}),
    ...(result.displayMode ? { displayMode: result.displayMode } : {}),
  })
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
    return await uploadAndPersistAttachment(req, deps.db, deps.bucket, deps.userId, undefined, {
      uploadScope: "human",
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

export function mapUserMemeRowToDto(
  row: queries.communityMeme.UserMemeWithAttachmentRow,
): CommunityMemeResource {
  return {
    id: row.id,
    attachmentId: row.attachmentId,
    contentType: row.contentType ?? "application/octet-stream",
    size: row.size ?? 0,
    width: row.width ?? null,
    height: row.height ?? null,
    url: attachmentUrl(COMMUNITY_MEME_ATTACHMENT_TARGET_ID, row.attachmentId),
    thumbnailUrl: row.thumbnailR2Key
      ? attachmentThumbnailUrl(COMMUNITY_MEME_ATTACHMENT_TARGET_ID, row.attachmentId)
      : null,
    displayMode: ATTACHMENT_DISPLAY_MODE_STICKER,
    sourceHash: row.sourceHash,
    lastUsedAt: row.lastUsedAt ?? null,
    createdAt: row.createdAt,
  }
}

async function persistOwnedMeme(input: {
  db: Database
  bucket: R2Bucket
  userId: string
  bytes: Uint8Array
  rawFilename: string | null | undefined
  thumbnail?: MemeThumbnailPayload
  loadThumbnail?: () => Promise<MemeThumbnailPayload | undefined>
}): Promise<MemeMutationResult> {
  const sniffed = sniffStickerImage(input.bytes)
  if (!sniffed) {
    return { ok: false, status: 400, error: "unsupported meme image format (allowed: webp, gif, png, jpeg)" }
  }
  const sourceHash = sha256Hex(input.bytes)
  const builtin = findBuiltinMemeByHash(sourceHash)
  if (builtin) {
    return { ok: true, status: 200, meme: null, deduped: true, builtin: true, builtinSlug: builtin.slug }
  }

  const [existing, count] = await withD1Retry(
    () =>
      Promise.all([
        queries.communityMeme.getUserMemeByOwnerAndHash(input.db, input.userId, sourceHash),
        queries.communityMeme.countUserMemes(input.db, input.userId),
      ]),
    { route: "community/memes:precheck" },
  )
  if (existing) return { ok: true, status: 200, meme: mapUserMemeRowToDto(existing), deduped: true }
  if (count >= MAX_USER_MEMES) {
    return { ok: false, status: 409, error: `meme limit reached (max ${MAX_USER_MEMES})` }
  }

  const thumbnail = input.thumbnail ?? (await input.loadThumbnail?.())
  const { r2Key, thumbnailR2Key } = await putAttachmentPair(
    input.bucket,
    { data: input.bytes, contentType: sniffed.contentType, digest: sourceHash },
    thumbnail ? { data: thumbnail.bytes, contentType: thumbnail.contentType } : undefined,
  )

  const trimmedName = input.rawFilename?.trim()
  const created = await queries.communityMeme.createUserMemeWithAttachment(input.db, {
    ownerUserId: input.userId,
    r2Key,
    thumbnailR2Key,
    filename: trimmedName && trimmedName.length <= 255 ? trimmedName : `meme.${MEME_MIME_EXT[sniffed.contentType] ?? "bin"}`,
    contentType: sniffed.contentType,
    size: input.bytes.byteLength,
    width: sniffed.width,
    height: sniffed.height,
    sourceHash,
  })

  if (created.kind === "created") {
    return { ok: true, status: 201, meme: mapUserMemeRowToDto(created.row), deduped: false }
  }
  if (created.kind === "uploader_missing") return { ok: false, status: 404, error: "account not found" }

  const raced = await withD1Retry(
    () => queries.communityMeme.getUserMemeByOwnerAndHash(input.db, input.userId, sourceHash),
    { route: "community/memes:dedupe-postcheck" },
  )
  return raced
    ? { ok: true, status: 200, meme: mapUserMemeRowToDto(raced), deduped: true }
    : { ok: false, status: 409, error: `meme limit reached (max ${MAX_USER_MEMES})` }
}

export async function collectAttachmentToUserMeme(input: {
  db: Database
  bucket: R2Bucket
  userId: string
  sourceAttachmentId: string
}): Promise<MemeMutationResult> {
  const source = await withD1Retry(
    () => queries.communityAttachment.getReadableAttachmentById(input.db, input.sourceAttachmentId, input.userId),
    { route: "community/memes:collect-authz" },
  )
  if (!source) return { ok: false, status: 404, error: "attachment not found" }
  if (source.size !== null && source.size > MAX_MEME_SIZE_BYTES) {
    return { ok: false, status: 413, error: "meme file too large (max 2MB)" }
  }

  const sourceObj = await withR2Retry(() => input.bucket.get(source.r2Key), { op: "get", retryNetworkLoss: true })
  if (!sourceObj) return { ok: false, status: 502, error: "attachment storage unavailable" }
  const bytes = await readBoundedR2Bytes(sourceObj, MAX_MEME_SIZE_BYTES)
  if (!bytes) return { ok: false, status: 413, error: "meme file too large (max 2MB)" }

  const dropJpegThumbnail = sniffStickerImage(bytes)?.contentType === "image/png"
  const loadThumbnail = source.thumbnailR2Key
    ? async (): Promise<MemeThumbnailPayload | undefined> => {
        try {
          const obj = await withR2Retry(() => input.bucket.get(source.thumbnailR2Key!), { op: "get", retryNetworkLoss: true })
          const thumbBytes = obj ? await readBoundedR2Bytes(obj, MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES) : null
          const validated = thumbBytes ? validateMemeThumbnailBytes(thumbBytes) : null
          if (!validated?.ok) return undefined
          if (dropJpegThumbnail && validated.contentType === "image/jpeg") return undefined
          return { bytes: thumbBytes!, contentType: validated.contentType }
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

  return persistOwnedMeme({ ...input, bytes, rawFilename: source.filename, loadThumbnail })
}

export const ATTACHMENT_REUPLOAD_HINT =
  "1:1 DM attachments cannot be forwarded outward by reference; if intended, run `message attachment download --id <id>` and re-upload with `message attachment upload --file <path>` (automatically scanned by the local PII filter)."

const remoteAuthErr = (status: 400 | 403 | 404, error: string, code: string) => ({
  ok: false as const,
  response: Response.json({ error, code }, { status }),
})

export async function authorizeRemoteCloneAttachmentAccess(
  db: Database,
  input: {
    ownerUserId: string
    botId: string
    remoteMachineId: string
    botMachineId?: string
    requireTargetMachine?: boolean
    missingBotStatus?: 403 | 404
    selfMachineMessage: string
  },
): Promise<
  | { ok: true; bot: NonNullable<Awaited<ReturnType<typeof queries.communityBot.getBotOwnedBy>>> }
  | { ok: false; response: Response }
> {
  if (!isValidLocalMachineId(input.remoteMachineId)) return remoteAuthErr(400, "invalid machine id", "INVALID_MACHINE_ID")
  if (input.botMachineId === input.remoteMachineId) return remoteAuthErr(400, input.selfMachineMessage, "SELF_MACHINE_FORBIDDEN")
  const bot = await queries.communityBot.getBotOwnedBy(db, input.botId, input.ownerUserId)
  if (!bot) {
    return remoteAuthErr(
      input.missingBotStatus ?? 404,
      input.missingBotStatus === 403 ? "bot not found or inactive" : "bot not found",
      "BOT_NOT_FOUND",
    )
  }
  if (!bot.isActive) return remoteAuthErr(403, "forbidden: bot is inactive", "BOT_INACTIVE")
  if (!bot.allowRemoteMachines) return remoteAuthErr(403, "remote machine access is disabled for this bot", "REMOTE_MACHINES_DISABLED")
  const hostMachineId = input.botMachineId ?? bot.machineId
  if (!hostMachineId) return remoteAuthErr(403, "forbidden: bot is not bound to a host machine", "BOT_UNBOUND")
  if (hostMachineId === input.remoteMachineId) return remoteAuthErr(400, input.selfMachineMessage, "SELF_MACHINE_FORBIDDEN")
  const [hostMachine, remoteMachine] = await Promise.all([
    queries.communityMachine.getMachineByIdForUser(db, input.ownerUserId, hostMachineId),
    queries.communityMachine.getMachineByIdForUser(db, input.ownerUserId, input.remoteMachineId),
  ])
  if (input.requireTargetMachine && !remoteMachine) return remoteAuthErr(404, "machine not found", "MACHINE_NOT_FOUND")
  if (isSamePhysicalHost(hostMachine, remoteMachine)) {
    return { ok: false, response: Response.json(sameHostForbiddenBody(), { status: 400 }) }
  }
  return { ok: true, bot }
}

export async function uploadUserMeme(input: {
  req: Request
  db: Database
  bucket: R2Bucket
  userId: string
}): Promise<MemeMutationResult> {
  const uploaded = await readMultipartFileUpload(input.req, {
    allowedFields: ALLOWED_MEME_UPLOAD_FIELDS,
    maxBytes: MEME_MULTIPART_MAX_BYTES,
    parseErrorMessage: "could not read uploaded meme file",
  })
  if (!uploaded.ok) return uploaded

  const bytes = await readBoundedFile(uploaded.file, MAX_MEME_SIZE_BYTES)
  if (!bytes) return { ok: false, status: 413, error: "meme file too large (max 2MB)" }

  let thumbnail: MemeThumbnailPayload | undefined
  if (uploaded.thumbnail) {
    const validated = await validateStickerThumbnailFile(uploaded.thumbnail)
    if (!validated.ok) return validated
    thumbnail = validated.payload
  }

  return persistOwnedMeme({ ...input, bytes, rawFilename: uploaded.file.name, thumbnail })
}
