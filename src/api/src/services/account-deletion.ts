import { createLogger, queries, WS_EVENTS, type Database } from "@alook/shared"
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
import { deleteCommunityMediaObjects } from "./media-cleanup"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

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

export async function forceCloseCommunityMachineByDoName(
  env: ApiWsDoEnv,
  doName: string,
  required = false,
): Promise<void> {
  const path = `/community-machine/${encodeURIComponent(doName)}/force-close`
  try {
    const res = await wsDoFetch(env, path, { method: "POST" }, { label: doName })
    if (!res.ok) {
      log.warn("force_close_non_ok", { status: res.status, doName })
      if (required) throw new Error("Machine disconnect failed")
    }
  } catch (err) {
    log.warn("force_close_fetch_failed", { err: String(err), doName })
    if (required) throw err
  }
}

export async function forceCloseCommunityMachinesByDoNames(
  env: ApiWsDoEnv,
  doNames: readonly string[],
  required = false,
): Promise<void> {
  await runBoundedStrict(
    doNames.map((name) => () => forceCloseCommunityMachineByDoName(env, name, required)),
    WORKERS_MAX_CONNECTIONS,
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

    let deletion: Awaited<ReturnType<typeof queries.accountDeletion.deleteAccountRows>>
    try {
      deletion = await queries.accountDeletion.deleteAccountRows(finalDb, finalSnapshot)
    } catch (error) {
      const remaining = await queries.user.getUserInternal(getPrimaryDb(env.DB), userId)
      if (remaining) throw error
      scheduleAfterCommit(env, executionContext, finalSnapshot, [])
      return { kind: "deleted" }
    }
    if (!deletion.deleted) {
      const remaining = await queries.user.getUserInternal(getPrimaryDb(env.DB), userId)
      if (remaining) return { kind: "pending" }
    }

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
