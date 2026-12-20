import { createLogger, isProtectedBuiltinMemeR2Key } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { ApiExecutionContextLike } from "./broadcast"

const log = createLogger({ service: "api-community-media-cleanup" })

const API_COMMUNITY_MEDIA_DELETE_BATCH_SIZE = 1000

export type ApiMediaCleanupErrorCategory = "Error" | "TypeError" | "NonError"

export interface ApiMediaCleanupWarning {
  event: string
  fields: Record<string, string | number>
}

export function buildServerIconKey(serverId: string, fileId: string): string {
  return `server-icon/${serverId}/${fileId}`
}

export function isOwnedServerIconKey(key: string, serverId: string): boolean {
  const prefix = `server-icon/${serverId}/`
  if (!key.startsWith(prefix)) return false
  const suffix = key.slice(prefix.length)
  return suffix.length > 0 && !suffix.includes("/")
}

export function buildUserAvatarKey(userId: string): string {
  return `user-avatar/${userId}`
}

export function buildUserAvatarObjectKey(userId: string, fileId: string): string {
  return `${buildUserAvatarKey(userId)}/objects/${fileId}`
}

export function isOwnedUserAvatarObjectKey(key: string, userId: string): boolean {
  const prefix = `${buildUserAvatarKey(userId)}/objects/`
  const suffix = key.startsWith(prefix) ? key.slice(prefix.length) : ""
  return suffix.length > 0 && !suffix.includes("/")
}

export function buildBotAvatarKey(botId: string): string {
  return `bot-avatar/${botId}`
}

export function buildBotAvatarObjectKey(botId: string, fileId: string): string {
  return `${buildBotAvatarKey(botId)}/objects/${fileId}`
}

export function isOwnedBotAvatarObjectKey(key: string, botId: string): boolean {
  const prefix = `${buildBotAvatarKey(botId)}/objects/`
  const suffix = key.startsWith(prefix) ? key.slice(prefix.length) : ""
  return suffix.length > 0 && !suffix.includes("/")
}

export function communityMediaCleanupErrorCategory(error: unknown): ApiMediaCleanupErrorCategory {
  if (error instanceof TypeError) return "TypeError"
  if (error instanceof Error) return "Error"
  return "NonError"
}

function normalizeCommunityMediaKeys(keys: string[]): string[] {
  return [...new Set(keys.filter((key) => key.length > 0 && !isProtectedBuiltinMemeR2Key(key)))]
}

export async function deleteCommunityMediaObjects(
  bucket: Pick<R2Bucket, "delete">,
  keys: string[],
): Promise<void> {
  const normalized = normalizeCommunityMediaKeys(keys)
  for (
    let offset = 0;
    offset < normalized.length;
    offset += API_COMMUNITY_MEDIA_DELETE_BATCH_SIZE
  ) {
    await bucket.delete(normalized.slice(offset, offset + API_COMMUNITY_MEDIA_DELETE_BATCH_SIZE))
  }
}

export function scheduleCommunityMediaCleanup(
  bucket: Pick<R2Bucket, "delete">,
  executionContext: ApiExecutionContextLike | undefined,
  input: { keys: string[]; warning: ApiMediaCleanupWarning; db?: Database },
): void {
  const keys = normalizeCommunityMediaKeys(input.keys)
  if (keys.length === 0) return

  let warned = false
  const warnOnce = (error: unknown) => {
    const errorCategory = communityMediaCleanupErrorCategory(error)
    if (!warned) {
      warned = true
      log.warn(input.warning.event, {
        ...input.warning.fields,
        keyCount: keys.length,
        errorCategory,
      })
    }
    return errorCategory
  }

  const cleanup = deleteCommunityMediaObjects(bucket, keys).catch(async (error) => {
    const errorCategory = warnOnce(error)
    if (!input.db) return
    try {
      await queries.reliability.enqueuePendingMediaCleanupKeys(input.db, keys, {
        lastError: errorCategory,
      })
    } catch (enqueueError) {
      log.warn("community_media_cleanup_enqueue_failed", {
        ...input.warning.fields,
        keyCount: keys.length,
        errorCategory: communityMediaCleanupErrorCategory(enqueueError),
      })
    }
  })

  if (!executionContext) {
    void cleanup
    return
  }

  try {
    executionContext.waitUntil(cleanup)
  } catch (error) {
    warnOnce(error)
  }
}

export async function cleanupOrEnqueueCommunityMedia(
  db: Database,
  bucket: Pick<R2Bucket, "delete"> | undefined,
  executionContext: ApiExecutionContextLike | undefined,
  input: { keys: string[] | undefined; warning: ApiMediaCleanupWarning },
): Promise<void> {
  const keys = normalizeCommunityMediaKeys(input.keys ?? [])
  if (keys.length === 0 || !bucket) return
  if (executionContext) {
    scheduleCommunityMediaCleanup(bucket, executionContext, { db, keys, warning: input.warning })
    return
  }
  await queries.reliability
    .enqueuePendingMediaCleanupKeys(db, keys, { lastError: "context_unavailable" })
    .catch(() => undefined)
}

export async function cleanupUnreferencedCommunityMediaKeys(
  db: Database,
  bucket: Pick<R2Bucket, "delete">,
  input: {
    keys: readonly string[]
    refCheckFailedEvent: string
    r2DeleteFailedEvent: string
    fields?: Record<string, string | number>
  },
): Promise<void> {
  const uniqueKeys = normalizeCommunityMediaKeys([...input.keys])
  if (uniqueKeys.length === 0) return

  const enqueueOnError = async (event: string, keys: string[], error: unknown) => {
    const errorCategory = communityMediaCleanupErrorCategory(error)
    log.warn(event, { ...input.fields, keyCount: keys.length, errorCategory })
    await queries.reliability
      .enqueuePendingMediaCleanupKeys(db, keys, { lastError: errorCategory })
      .catch(() => undefined)
  }

  let unreferenced: string[]
  try {
    const referenced = await queries.reliability.findReferencedAttachmentMediaKeys(db, uniqueKeys)
    unreferenced = uniqueKeys.filter((key) => !referenced.has(key))
  } catch (refError) {
    await enqueueOnError(input.refCheckFailedEvent, uniqueKeys, refError)
    return
  }

  if (unreferenced.length === 0) return
  try {
    await deleteCommunityMediaObjects(bucket, unreferenced)
  } catch (r2Error) {
    await enqueueOnError(input.r2DeleteFailedEvent, unreferenced, r2Error)
  }
}
