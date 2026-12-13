import { createLogger, queries, WS_EVENTS, type Database } from "@alook/shared"
import type { ApiEnv } from "../../types"
import { closeAccountBilling } from "../billing/service"
import { forceCloseCommunityMachinesByDoNames } from "../billing/reconcile"
import { pushBotEventToMachine } from "../bot-push"
import type { ApiExecutionContextLike } from "../broadcast"
import { getPrimaryDb } from "../db"
import { broadcastToUserSafe, fanOutToUsers } from "../fanout"
import { unsubscribeResendContact } from "../resend-contacts"
import { revokeProviderAccount } from "./provider-revocation"
import { deleteAccountStorage } from "./storage"

const log = createLogger({ service: "account-deletion" })

const POST_COMMIT_CONCURRENCY = 2
const APPLE_REVOKE_CONCURRENCY = 4

export type ApiExecuteAccountDeletionResult =
  | { kind: "deleted" }
  | { kind: "missing" }
  | { kind: "failed" }
  | { kind: "pending" }

async function settleWithConcurrency(
  tasks: Array<() => Promise<unknown>>,
  limit: number,
): Promise<PromiseSettledResult<unknown>[]> {
  const results: PromiseSettledResult<unknown>[] = new Array(tasks.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (nextIndex < tasks.length) {
      const idx = nextIndex
      nextIndex += 1
      try {
        results[idx] = { status: "fulfilled", value: await tasks[idx]!() }
      } catch (reason) {
        results[idx] = { status: "rejected", reason }
      }
    }
  })
  await Promise.all(workers)
  return results
}

function scheduleAfterCommit(
  env: ApiEnv,
  executionContext: ApiExecutionContextLike | undefined,
  snapshot: queries.accountDeletion.AccountDeletionSnapshot,
  readStateRevisions: Array<{ userId: string; revision: number }>,
): void {
  const tasks: Array<() => Promise<unknown>> = [
    () => unsubscribeResendContact(env, snapshot.identity.email),
    ...snapshot.botBindings.map(
      (binding) => () =>
        pushBotEventToMachine(env, binding.machineId, {
          type: "bot:removed",
          botId: binding.botId,
        }),
    ),
    ...snapshot.ownedServers.map(
      (server) => () =>
        fanOutToUsers({ env }, server.memberIds, {
          type: WS_EVENTS.SERVER_DELETE,
          serverId: server.id,
        }),
    ),
    ...readStateRevisions.map(
      (revision) => () =>
        broadcastToUserSafe({ env }, revision.userId, {
          type: WS_EVENTS.READ_STATE_ADVANCED,
          revision: revision.revision,
          inboxChanged: true,
        }),
    ),
    ...snapshot.providers
      .filter((provider) => provider.providerId !== "apple")
      .map((provider) => () => revokeProviderAccount(env, provider)),
  ]
  const work = settleWithConcurrency(tasks, POST_COMMIT_CONCURRENCY).then((results) => {
    const failures = results.filter((result) => result.status === "rejected").length
    if (failures > 0) log.warn("account_deletion_post_commit_effects_failed", { failures })
  })
  try {
    executionContext?.waitUntil(work)
  } catch {
    log.warn("account_deletion_wait_until_unavailable")
  }
}

export async function executeAccountDeletion(
  db: Database,
  env: ApiEnv,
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
    const appleProviders = finalSnapshot.providers.filter((provider) => provider.providerId === "apple")
    if (appleProviders.length > 0) {
      const appleResults = await settleWithConcurrency(
        appleProviders.map((provider) => () => revokeProviderAccount(env, provider)),
        APPLE_REVOKE_CONCURRENCY,
      )
      const firstRejected = appleResults.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      )
      if (firstRejected) throw firstRejected.reason
    }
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
      const remaining = await queries.user.getUserInternal(getPrimaryDb(env.DB), userId).catch(() => null)
      started = remaining?.deletedAt != null
    }
    return { kind: started ? "pending" : "failed" }
  }
}
