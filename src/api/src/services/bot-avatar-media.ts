import {
  ALLOWED_ICON_MIME_TYPES,
  communityBotAvatarUrl,
  createLogger,
  MAX_SERVER_ICON_SIZE_BYTES,
  PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES,
  queries,
  type Database,
} from "@alook/shared"
import type { ApiExecutionContextLike } from "./broadcast"
import { communityMediaCleanupErrorCategory } from "./media-cleanup"
import { withR2Retry } from "./r2-retry"
import {
  ApiUploadTooLargeError,
  readUploadFormDataWithMeta,
} from "./server-icon-upload"

const log = createLogger({ service: "api-community-bot-avatar" })
const MAX_ALIAS_RECONCILIATION_ATTEMPTS = 3

type AvatarBucket = Pick<R2Bucket, "delete" | "get" | "head" | "put">

export type ApiBotAvatarUploadResult =
  | {
      ok: true
      id: string
      key: string
      url: string
      filename: string
      contentType: string
      size: number
    }
  | { ok: false; status: 400 | 413; error: string }

export type ApiBotAvatarPersistenceOutcome =
  | {
      kind: "persisted"
      avatarVersion: number
      avatarObjectKey: string
      previousObjectKey: string | null
    }
  | { kind: "not_found" }
  | { kind: "failed" }

export function buildBotAvatarKey(botId: string): string {
  return `bot-avatar/${botId}`
}

function buildBotAvatarObjectKey(botId: string, fileId: string): string {
  return `${buildBotAvatarKey(botId)}/objects/${fileId}`
}

export function isOwnedBotAvatarObjectKey(key: string, botId: string): boolean {
  const prefix = `${buildBotAvatarKey(botId)}/objects/`
  const suffix = key.startsWith(prefix) ? key.slice(prefix.length) : ""
  return suffix.length > 0 && !suffix.includes("/")
}

function isFileLike(value: ReturnType<FormData["get"]>): value is File {
  return (
    value !== null
    && typeof value !== "string"
    && typeof value.name === "string"
    && typeof value.type === "string"
    && typeof value.size === "number"
    && typeof value.arrayBuffer === "function"
  )
}

function mimeAllowed(contentType: string, allowed: readonly string[]): boolean {
  if (!contentType) return false
  return allowed.some((entry) =>
    entry.endsWith("/") ? contentType.startsWith(entry) : contentType === entry,
  )
}

export async function handleBotAvatarUpload(
  req: Request,
  bucket: Pick<R2Bucket, "put">,
  botId: string,
): Promise<ApiBotAvatarUploadResult> {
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
    log.warn("bot_avatar_multipart_parse_failed", {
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

  if (file.size > MAX_SERVER_ICON_SIZE_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `avatar too large (max ${Math.floor(MAX_SERVER_ICON_SIZE_BYTES / 1024 / 1024)}MB)`,
    }
  }
  if (!mimeAllowed(file.type, ALLOWED_ICON_MIME_TYPES as readonly string[])) {
    return { ok: false, status: 400, error: "avatar must be png / jpeg / webp / gif" }
  }

  const key = buildBotAvatarObjectKey(botId, crypto.randomUUID())
  await withR2Retry(
    () =>
      bucket.put(key, file, {
        httpMetadata: { contentType: file.type },
      }),
    { op: "put" },
  )

  return {
    ok: true,
    id: botId,
    key,
    url: communityBotAvatarUrl(botId),
    filename: file.name,
    contentType: file.type,
    size: file.size,
  }
}

async function copyCurrentBotAvatarToAlias(
  db: Database,
  bucket: AvatarBucket,
  botId: string,
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_ALIAS_RECONCILIATION_ATTEMPTS; attempt += 1) {
    const before = await queries.communityBot.getLiveBotAvatar(db, botId)
    const objectKey = before?.avatarObjectKey
    if (!before || before.avatarVersion <= 0 || !objectKey || !isOwnedBotAvatarObjectKey(objectKey, botId)) {
      return false
    }

    const object = await bucket.get(objectKey)
    if (!object) return false
    const bytes = await object.arrayBuffer()
    await bucket.put(buildBotAvatarKey(botId), bytes, {
      httpMetadata: object.httpMetadata,
      customMetadata: object.customMetadata,
    })

    const after = await queries.communityBot.getLiveBotAvatar(db, botId)
    if (after?.avatarVersion === before.avatarVersion && after.avatarObjectKey === objectKey) {
      return true
    }
  }
  return false
}

export async function ensureBotAvatarAliasPresent(
  db: Database,
  bucket: AvatarBucket,
  botId: string,
): Promise<boolean> {
  const alias = buildBotAvatarKey(botId)
  if (await bucket.head(alias)) return true
  if (!(await copyCurrentBotAvatarToAlias(db, bucket, botId))) return false
  return Boolean(await bucket.head(alias))
}

async function cleanupBotAvatarCandidate(
  db: Database,
  bucket: Pick<R2Bucket, "delete">,
  botId: string,
  candidate: string | null | undefined,
): Promise<"deleted" | "retained_current" | "retained_unowned" | "retained_unverified"> {
  if (!candidate || !isOwnedBotAvatarObjectKey(candidate, botId)) return "retained_unowned"

  let current: { avatarVersion: number; avatarObjectKey: string | null } | null
  try {
    current = await queries.communityBot.getLiveBotAvatar(db, botId)
  } catch {
    return "retained_unverified"
  }
  if (current?.avatarObjectKey === candidate) return "retained_current"

  await bucket.delete(candidate)
  return "deleted"
}

async function compensateCandidate(
  db: Database,
  bucket: Pick<R2Bucket, "delete">,
  botId: string,
  objectKey: string,
  phase: "zero_row" | "unknown_noncurrent",
): Promise<void> {
  try {
    const outcome = await cleanupBotAvatarCandidate(db, bucket, botId, objectKey)
    if (outcome === "retained_unverified") {
      log.warn("community_bot_avatar_cleanup_unverified", {
        phase,
        objectState: outcome,
      })
    }
  } catch (error) {
    log.warn("community_bot_avatar_cleanup_failed", {
      phase,
      errorCategory: communityMediaCleanupErrorCategory(error),
    })
  }
}

export async function persistUploadedBotAvatar(
  db: Database,
  bucket: Pick<R2Bucket, "delete">,
  input: { botId: string; ownerId: string; objectKey: string },
): Promise<ApiBotAvatarPersistenceOutcome> {
  try {
    const published = await queries.communityBot.publishOwnedBotAvatar(
      db,
      input.botId,
      input.ownerId,
      { objectKey: input.objectKey, stableUrl: communityBotAvatarUrl(input.botId) },
    )
    if (published) {
      return {
        kind: "persisted",
        avatarVersion: published.current.avatarVersion,
        avatarObjectKey: input.objectKey,
        previousObjectKey: published.previous.avatarObjectKey,
      }
    }
  } catch (error) {
    try {
      const current = await queries.communityBot.getLiveBotAvatar(db, input.botId)
      if (current?.avatarObjectKey === input.objectKey && current.avatarVersion > 0) {
        return {
          kind: "persisted",
          avatarVersion: current.avatarVersion,
          avatarObjectKey: input.objectKey,
          previousObjectKey: null,
        }
      }
      await compensateCandidate(db, bucket, input.botId, input.objectKey, "unknown_noncurrent")
    } catch (verificationError) {
      log.warn("community_bot_avatar_persist_verification_failed", {
        phase: "unknown_commit",
        objectState: "retained_unverified",
        persistErrorCategory: communityMediaCleanupErrorCategory(error),
        verificationErrorCategory: communityMediaCleanupErrorCategory(verificationError),
      })
    }
    return { kind: "failed" }
  }

  await compensateCandidate(db, bucket, input.botId, input.objectKey, "zero_row")
  return { kind: "not_found" }
}

async function reconcileBotAvatarMedia(
  db: Database,
  bucket: AvatarBucket,
  input: { botId: string; candidates: Array<string | null | undefined> },
): Promise<void> {
  try {
    if (!(await copyCurrentBotAvatarToAlias(db, bucket, input.botId))) {
      log.warn("community_avatar_alias_reconciliation_incomplete", {
        subjectKind: "bot",
        phase: "copy_current",
      })
    }
  } catch (error) {
    log.warn("community_avatar_alias_reconciliation_failed", {
      subjectKind: "bot",
      phase: "copy_current",
      errorCategory: communityMediaCleanupErrorCategory(error),
    })
  }

  for (const candidate of new Set(input.candidates)) {
    try {
      await cleanupBotAvatarCandidate(db, bucket, input.botId, candidate)
    } catch (error) {
      log.warn("community_avatar_child_cleanup_failed", {
        subjectKind: "bot",
        phase: "exact_candidate",
        errorCategory: communityMediaCleanupErrorCategory(error),
      })
    }
  }
}

export function scheduleBotAvatarMediaReconciliation(
  db: Database,
  bucket: AvatarBucket,
  executionCtx: ApiExecutionContextLike | undefined,
  input: { botId: string; candidates: Array<string | null | undefined> },
): Promise<void> {
  const work = reconcileBotAvatarMedia(db, bucket, input)
  if (executionCtx) {
    try {
      executionCtx.waitUntil(work)
    } catch {
      // Non-CF test context
    }
  }
  return work
}
