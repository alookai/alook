import { createLogger, WS_EVENTS } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { closeAccountBilling, type ApiStripeEnv } from "./account-deletion-billing"
import {
  revokeProviderAccount,
  unsubscribeResendContact,
  type ApiProviderRevocationEnv,
} from "./account-deletion-providers"
import { pushBotEventToMachine } from "./bot-push"
import {
  BULK_BROADCAST_MAX_ACTIVE,
  type ApiExecutionContextLike,
} from "./broadcast"
import { getPrimaryDb } from "./db"
import { broadcastToUserSafe, fanOutToUsers } from "./fanout"
import { forceCloseCommunityMachinesByDoNames } from "./machine-disconnect"
import {
  communityMediaCleanupErrorCategory,
  deleteCommunityMediaObjects,
} from "./media-cleanup"
import type { ApiWsDoEnv } from "./ws-do-client"

const log = createLogger({ service: "api-account-deletion" })

const WORKERS_MAX_CONNECTIONS = 6
const SERVER_FANOUT_MAX_CONCURRENCY = Math.max(
  1,
  Math.floor(WORKERS_MAX_CONNECTIONS / BULK_BROADCAST_MAX_ACTIVE),
)

export interface ApiAccountDeletionEnv
  extends ApiWsDoEnv,
    ApiStripeEnv,
    ApiProviderRevocationEnv {
  DB: D1Database
  COMMUNITY_MEDIA: Pick<R2Bucket, "delete" | "list">
  BUG_REPORTS: Pick<R2Bucket, "delete" | "list">
}

export type ApiExecuteAccountDeletionResult =
  | { kind: "deleted" }
  | { kind: "missing" }
  | { kind: "failed" }
  | { kind: "pending" }

async function runBoundedSettled(
  tasks: ReadonlyArray<() => Promise<unknown>>,
  maxConcurrency: number,
): Promise<number> {
  if (tasks.length === 0) return 0
  let failures = 0
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(maxConcurrency, tasks.length) }, async () => {
      while (next < tasks.length) {
        const index = next++
        try {
          await tasks[index]!()
        } catch {
          failures += 1
        }
      }
    }),
  )
  return failures
}

async function runBoundedStrict(
  tasks: ReadonlyArray<() => Promise<unknown>>,
  maxConcurrency: number,
): Promise<void> {
  if (tasks.length === 0) return
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(maxConcurrency, tasks.length) }, async () => {
      while (next < tasks.length) {
        const index = next++
        await tasks[index]!()
      }
    }),
  )
}

async function listAccountDeletionPrefix(
  bucket: Pick<R2Bucket, "list">,
  prefix: string,
): Promise<string[]> {
  const keys: string[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, cursor })
    keys.push(...page.objects.map((object) => object.key))
    if (page.truncated) {
      if (!page.cursor) throw new Error("R2 prefix listing returned no cursor")
      cursor = page.cursor
    } else {
      cursor = undefined
    }
  } while (cursor)
  return keys
}

async function deleteBucketSnapshot(
  bucket: Pick<R2Bucket, "delete" | "list">,
  exactKeys: string[],
  prefixes: string[],
): Promise<void> {
  const listed: string[] = []
  for (const prefix of prefixes) {
    listed.push(...(await listAccountDeletionPrefix(bucket, prefix)))
  }
  await deleteCommunityMediaObjects(bucket, [...exactKeys, ...listed])
}

export async function deleteAccountStorage(
  env: Pick<ApiAccountDeletionEnv, "COMMUNITY_MEDIA" | "BUG_REPORTS">,
  snapshot: queries.accountDeletion.AccountDeletionSnapshot,
): Promise<void> {
  await deleteBucketSnapshot(
    env.COMMUNITY_MEDIA,
    snapshot.media.communityExactKeys,
    snapshot.media.communityPrefixes,
  )
  await deleteBucketSnapshot(
    env.BUG_REPORTS,
    snapshot.media.bugReportExactKeys,
    snapshot.media.bugReportPrefixes,
  )
}

function scheduleAfterCommit(
  env: ApiAccountDeletionEnv,
  executionContext: ApiExecutionContextLike | undefined,
  snapshot: queries.accountDeletion.AccountDeletionSnapshot,
  readStateRevisions: Array<{ userId: string; revision: number }>,
): void {
  const broadcastDeps = { env, executionCtx: executionContext }
  const leafTasks: Array<() => Promise<unknown>> = [
    () => unsubscribeResendContact(env, snapshot.identity.email),
    ...snapshot.botBindings.map(
      (binding) => () =>
        pushBotEventToMachine(env, binding.machineId, {
          type: "bot:removed",
          botId: binding.botId,
        }),
    ),
    ...readStateRevisions.map(
      (revision) => () =>
        broadcastToUserSafe(broadcastDeps, revision.userId, {
          type: WS_EVENTS.READ_STATE_ADVANCED,
          revision: revision.revision,
          inboxChanged: true,
        }),
    ),
    ...snapshot.providers
      .filter((provider) => provider.providerId !== "apple")
      .map((provider) => () => revokeProviderAccount(env, provider)),
  ]
  const serverFanoutTasks: Array<() => Promise<unknown>> = snapshot.ownedServers.map(
    (server) => () =>
      fanOutToUsers(broadcastDeps, server.memberIds, {
        type: WS_EVENTS.SERVER_DELETE,
        serverId: server.id,
      }),
  )

  const work = (async () => {
    const leafFailures = await runBoundedSettled(leafTasks, WORKERS_MAX_CONNECTIONS)
    const serverFailures = await runBoundedSettled(serverFanoutTasks, SERVER_FANOUT_MAX_CONCURRENCY)
    const failures = leafFailures + serverFailures
    if (failures > 0) {
      log.warn("account_deletion_post_commit_effects_failed", { failures })
    }
  })()

  if (executionContext) {
    try {
      executionContext.waitUntil(work)
    } catch {
      log.warn("account_deletion_wait_until_unavailable")
    }
  }
}

async function cleanupAccountDeletionMemeMedia(
  db: Database,
  env: Pick<ApiAccountDeletionEnv, "COMMUNITY_MEDIA">,
  candidateMemeMediaKeys: readonly string[],
): Promise<void> {
  if (candidateMemeMediaKeys.length === 0) return
  try {
    const stillReferenced = await queries.reliability.findReferencedAttachmentMediaKeys(
      db,
      candidateMemeMediaKeys,
    )
    const orphanedMemeKeys = candidateMemeMediaKeys.filter((key) => !stillReferenced.has(key))
    if (orphanedMemeKeys.length === 0) return
    try {
      await deleteCommunityMediaObjects(env.COMMUNITY_MEDIA, orphanedMemeKeys)
    } catch (r2Error) {
      const errorCategory = communityMediaCleanupErrorCategory(r2Error)
      log.warn("account_deletion_meme_r2_cleanup_failed", {
        keyCount: orphanedMemeKeys.length,
        errorCategory,
      })
      await queries.reliability
        .enqueuePendingMediaCleanupKeys(db, orphanedMemeKeys, {
          lastError: errorCategory,
        })
        .catch(() => undefined)
    }
  } catch (refError) {
    const errorCategory = communityMediaCleanupErrorCategory(refError)
    log.warn("account_deletion_meme_ref_check_failed", {
      keyCount: candidateMemeMediaKeys.length,
      errorCategory,
    })
    await queries.reliability
      .enqueuePendingMediaCleanupKeys(db, candidateMemeMediaKeys, {
        lastError: errorCategory,
      })
      .catch(() => undefined)
  }
}

export async function executeAccountDeletion(
  db: Database,
  env: ApiAccountDeletionEnv,
  executionContext: ApiExecutionContextLike | undefined,
  userId: string,
): Promise<ApiExecuteAccountDeletionResult> {
  let started = false
  try {
    const finalDb = getPrimaryDb(env.DB)
    await queries.accountDeletion.beginAccountDeletion(finalDb, userId)
    started = true
    const firstSnapshot = await queries.accountDeletion.getAccountDeletionSnapshot(db, userId)
    if (!firstSnapshot) return { kind: "missing" }
    await forceCloseCommunityMachinesByDoNames(env, firstSnapshot.machineDoNames, true)
    await closeAccountBilling(finalDb, env, userId)
    const finalSnapshot = await queries.accountDeletion.getAccountDeletionSnapshot(finalDb, userId)
    if (!finalSnapshot) {
      await deleteAccountStorage(env, firstSnapshot)
      return { kind: "missing" }
    }
    await runBoundedStrict(
      finalSnapshot.providers
        .filter((provider) => provider.providerId === "apple")
        .map((provider) => () => revokeProviderAccount(env, provider)),
      WORKERS_MAX_CONNECTIONS,
    )
    await deleteAccountStorage(env, firstSnapshot)
    await deleteAccountStorage(env, finalSnapshot)

    const candidateMemeMediaKeys =
      typeof queries.communityMeme?.listOwnedMemeMediaKeysForAccount === "function"
        ? await queries.communityMeme.listOwnedMemeMediaKeysForAccount(finalDb, userId)
        : []

    let deletion: Awaited<ReturnType<typeof queries.accountDeletion.deleteAccountRows>>
    try {
      deletion = await queries.accountDeletion.deleteAccountRows(finalDb, finalSnapshot)
    } catch (error) {
      const verifyDb = getPrimaryDb(env.DB)
      const remaining = await queries.user.getUserInternal(verifyDb, userId)
      if (remaining) throw error
      await cleanupAccountDeletionMemeMedia(verifyDb, env, candidateMemeMediaKeys)
      scheduleAfterCommit(env, executionContext, finalSnapshot, [])
      return { kind: "deleted" }
    }
    if (!deletion.deleted) {
      const verifyDb = getPrimaryDb(env.DB)
      const remaining = await queries.user.getUserInternal(verifyDb, userId)
      if (remaining) return { kind: "pending" }
    }

    await cleanupAccountDeletionMemeMedia(finalDb, env, candidateMemeMediaKeys)

    scheduleAfterCommit(env, executionContext, finalSnapshot, deletion.readStateRevisions)
    return { kind: "deleted" }
  } catch (error) {
    log.warn("account_deletion_failed", {
      errorCategory: error instanceof Error ? error.name : "NonError",
    })
    if (!started) {
      const remaining = await queries.user
        .getUserInternal(getPrimaryDb(env.DB), userId)
        .catch(() => null)
      started = remaining?.deletedAt != null
    }
    return { kind: started ? "pending" : "failed" }
  }
}
