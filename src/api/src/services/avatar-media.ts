import { CACHE_REVALIDATE, communityBotAvatarUrl, communityUserAvatarUrl, createLogger } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { apiErrorResponse } from "./api-error"
import { API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "./attachment-media"
import type { ApiExecutionContextLike } from "./broadcast"
import {
  buildBotAvatarKey,
  buildBotAvatarObjectKey,
  buildUserAvatarKey,
  buildUserAvatarObjectKey,
  communityMediaCleanupErrorCategory,
  isOwnedBotAvatarObjectKey,
  isOwnedUserAvatarObjectKey,
} from "./media-cleanup"
import {
  uploadCommunityImageFile,
  type ApiServerIconUploadResult,
} from "./server-icon-upload"

const log = createLogger({ service: "api-community-avatar-media" })
const MAX_ALIAS_RECONCILIATION_ATTEMPTS = 3

export type ApiAvatarSubject = { kind: "human" | "bot"; id: string }

type AvatarState = {
  avatarVersion: number
  avatarObjectKey: string | null
}

type AvatarBucket = Pick<R2Bucket, "delete" | "get" | "head" | "put">

type ApiBotAvatarPersistenceOutcome =
  | {
      kind: "persisted"
      avatarVersion: number
      avatarObjectKey: string
      previousObjectKey: string | null
    }
  | { kind: "not_found" }
  | { kind: "failed" }

function aliasKey(subject: ApiAvatarSubject): string {
  return subject.kind === "human"
    ? buildUserAvatarKey(subject.id)
    : buildBotAvatarKey(subject.id)
}

function ownsChild(subject: ApiAvatarSubject, key: string): boolean {
  return subject.kind === "human"
    ? isOwnedUserAvatarObjectKey(key, subject.id)
    : isOwnedBotAvatarObjectKey(key, subject.id)
}

export function resolveAvatarMediaKey(
  subject: ApiAvatarSubject,
  state: AvatarState,
): { kind: "legacy"; key: string } | { kind: "versioned"; key: string; version: number } | { kind: "invalid" } {
  if (state.avatarVersion === 0 && state.avatarObjectKey === null) {
    return { kind: "legacy", key: aliasKey(subject) }
  }
  if (
    state.avatarVersion > 0
    && state.avatarObjectKey !== null
    && ownsChild(subject, state.avatarObjectKey)
  ) {
    return { kind: "versioned", key: state.avatarObjectKey, version: state.avatarVersion }
  }
  return { kind: "invalid" }
}

async function readState(db: Database, subject: ApiAvatarSubject): Promise<AvatarState | null> {
  return subject.kind === "human"
    ? queries.user.getLiveHumanAvatarState(db, subject.id)
    : queries.communityBot.getLiveBotAvatar(db, subject.id)
}

export function handleUserAvatarUpload(
  req: Request,
  bucket: Pick<R2Bucket, "put">,
  userId: string,
): Promise<ApiServerIconUploadResult> {
  return uploadCommunityImageFile(req, bucket, {
    id: userId,
    key: buildUserAvatarObjectKey(userId, crypto.randomUUID()),
    url: communityUserAvatarUrl(userId),
    label: "avatar",
  })
}

function handleBotAvatarUpload(
  req: Request,
  bucket: Pick<R2Bucket, "put">,
  botId: string,
): Promise<ApiServerIconUploadResult> {
  return uploadCommunityImageFile(req, bucket, {
    id: botId,
    key: buildBotAvatarObjectKey(botId, crypto.randomUUID()),
    url: communityBotAvatarUrl(botId),
    label: "avatar",
  })
}

async function copyCurrentToAlias(
  db: Database,
  bucket: AvatarBucket,
  subject: ApiAvatarSubject,
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_ALIAS_RECONCILIATION_ATTEMPTS; attempt += 1) {
    const before = await readState(db, subject)
    const objectKey = before?.avatarObjectKey
    if (!before || before.avatarVersion <= 0 || !objectKey || !ownsChild(subject, objectKey)) {
      return false
    }

    const object = await bucket.get(objectKey)
    if (!object) return false
    const bytes = await object.arrayBuffer()
    await bucket.put(aliasKey(subject), bytes, {
      httpMetadata: object.httpMetadata,
      customMetadata: object.customMetadata,
    })

    const after = await readState(db, subject)
    if (after?.avatarVersion === before.avatarVersion && after.avatarObjectKey === objectKey) {
      return true
    }
  }
  return false
}

export async function ensureAvatarAliasPresent(
  db: Database,
  bucket: AvatarBucket,
  subject: ApiAvatarSubject,
): Promise<boolean> {
  if (await bucket.head(aliasKey(subject))) return true
  if (!(await copyCurrentToAlias(db, bucket, subject))) return false
  return Boolean(await bucket.head(aliasKey(subject)))
}

export async function cleanupAvatarCandidate(
  db: Database,
  bucket: Pick<R2Bucket, "delete">,
  subject: ApiAvatarSubject,
  candidate: string | null | undefined,
): Promise<"deleted" | "retained_current" | "retained_unowned" | "retained_unverified"> {
  if (!candidate || !ownsChild(subject, candidate)) return "retained_unowned"

  let current: AvatarState | null
  try {
    current = await readState(db, subject)
  } catch {
    return "retained_unverified"
  }
  if (current?.avatarObjectKey === candidate) return "retained_current"

  await bucket.delete(candidate)
  return "deleted"
}

async function compensateBotCandidate(
  db: Database,
  bucket: Pick<R2Bucket, "delete">,
  botId: string,
  objectKey: string,
  phase: "zero_row" | "unknown_noncurrent",
): Promise<void> {
  try {
    const outcome = await cleanupAvatarCandidate(
      db,
      bucket,
      { kind: "bot", id: botId },
      objectKey,
    )
    if (outcome === "retained_unverified") {
      log.warn("community_bot_avatar_cleanup_unverified", { phase, objectState: outcome })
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
      await compensateBotCandidate(db, bucket, input.botId, input.objectKey, "unknown_noncurrent")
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

  await compensateBotCandidate(db, bucket, input.botId, input.objectKey, "zero_row")
  return { kind: "not_found" }
}

async function reconcileAvatarMedia(
  db: Database,
  bucket: AvatarBucket,
  input: { subject: ApiAvatarSubject; candidates: Array<string | null | undefined> },
): Promise<void> {
  try {
    if (!(await copyCurrentToAlias(db, bucket, input.subject))) {
      log.warn("community_avatar_alias_reconciliation_incomplete", {
        subjectKind: input.subject.kind,
        phase: "copy_current",
      })
    }
  } catch (error) {
    log.warn("community_avatar_alias_reconciliation_failed", {
      subjectKind: input.subject.kind,
      phase: "copy_current",
      errorCategory: communityMediaCleanupErrorCategory(error),
    })
  }

  for (const candidate of new Set(input.candidates)) {
    try {
      await cleanupAvatarCandidate(db, bucket, input.subject, candidate)
    } catch (error) {
      log.warn("community_avatar_child_cleanup_failed", {
        subjectKind: input.subject.kind,
        phase: "exact_candidate",
        errorCategory: communityMediaCleanupErrorCategory(error),
      })
    }
  }
}

export function scheduleAvatarMediaReconciliation(
  db: Database,
  bucket: AvatarBucket,
  executionCtx: ApiExecutionContextLike | undefined,
  input: { subject: ApiAvatarSubject; candidates: Array<string | null | undefined> },
): Promise<void> {
  const work = reconcileAvatarMedia(db, bucket, input)
  if (executionCtx) {
    try {
      executionCtx.waitUntil(work)
    } catch {
      // Non-CF test context
    }
  }
  return work
}

const PRIVATE_NO_STORE = "private, no-store"

export function resolveAvatarMediaDelivery(
  req: Request,
  subject: ApiAvatarSubject,
  state: AvatarState,
  onInvalid: () => void,
): { kind: "response"; response: Response } | { kind: "media"; key: string; cacheControl: string } {
  const resolved = resolveAvatarMediaKey(subject, state)
  if (resolved.kind === "invalid") {
    onInvalid()
    return { kind: "response", response: apiErrorResponse(404, "avatar_not_found", "not found") }
  }

  const searchParams = new URL(req.url).searchParams
  if (resolved.kind === "versioned") {
    if (searchParams.get("v") !== String(resolved.version)) {
      return {
        kind: "response",
        response: new Response(null, {
          status: 307,
          headers: {
            Location: communityUserAvatarUrl(subject.id, resolved.version),
            "Cache-Control": PRIVATE_NO_STORE,
          },
        }),
      }
    }
  } else if (searchParams.has("v")) {
    return {
      kind: "response",
      response: new Response(null, {
        status: 307,
        headers: {
          Location: communityUserAvatarUrl(subject.id),
          "Cache-Control": PRIVATE_NO_STORE,
        },
      }),
    }
  }

  return {
    kind: "media",
    key: resolved.key,
    cacheControl:
      resolved.kind === "versioned" ? API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE : CACHE_REVALIDATE,
  }
}

export async function uploadAndPublishBotAvatar(
  req: Request,
  db: Database,
  bucket: AvatarBucket,
  executionCtx: ApiExecutionContextLike | undefined,
  input: {
    botId: string
    ownerId: string
    onAliasUnavailable: () => void
    onPublished: (url: string, avatarVersion: number) => void
  },
): Promise<Response> {
  if (!(await queries.communityBot.getBotOwnedBy(db, input.botId, input.ownerId))) {
    return apiErrorResponse(404, "bot_not_found", "bot not found")
  }

  const upload = await handleBotAvatarUpload(req, bucket, input.botId)
  if (!upload.ok) {
    const code = upload.status === 413 ? "avatar_too_large" : "invalid_avatar_upload"
    return apiErrorResponse(upload.status, code, upload.error)
  }

  const persisted = await persistUploadedBotAvatar(db, bucket, {
    botId: input.botId,
    ownerId: input.ownerId,
    objectKey: upload.key,
  })
  if (persisted.kind === "not_found") return apiErrorResponse(404, "bot_not_found", "bot not found")
  if (persisted.kind === "failed") return Response.json({ error: "internal error" }, { status: 500 })

  const subject: ApiAvatarSubject = { kind: "bot", id: input.botId }
  if (!(await ensureAvatarAliasPresent(db, bucket, subject))) {
    input.onAliasUnavailable()
    return Response.json({ error: "internal error" }, { status: 500 })
  }
  void scheduleAvatarMediaReconciliation(db, bucket, executionCtx, {
    subject,
    candidates: [persisted.previousObjectKey, persisted.avatarObjectKey],
  })

  const url = communityUserAvatarUrl(input.botId, persisted.avatarVersion)
  input.onPublished(url, persisted.avatarVersion)
  return Response.json({ url, avatarVersion: persisted.avatarVersion }, { status: 200 })
}
