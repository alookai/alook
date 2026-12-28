import { createLogger, runBoundedSettled, runBoundedTasks, WS_EVENTS } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { closeAccountBilling, type ApiStripeEnv } from "./account-deletion-billing"
import {
  revokeProviderAccount,
  unsubscribeResendContact,
  type ApiProviderRevocationEnv,
} from "./account-deletion-providers"
import {
  buildBotSoftDeleteFanoutTasks,
  type BotSoftDeleteSnapshot,
} from "./bot-fanout"
import { pushBotEventToMachine } from "./bot-push"
import {
  BULK_BROADCAST_MAX_ACTIVE,
  type ApiExecutionContextLike,
} from "./broadcast"
import { getPrimaryDb } from "./db"
import {
  broadcastDeliveriesSafe,
  fanOutToChannel,
  fanOutToUsers,
  fanoutServerMemberRemoval,
} from "./fanout"
import { forceCloseCommunityMachinesByDoNames } from "./machine-disconnect"
import {
  cleanupUnreferencedCommunityMediaKeys,
  deleteCommunityMediaObjects,
} from "./media-cleanup"
import {
  revokeUserSessionsInWsDo,
  type ApiWsDoEnv,
} from "./ws-do-client"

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

async function runBoundedStrict(
  tasks: ReadonlyArray<() => Promise<unknown>>,
  maxConcurrency: number,
): Promise<void> {
  await runBoundedTasks(tasks, maxConcurrency)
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

async function deleteAccountStorage(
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

interface AccountDeletionPreFanout {
  ownerServerIds: string[]
  ownerGroupDmChannelIds: string[]
  ownerDirectPeers: string[]
  bots: Array<{
    botId: string
    snapshot: BotSoftDeleteSnapshot
    priorFriendPeers: string[]
  }>
}

async function snapshotPreDeletionFanout(
  db: Database,
  userId: string,
): Promise<AccountDeletionPreFanout> {
  const ownedBotIds = await queries.communityMachine.listOwnedBotIds(db, userId)
  const allIdentityIds = [userId, ...ownedBotIds]
  const [serversByUser, peersByUser, groupDmsByUser, schedulesByCreator] = await Promise.all([
    queries.communityMember.listServerIdsForUsers(db, allIdentityIds),
    queries.communityFriendship.listDirectPresencePeersForUsers(db, allIdentityIds),
    queries.communityGroupDm.listGroupDmChannelIdsForUsers(db, allIdentityIds),
    ownedBotIds.length > 0
      ? queries.accountDeletion.listOwnerScheduleEventIdsByCreator(db, userId)
      : Promise.resolve(new Map<string, string[]>()),
  ])
  return {
    ownerServerIds: serversByUser.get(userId) ?? [],
    ownerGroupDmChannelIds: groupDmsByUser.get(userId) ?? [],
    ownerDirectPeers: peersByUser.get(userId)?.allPeerIds ?? [],
    bots: ownedBotIds.map((botId) => {
      const peerSnap = peersByUser.get(botId)
      return {
        botId,
        priorFriendPeers: peerSnap?.friendIds ?? [],
        snapshot: {
          priorMemberships: serversByUser.get(botId) ?? [],
          priorFollows: [],
          priorGroupDmChannelIds: groupDmsByUser.get(botId) ?? [],
          priorDirectPeers: peerSnap?.allPeerIds ?? [],
          priorScheduleEventIds: schedulesByCreator.get(botId) ?? [],
        },
      }
    }),
  }
}

function scheduleAfterCommit(
  env: ApiAccountDeletionEnv,
  executionContext: ApiExecutionContextLike | undefined,
  snapshot: queries.accountDeletion.AccountDeletionSnapshot,
  readStateRevisions: Array<{ userId: string; revision: number }>,
  preFanout: AccountDeletionPreFanout,
): void {
  const broadcastDeps = { env, executionCtx: executionContext }
  const fanoutDeps = { env, db: getPrimaryDb(env.DB), executionCtx: executionContext }
  const userId = snapshot.identity.id
  const ownedServerIds = new Set(snapshot.ownedServers.map((server) => server.id))
  const deletedIdentityIds = new Set(snapshot.identities.map((identity) => identity.id))
  const readStateDeliveries = readStateRevisions.map((revision) => ({
    userId: revision.userId,
    event: {
      type: WS_EVENTS.READ_STATE_ADVANCED,
      revision: revision.revision,
      inboxChanged: true as const,
    },
  }))
  const leafTasks: Array<() => Promise<unknown>> = [
    () => unsubscribeResendContact(env, snapshot.identity.email),
    ...snapshot.botBindings.map(
      (binding) => () =>
        pushBotEventToMachine(env, binding.machineId, {
          type: "bot:removed",
          botId: binding.botId,
          reason: "deleted",
        }),
    ),
    ...(readStateDeliveries.length > 0
      ? [() => broadcastDeliveriesSafe(broadcastDeps, readStateDeliveries)]
      : []),
    ...snapshot.providers
      .filter((provider) => provider.providerId !== "apple")
      .map((provider) => () => revokeProviderAccount(env, provider)),
  ]
  const ownerNonOwnedServers = preFanout.ownerServerIds.filter((sid) => !ownedServerIds.has(sid))
  const ownerDirectPeers = preFanout.ownerDirectPeers.filter((uid) => !deletedIdentityIds.has(uid))
  const botFanoutTasks: Array<() => Promise<unknown>> = []
  for (const bot of preFanout.bots) {
    const filteredSnapshot: BotSoftDeleteSnapshot = {
      ...bot.snapshot,
      priorMemberships: bot.snapshot.priorMemberships.filter((sid) => !ownedServerIds.has(sid)),
      priorDirectPeers: bot.snapshot.priorDirectPeers.filter((uid) => !deletedIdentityIds.has(uid)),
    }
    botFanoutTasks.push(
      ...buildBotSoftDeleteFanoutTasks(fanoutDeps, {
        botId: bot.botId,
        ownerId: userId,
        snapshot: filteredSnapshot,
        skipOwnerDeliveries: true,
      }),
    )
    const friendPeers = bot.priorFriendPeers.filter((uid) => !deletedIdentityIds.has(uid))
    if (friendPeers.length > 0) {
      botFanoutTasks.push(() =>
        fanOutToUsers(broadcastDeps, friendPeers, {
          type: WS_EVENTS.STATUS_UPDATE,
          userId: bot.botId,
          statusEmoji: null,
          statusText: null,
        }),
      )
    }
  }
  const serverFanoutTasks: Array<() => Promise<unknown>> = [
    ...snapshot.ownedServers.map(
      (server) => () =>
        fanOutToUsers(broadcastDeps, server.memberIds, {
          type: WS_EVENTS.SERVER_DELETE,
          serverId: server.id,
        }),
    ),
    ...ownerNonOwnedServers.map(
      (serverId) => () =>
        fanoutServerMemberRemoval(fanoutDeps, {
          serverId,
          removedUserIds: [userId],
          removedBotFollows: [],
        }),
    ),
    ...preFanout.ownerGroupDmChannelIds.map(
      (channelId) => () =>
        fanOutToChannel(fanoutDeps, channelId, {
          type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
          channelId,
          serverId: null,
          userId,
          relation: "access",
          present: false,
        }),
    ),
    ...(ownerDirectPeers.length > 0
      ? [() =>
          fanOutToUsers(broadcastDeps, ownerDirectPeers, {
            type: WS_EVENTS.PRESENCE_UPDATE,
            userId,
            online: false,
          })]
      : []),
    ...botFanoutTasks,
  ]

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
  await cleanupUnreferencedCommunityMediaKeys(db, env.COMMUNITY_MEDIA, {
    keys: candidateMemeMediaKeys,
    refCheckFailedEvent: "account_deletion_meme_ref_check_failed",
    r2DeleteFailedEvent: "account_deletion_meme_r2_cleanup_failed",
  })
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
    const preFanout = await snapshotPreDeletionFanout(finalDb, userId)
    await queries.accountDeletion.beginAccountDeletion(finalDb, userId)
    started = true
    const firstSnapshot = await queries.accountDeletion.getAccountDeletionSnapshot(db, userId)
    if (!firstSnapshot) return { kind: "missing" }
    const allOwnerBotIds = [...new Set(firstSnapshot.botBindings.map((binding) => binding.botId))]
    await forceCloseCommunityMachinesByDoNames(env, firstSnapshot.machineDoNames, {
      required: true,
      reason: "machine_deleted",
      deletedBotIds: () => (allOwnerBotIds.length > 0 ? allOwnerBotIds : undefined),
    })
    await revokeUserSessionsInWsDo(env, userId)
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
      scheduleAfterCommit(env, executionContext, finalSnapshot, [], preFanout)
      return { kind: "deleted" }
    }
    if (!deletion.deleted) {
      const verifyDb = getPrimaryDb(env.DB)
      const remaining = await queries.user.getUserInternal(verifyDb, userId)
      if (remaining) return { kind: "pending" }
    }

    await cleanupAccountDeletionMemeMedia(finalDb, env, candidateMemeMediaKeys)

    scheduleAfterCommit(env, executionContext, finalSnapshot, deletion.readStateRevisions, preFanout)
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
