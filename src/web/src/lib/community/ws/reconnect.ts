import { refreshForumPostCounts } from "@/hooks/community/use-forum-post-counts"
import { reconcileCommunityServerRail } from "./server-rail-reconciliation"

import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { getCommunityRuntime, readCurrentCommunityChannelMeta } from "@/stores/community/runtime"
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query"
import {
  communityKeys,
  isBotScopedKey,
  isBotTaskDetailKey,
  isChannelScopedKey,
  isCommunityServerDetailQueryKey,
  isCommunityServerIdSegment,
  isProfileCardKey,
  isServerScopedKey,
  isSidebarFollowingBotsKey,
} from "@/lib/query-keys"

import { reconcileForumSidebarNotifyMemberships } from "@/hooks/community/use-forum-sidebar-threads"
import { clearAllTypingIndicators } from "@/lib/community/messages/typing"
import { communityWsReconnectPolicies } from "@/lib/community/ws/registry"
import { userProfileQueryFn } from "@/hooks/community/use-user-profile"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { reconcileFocusedMessageQueries } from "@/lib/community/messages/message-reconcile"
import { recoverActiveConversationEntries } from "@/lib/community/navigation/conversation-entry"
import { isNonRetriableCommunityReadError } from "@/lib/community/navigation/conversation-read"
import { reconcileAccountReadState } from "@/lib/community/ws/read-state-reconciliation"
import { accountAttentionMatchesReadState, reconcileAccountAttention } from "@/hooks/community/use-account-attention"
import { reconcileNotificationSettings } from "@/hooks/community/use-notification-settings"
import {
  isBotTaskDetailQueryNotFound,
  scheduleBotTaskDetailNewestRefresh,
} from "@/lib/community/ws/bot-task-detail-refresh"
import {
  consumeReconnectBoundaryForegroundRuns,
  findReusableForegroundRun,
  FOREGROUND_RECONCILE_DEDUP_WINDOW_MS,
  noteCommunityWsDisconnect,
  recordForegroundRun,
  reuseOrRunForegroundTask,
} from "./foreground-reconcile-runs"
import {
  scrubReconnectChannelBotCaches,
  scrubReconnectProfileCards,
  scrubReconnectServerBotCaches,
} from "./reconnect-bot-scrub"
import {
  type CommunityWsReconcilePolicy,
} from "@/lib/community/ws/ws-connection-types"

export { FOREGROUND_RECONCILE_DEDUP_WINDOW_MS, noteCommunityWsDisconnect }

const RESET_POLICIES = new Set<CommunityWsReconcilePolicy>([
  "ephemeral-typing",
])

const FOCUSED_POLICIES = new Set<CommunityWsReconcilePolicy>([
  "focused-messages",
  "focused-opener",
  "focused-channel-roster",
  "focused-pins",
  "focused-following-bots",
  "focused-threads",
])

const VISIBLE_LIST_POLICIES = new Set<CommunityWsReconcilePolicy>([
  "inbox-dms",
  "server-rail",
  "all-cached-servers",
])

const BACKGROUND_RECONCILE_CONCURRENCY = 3
const DEFAULT_RECONNECT_BACKGROUND_JITTER_MAX_MS = 1500

type FocusedSubscription = {
  channelId?: string | null
  secondaryChannelId?: string | null
  dmConversationId?: string | null
}

function hasActiveQuery(queryClient: QueryClient, queryKey: QueryKey, exact = false) {
  return queryClient.getQueryCache().findAll({ queryKey, exact, type: "active" }).length > 0
}

function canRunForegroundReconcile(queryClient: QueryClient) {
  return !(typeof navigator !== "undefined" && navigator.onLine === false)
    && getCommunityRuntime(queryClient).lifecycle.get().active
}

function assertAllSettled(
  settled: readonly PromiseSettledResult<unknown>[],
  errorMessage: string,
) {
  if (settled.some((result) => result.status === "rejected")) {
    throw new Error(errorMessage)
  }
}

async function settleOrThrow(tasks: readonly Promise<unknown>[], errorMessage: string) {
  if (tasks.length === 0) return
  assertAllSettled(await Promise.allSettled(tasks), errorMessage)
}

function invalidateQueryKey(
  queryClient: QueryClient,
  queryKey: QueryKey,
  refetchType: "active" | "none",
  exact?: boolean,
  cancelRefetch?: boolean,
) {
  const filters = {
    queryKey,
    ...(exact !== undefined ? { exact } : {}),
    refetchType,
  }
  return cancelRefetch === undefined
    ? queryClient.invalidateQueries(filters)
    : queryClient.invalidateQueries(filters, { cancelRefetch })
}

function runDedupedForegroundTask(
  queryClient: QueryClient,
  key: string,
  scopeKey: string,
  work: () => Promise<void>,
) {
  return reuseOrRunForegroundTask(queryClient, key, scopeKey, () =>
    recordForegroundRun(queryClient, key, scopeKey, work),
  )
}

function reconcileBotTaskDetailQueries(
  queryClient: QueryClient,
  options?: { markInactiveStale?: boolean },
) {
  for (const query of queryClient.getQueryCache().getAll()) {
    if (!isBotTaskDetailKey(query.queryKey)) continue
    if (isBotTaskDetailQueryNotFound(query)) continue
    if (query.getObserversCount() > 0) {
      scheduleBotTaskDetailNewestRefresh(queryClient, query.queryKey[2], { delayMs: 500 })
    } else if (options?.markInactiveStale) {
      void invalidateQueryKey(queryClient, query.queryKey, "none", true)
    }
  }
}

function joinOrStartForegroundRun(
  queryClient: QueryClient,
  kind: Parameters<typeof findReusableForegroundRun>[1],
  scopeKey: string,
  run: () => Promise<void>,
) {
  const existing = findReusableForegroundRun(queryClient, kind, scopeKey)
  return existing && existing.completedAt === null
    ? existing.promise
    : recordForegroundRun(queryClient, kind, scopeKey, run)
}

function getFocusedChannelIds(sub: FocusedSubscription) {
  return [
    ...new Set(
      [sub.channelId, sub.secondaryChannelId, sub.dmConversationId]
        .filter((channelId): channelId is string => Boolean(channelId)),
    ),
  ]
}

function focusedScopeKey(sub: FocusedSubscription) {
  return `${sub.channelId ?? ""}|${sub.secondaryChannelId ?? ""}|${sub.dmConversationId ?? ""}`
}

function invalidateInboxDms(queryClient: QueryClient) {
  return settleOrThrow([
    invalidateQueryKey(queryClient, communityKeys.accountAttention(), "active"),
    invalidateQueryKey(queryClient, communityKeys.inboxMarked(), "active", true),
    invalidateQueryKey(queryClient, communityKeys.dms(), "active", true),
  ], "inbox reconciliation failed")
}

function hasActiveInboxDmsQuery(queryClient: QueryClient) {
  return hasActiveQuery(queryClient, communityKeys.accountAttention())
    || hasActiveQuery(queryClient, communityKeys.inboxMarked(), true)
    || hasActiveQuery(queryClient, communityKeys.dms(), true)
}

function hasActiveBotsQuery(queryClient: QueryClient) {
  return hasActiveQuery(queryClient, communityKeys.bots(), true)
}

function hasActiveMachinesQuery(queryClient: QueryClient) {
  return hasActiveQuery(queryClient, communityKeys.machines(), true)
}

function hasActiveServerRailQuery(queryClient: QueryClient) {
  return hasActiveQuery(queryClient, communityKeys.servers(), true)
    || hasActiveQuery(queryClient, communityKeys.folders(), true)
    || hasActiveQuery(queryClient, communityKeys.channelRefDirectory(), true)
    || hasActiveQuery(queryClient, communityKeys.channelRefTargets())
}

function hasActiveServerQuery(queryClient: QueryClient, serverId: string) {
  return hasActiveQuery(queryClient, communityKeys.server(serverId), true)
    || hasActiveQuery(queryClient, communityKeys.members(serverId), false)
    || hasActiveQuery(queryClient, communityKeys.presence(serverId), true)
    || hasActiveQuery(queryClient, communityKeys.invites(serverId), true)
    || hasActiveQuery(queryClient, communityKeys.bans(serverId), true)
    || hasActiveQuery(queryClient, communityKeys.invitableFriends(serverId), true)
    || hasActiveQuery(queryClient, communityKeys.serverMyPreferences(serverId), true)
    || hasActiveQuery(queryClient, communityKeys.forumSidebarThreads(serverId), true)
}

export const EXACT_SERVER_QUERY_FAMILIES = new Set([
  "forum-sidebar-base",
  "members",
  "presence",
  "invites",
  "bans",
  "invitable-friends",
  "my-preferences",
])

const isDerivedServerFamilyKey = (key: QueryKey, serverId?: string) =>
  isServerScopedKey(key, "forum-sidebar-retained", { serverId, allowExtra: true })
  && key.length === 5 && typeof key[4] === "string" && key[4].length > 0

function isRecognizedServerQueryKey(key: QueryKey): key is readonly ["community", "servers", string, ...unknown[]] {
  if (isCommunityServerDetailQueryKey(key) || isDerivedServerFamilyKey(key)) return true
  if (isServerScopedKey(key, "members", { allowExtra: true })) {
    return key.length === 4
      || (key.length === 6 && key[4] === "search" && typeof key[5] === "string" && key[5].length > 0)
  }
  return key.length === 4 && typeof key[3] === "string"
    && EXACT_SERVER_QUERY_FAMILIES.has(key[3]) && isServerScopedKey(key, key[3])
}

function metadataServerId(key: QueryKey) {
  if (!isChannelScopedKey(key, "entry", true) || key.length !== 6) return undefined
  const intent = key[4]
  if (!intent || typeof intent !== "object" || !("serverId" in intent)) return undefined
  return typeof intent.serverId === "string" || intent.serverId === null ? intent.serverId : undefined
}

const isDerivedServerAccessQueryKey = (key: QueryKey, serverId: string) =>
  metadataServerId(key) === serverId || isDerivedServerFamilyKey(key, serverId)

function cachedServerIds(queryKeys: readonly QueryKey[]) {
  const serverIds = new Set<string>()
  for (const key of queryKeys) {
    if (isRecognizedServerQueryKey(key)) serverIds.add(key[2])
    const metadataServer = metadataServerId(key)
    if (metadataServer && isCommunityServerIdSegment(metadataServer)) serverIds.add(metadataServer)
  }
  return [...serverIds]
}

function resolveActiveServerId(queryClient: QueryClient): string | null {
  const runtime = getCommunityRuntime(queryClient)
  const ui = runtime.ui.get()
  if (ui.currentServerId) return ui.currentServerId
  const focusedChannelId = ui.subscription.channelId ?? ui.subscription.secondaryChannelId ?? ui.currentChannelId
  if (!focusedChannelId) return null
  const scopeServerId = runtime.ws.get().channelAccessScopes.get(focusedChannelId)?.serverId
  if (scopeServerId) return scopeServerId
  for (const query of queryClient.getQueryCache().getAll()) {
    const key = query.queryKey
    if (key[0] === "community" && key[1] === "channel" && key[2] === focusedChannelId) {
      const serverId = metadataServerId(key)
      if (serverId) return serverId
    }
  }
  return null
}

function reconcileCachedServer(
  queryClient: QueryClient,
  serverId: string,
  eager: boolean,
) {
  const refetchType = eager ? "active" : "none"
  const exactKeys: QueryKey[] = [
    communityKeys.server(serverId),
    communityKeys.presence(serverId),
    communityKeys.invites(serverId),
    communityKeys.bans(serverId),
    communityKeys.invitableFriends(serverId),
    communityKeys.serverMyPreferences(serverId),
  ]
  const tasks: Promise<unknown>[] = [
    queryClient.invalidateQueries({
      predicate: (query) => isDerivedServerAccessQueryKey(query.queryKey, serverId),
      refetchType,
    }),
    invalidateQueryKey(queryClient, communityKeys.members(serverId), refetchType, false),
    ...exactKeys.map((key) => invalidateQueryKey(queryClient, key, refetchType, true)),
    ...(eager
      ? [reconcileForumSidebarNotifyMemberships(queryClient, serverId)]
      : [
          invalidateQueryKey(queryClient, communityKeys.serverFollowingBots(serverId), "none", true),
          Promise.all([
            invalidateQueryKey(queryClient, communityKeys.forumSidebarThreads(serverId), "none", true),
            invalidateQueryKey(queryClient, communityKeys.forumPostCounts(serverId), "none", true),
          ]),
        ]),
  ]
  return settleOrThrow(tasks, "server reconciliation failed")
}

export async function reconcileFocusedCommunityMessages(
  queryClient: QueryClient,
  sub = getCommunityRuntime(queryClient).ui.get().subscription,
  initialMode?: "newest",
  options?: { forceFresh?: boolean },
) {
  const forceFresh = options?.forceFresh === true
  const isDirectScope = (id: string) => {
    const channel = getCommunityDbRegistry(queryClient)?.collections.channels.get(id)
    return channel ? channel.serverId === null : false
  }
  const reconcileScope = async (kind: "channel" | "dm", scopeId: string) => {
    if (forceFresh) {
      let entryError: unknown = null
      let entryFailed = false
      try {
        await recoverActiveConversationEntries(queryClient, scopeId)
      } catch (error) {
        entryFailed = true
        entryError = error
      }
      await reconcileFocusedMessageQueries(queryClient, kind, scopeId, undefined, initialMode, true)
      if (entryFailed) throw entryError
      return
    }
    const settled = await Promise.allSettled([
      recoverActiveConversationEntries(queryClient, scopeId),
      reconcileFocusedMessageQueries(queryClient, kind, scopeId, undefined, initialMode),
    ])
    const rejected = settled.find((result) => result.status === "rejected")
    if (rejected && rejected.status === "rejected") throw rejected.reason
  }
  const operations: Promise<unknown>[] = []
  if (sub.channelId) {
    operations.push(reconcileScope(isDirectScope(sub.channelId) ? "dm" : "channel", sub.channelId))
  }
  if (sub.secondaryChannelId) {
    operations.push(reconcileScope(isDirectScope(sub.secondaryChannelId) ? "dm" : "channel", sub.secondaryChannelId))
  }
  if (sub.dmConversationId) {
    operations.push(reconcileScope("dm", sub.dmConversationId))
  }
  assertAllSettled(await Promise.allSettled(operations), "focused messages failed")
}

async function reconcileForegroundCoreLists(queryClient: QueryClient) {
  if (!canRunForegroundReconcile(queryClient)) return
  const tasks: Promise<void>[] = []
  if (hasActiveInboxDmsQuery(queryClient)) {
    tasks.push(joinOrStartForegroundRun(queryClient, "inbox-dms", "inbox-dms", () => invalidateInboxDms(queryClient)))
  }
  if (hasActiveServerRailQuery(queryClient)) {
    tasks.push(joinOrStartForegroundRun(
      queryClient,
      "server-rail",
      "server-rail",
      () => reconcileCommunityServerRail(queryClient),
    ))
  }
  if (hasActiveBotsQuery(queryClient)) {
    tasks.push(joinOrStartForegroundRun(
      queryClient,
      "bots",
      "bots",
      () => invalidateQueryKey(queryClient, communityKeys.bots(), "active", true),
    ))
  }
  if (hasActiveMachinesQuery(queryClient)) {
    tasks.push(joinOrStartForegroundRun(
      queryClient,
      "machines",
      "machines",
      () => invalidateQueryKey(queryClient, communityKeys.machines(), "active", true),
    ))
  }
  const activeServerId = resolveActiveServerId(queryClient)
  if (activeServerId && hasActiveServerQuery(queryClient, activeServerId)) {
    tasks.push(joinOrStartForegroundRun(queryClient, "active-server", activeServerId, async () => {
      refreshForumPostCounts(queryClient, activeServerId)
      await reconcileCachedServer(queryClient, activeServerId, true)
    }))
  }
  if (hasActiveQuery(queryClient, communityKeys.allServerMyPreferences(), true)) {
    tasks.push(joinOrStartForegroundRun(
      queryClient,
      "all-server-my-preferences",
      "all-server-my-preferences",
      () => invalidateQueryKey(queryClient, communityKeys.allServerMyPreferences(), "active", true),
    ))
  }
  if (tasks.length === 0) return
  await Promise.allSettled(tasks)
}

async function reconcileFocusedFollowingBots(queryClient: QueryClient) {
  const predicate = (query: Query) => isSidebarFollowingBotsKey(query.queryKey)
  if (queryClient.getQueryCache().findAll({ predicate }).length === 0) return
  await queryClient.invalidateQueries({ predicate, refetchType: "active" })
}

export async function recoverErroredActiveCommunityQueries(queryClient: QueryClient) {
  if (!canRunForegroundReconcile(queryClient)) return
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return
  const reusable = findReusableForegroundRun(queryClient, "errored-active-queries", "all")
  if (reusable) {
    await reusable.promise
    return
  }
  await recordForegroundRun(queryClient, "errored-active-queries", "all", async () => {
    const predicate = (query: Query) => Array.isArray(query.queryKey)
      && query.queryKey[0] === "community" && query.queryKey[1] !== "db"
      && query.state.status === "error" && query.state.fetchStatus === "idle"
      && !isNonRetriableCommunityReadError(query.state.error)
    const errored = queryClient.getQueryCache().findAll({ type: "active", predicate })
    for (let i = 0; i < errored.length; i += BACKGROUND_RECONCILE_CONCURRENCY) {
      await Promise.allSettled(errored.slice(i, i + BACKGROUND_RECONCILE_CONCURRENCY).map((q) =>
        queryClient.refetchQueries({ queryKey: q.queryKey, exact: true, type: "active" }, { cancelRefetch: false }),
      ))
    }
  })
}

async function reconcileForegroundForumFeeds(
  queryClient: QueryClient,
  sub: FocusedSubscription,
) {
  if (!canRunForegroundReconcile(queryClient)) return
  const { focusedParentIds } = resolveFocusedAndParentChannelIds(queryClient, sub)
  const activeForumIds = focusedParentIds.filter((channelId) =>
    hasActiveQuery(queryClient, communityKeys.forumFeeds(channelId), false),
  )
  if (activeForumIds.length === 0) return
  await joinOrStartForegroundRun(queryClient, "focused-forum-feeds", activeForumIds.join(","), async () => {
    await Promise.allSettled(
      activeForumIds.map((channelId) =>
        invalidateQueryKey(queryClient, communityKeys.forumFeeds(channelId), "active"),
      ),
    )
  })
}

async function reconcileForegroundReadState(
  queryClient: QueryClient,
  coreListsPromise: Promise<void>,
) {
  if (!canRunForegroundReconcile(queryClient)) return
  if (!getCommunityDbRegistry(queryClient)) return
  const attentionCoveredByCoreLists = hasActiveQuery(queryClient, communityKeys.accountAttention())
  await joinOrStartForegroundRun(queryClient, "cached-read-state", "cached-read-state", async () => {
    if (!attentionCoveredByCoreLists) {
      await reconcileAccountReadState(queryClient, { dismissAdvanced: true })
      return
    }
    await reconcileAccountReadState(queryClient, { reconcileAttention: false, dismissAdvanced: true })
    await coreListsPromise.catch(() => undefined)
    const registry = getCommunityDbRegistry(queryClient)
    if (
      registry
      && registry.runtime.lifecycle.get().active
      && !accountAttentionMatchesReadState(registry)
    ) {
      await reconcileAccountAttention(registry)
    }
  })
}

export async function reconcileActiveBotTaskAndMarkQueries(queryClient: QueryClient) {
  if (!canRunForegroundReconcile(queryClient)) return
  const tasks: Promise<unknown>[] = []
  if (hasActiveQuery(queryClient, communityKeys.botTasks(), true)) {
    tasks.push(
      runDedupedForegroundTask(queryClient, "bot-tasks", "bot-tasks", () =>
        invalidateQueryKey(queryClient, communityKeys.botTasks(), "active", true, false),
      ),
    )
  }
  reconcileBotTaskDetailQueries(queryClient)
  for (const query of queryClient.getQueryCache().getAll()) {
    if (query.getObserversCount() === 0) continue
    const key = query.queryKey
    if (isBotScopedKey(key, "marks")) {
      const botId = key[2]
      tasks.push(
        runDedupedForegroundTask(queryClient, `bot-marks:${botId}`, botId, () =>
          invalidateQueryKey(queryClient, key, "active", true, false),
        ),
      )
    }
  }
  if (tasks.length > 0) await Promise.allSettled(tasks)
}

export async function reconcileCommunityForeground(
  queryClient: QueryClient,
  sub = getCommunityRuntime(queryClient).ui.get().subscription,
  initialMode?: "newest",
) {
  const scopeKey = focusedScopeKey(sub)
  const hasFocusedTarget = Boolean(sub.channelId || sub.secondaryChannelId || sub.dmConversationId)
  const focusedPromise = hasFocusedTarget
    ? recordForegroundRun(
        queryClient,
        "focused-messages",
        scopeKey,
        () => reconcileFocusedCommunityMessages(queryClient, sub, initialMode),
      )
    : reconcileFocusedCommunityMessages(queryClient, sub, initialMode)
  const followingBotsPromise = recordForegroundRun(
    queryClient,
    "focused-following-bots",
    scopeKey,
    () => reconcileFocusedFollowingBots(queryClient),
  )
  const forumFeedsPromise = reconcileForegroundForumFeeds(queryClient, sub)
  const coreListsPromise = reconcileForegroundCoreLists(queryClient)
  const readStatePromise = reconcileForegroundReadState(queryClient, coreListsPromise)
  const botTasksAndMarksPromise = reconcileActiveBotTaskAndMarkQueries(queryClient)
  const [focusedResult] = await Promise.allSettled([
    focusedPromise,
    followingBotsPromise,
    forumFeedsPromise,
    coreListsPromise,
    readStatePromise,
    botTasksAndMarksPromise,
    recoverErroredActiveCommunityQueries(queryClient),
  ])
  if (focusedResult.status === "rejected") throw focusedResult.reason
}

function canFetchUnscopedDmPeerProfile(queryClient: QueryClient, peerUserId: string): boolean {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return false
  if (isViewerOwnedBotProfile(registry.collections.profiles.get(peerUserId), registry.accountId)) return true
  let accepted = false
  for (const row of registry.collections.friendships.values()) {
    if (row.userId !== peerUserId) continue
    if (row.kind === "blocked") return false
    if (row.kind === "accepted") accepted = true
  }
  return accepted
}

function resolveFocusedDmPeerId(
  queryClient: QueryClient,
  dmConversationId?: string | null,
): string | null {
  if (!dmConversationId) return null
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return null
  const channel = registry.collections.channels.get(dmConversationId)
  if (channel && channel.type !== "dm") return null
  for (const membership of registry.collections.channelMemberships.values()) {
    if (
      membership.channelId === dmConversationId
      && membership.relation === "access"
      && membership.userId !== registry.accountId
    ) {
      return membership.userId
    }
  }
  return null
}

function resolveFocusedParentChannelIds(
  queryClient: QueryClient,
  channelIds: readonly string[],
): string[] {
  const focusedSet = new Set(channelIds)
  const parentIds = new Set<string>()
  const currentMetaParent = readCurrentCommunityChannelMeta(queryClient)?.parentChannelId
  if (currentMetaParent && !focusedSet.has(currentMetaParent)) parentIds.add(currentMetaParent)
  const registry = getCommunityDbRegistry(queryClient)
  const scopes = getCommunityRuntime(queryClient).ws.get().channelAccessScopes
  for (const channelId of channelIds) {
    const parentId = registry?.collections.channels.get(channelId)?.parentChannelId
      ?? scopes.get(channelId)?.parentChannelId
    if (parentId && !focusedSet.has(parentId)) parentIds.add(parentId)
  }
  return [...parentIds]
}

function resolveFocusedAndParentChannelIds(
  queryClient: QueryClient,
  sub: FocusedSubscription,
) {
  const focusedChannelIds = getFocusedChannelIds(sub)
  const focusedParentIds = [
    ...new Set([
      ...focusedChannelIds,
      ...resolveFocusedParentChannelIds(queryClient, focusedChannelIds),
    ]),
  ]
  return { focusedChannelIds, focusedParentIds }
}

function policyExecutors(
  queryClient: QueryClient,
  viewerUserId?: string | null,
): Record<CommunityWsReconcilePolicy, () => void | Promise<void>> {
  const sub = getCommunityRuntime(queryClient).ui.get().subscription
  const queryKeys = queryClient.getQueryCache().getAll().map((query) => query.queryKey)
  return {
    "focused-messages": async () => {
      await reconcileFocusedCommunityMessages(queryClient, sub, undefined, { forceFresh: true })
    },
    "focused-opener": async () => {
      const parentMessageId = readCurrentCommunityChannelMeta(queryClient)?.parentMessageId
      if (!parentMessageId) return
      await invalidateQueryKey(queryClient, communityKeys.message(parentMessageId), "active", true)
    },
    "focused-channel-roster": () => {
      const channelIds = getFocusedChannelIds(sub)
      const focusedChannelIdSet = new Set(channelIds)
      const parentChannelIds = resolveFocusedParentChannelIds(queryClient, channelIds)
      const parentChannelIdSet = new Set(parentChannelIds)
      const inactiveCachedPresenceChannelIds = new Set<string>()
      const inactiveCachedMemberChannelIds = new Set<string>()
      const inactiveParentNotifyMemberChannelIds = new Set<string>()
      const inactiveCachedAddableChannelIds = new Set<string>()
      const inactiveCachedPostersChannelIds = new Set<string>()
      const inactiveCachedPermissionsChannelIds = new Set<string>()
      for (const key of queryKeys) {
        if (isChannelScopedKey(key, "presence") && !focusedChannelIdSet.has(key[2])) {
          inactiveCachedPresenceChannelIds.add(key[2])
        } else if (isChannelScopedKey(key, "members", true) && !focusedChannelIdSet.has(key[2])) {
          if (parentChannelIdSet.has(key[2])) {
            if (key[4] !== "access") inactiveParentNotifyMemberChannelIds.add(key[2])
          } else {
            inactiveCachedMemberChannelIds.add(key[2])
          }
        } else if (isChannelScopedKey(key, "addable-members", true) && !focusedChannelIdSet.has(key[2])) {
          inactiveCachedAddableChannelIds.add(key[2])
        } else if (
          isChannelScopedKey(key, "posters")
          && !focusedChannelIdSet.has(key[2])
          && !parentChannelIdSet.has(key[2])
        ) {
          inactiveCachedPostersChannelIds.add(key[2])
        } else if (
          isChannelScopedKey(key, "permissions")
          && !focusedChannelIdSet.has(key[2])
          && !parentChannelIdSet.has(key[2])
        ) {
          inactiveCachedPermissionsChannelIds.add(key[2])
        }
      }
      scrubReconnectChannelBotCaches(queryClient, viewerUserId)
      return settleOrThrow([
        ...channelIds.flatMap((id) => [
          invalidateQueryKey(queryClient, communityKeys.channelMembers(id), "active"),
          invalidateQueryKey(queryClient, communityKeys.channelAddableMembers(id), "active"),
          invalidateQueryKey(queryClient, communityKeys.channelPosters(id), "active", true),
          invalidateQueryKey(queryClient, communityKeys.channelPermissions(id), "active", true),
          invalidateQueryKey(queryClient, communityKeys.channelPresence(id), "active", true),
        ]),
        ...[...inactiveCachedMemberChannelIds].map((id) =>
          invalidateQueryKey(queryClient, communityKeys.channelMembers(id), "none"),
        ),
        ...[...inactiveParentNotifyMemberChannelIds].map((id) =>
          invalidateQueryKey(queryClient, communityKeys.channelMembers(id, "notify"), "none"),
        ),
        ...[...inactiveCachedAddableChannelIds].map((id) =>
          invalidateQueryKey(queryClient, communityKeys.channelAddableMembers(id), "none"),
        ),
        ...[...inactiveCachedPostersChannelIds].map((id) =>
          invalidateQueryKey(queryClient, communityKeys.channelPosters(id), "none", true),
        ),
        ...[...inactiveCachedPermissionsChannelIds].map((id) =>
          invalidateQueryKey(queryClient, communityKeys.channelPermissions(id), "none", true),
        ),
        ...[...inactiveCachedPresenceChannelIds].map((id) =>
          invalidateQueryKey(queryClient, communityKeys.channelPresence(id), "none", true),
        ),
        ...parentChannelIds.flatMap((id) => [
          invalidateQueryKey(queryClient, communityKeys.channelMembers(id, "access"), "active"),
          invalidateQueryKey(queryClient, communityKeys.channelPosters(id), "active", true),
          invalidateQueryKey(queryClient, communityKeys.channelPermissions(id), "active", true),
        ]),
      ], "focused roster failed")
    },
    "focused-pins": () => {
      const channelIds = getFocusedChannelIds(sub)
      const focusedChannelIdSet = new Set(channelIds)
      const inactiveCachedPinChannelIds = new Set<string>()
      for (const key of queryKeys) {
        if (
          (isChannelScopedKey(key, "pins") || isChannelScopedKey(key, "pinned-ids-seed"))
          && !focusedChannelIdSet.has(key[2])
        ) {
          inactiveCachedPinChannelIds.add(key[2])
        }
      }
      return settleOrThrow([
        ...channelIds.flatMap((id) => [
          invalidateQueryKey(queryClient, communityKeys.pins(id), "active"),
          invalidateQueryKey(queryClient, communityKeys.pinnedIdsSeed(id), "none", true),
        ]),
        ...[...inactiveCachedPinChannelIds].flatMap((id) => [
          invalidateQueryKey(queryClient, communityKeys.pins(id), "none", true),
          invalidateQueryKey(queryClient, communityKeys.pinnedIdsSeed(id), "none", true),
        ]),
      ], "focused pins failed")
    },
    "focused-following-bots": () =>
      reuseOrRunForegroundTask(queryClient, "focused-following-bots", focusedScopeKey(sub), () =>
        reconcileFocusedFollowingBots(queryClient),
      ),
    "focused-threads": () => {
      const { focusedChannelIds, focusedParentIds: resolvedParents } = resolveFocusedAndParentChannelIds(queryClient, sub)
      const focusedParentIds = new Set(resolvedParents)
      const inactiveCachedThreadChannelIds = new Set<string>()
      const inactiveCachedForumTagIds = new Set<string>()
      for (const key of queryKeys) {
        if (isChannelScopedKey(key, "forum-tags") && !focusedParentIds.has(key[2])) {
          inactiveCachedForumTagIds.add(key[2])
        } else if (isChannelScopedKey(key, "threads", true) && !focusedParentIds.has(key[2])) {
          inactiveCachedThreadChannelIds.add(key[2])
        }
      }
      return settleOrThrow([
        ...resolvedParents.flatMap((id) => [
          invalidateQueryKey(queryClient, communityKeys.threads(id), "active"),
          invalidateQueryKey(queryClient, communityKeys.forumTags(id), "active", true),
        ]),
        ...[...inactiveCachedThreadChannelIds].map((id) =>
          invalidateQueryKey(queryClient, communityKeys.threads(id), "none"),
        ),
        ...focusedChannelIds.map((id) =>
          invalidateQueryKey(queryClient, communityKeys.threadParticipants(id), "active"),
        ),
        ...[...inactiveCachedForumTagIds].map((id) =>
          invalidateQueryKey(queryClient, communityKeys.forumTags(id), "none", true),
        ),
      ], "focused threads failed")
    },
    "inbox-dms": () =>
      reuseOrRunForegroundTask(queryClient, "inbox-dms", "inbox-dms", () =>
        invalidateInboxDms(queryClient),
      ),
    "cached-read-state": () => settleOrThrow([
      reuseOrRunForegroundTask(queryClient, "cached-read-state", "cached-read-state", async () => {
        await reconcileAccountReadState(queryClient, { reconcileAttention: false, dismissAdvanced: true })
      }),
      reconcileNotificationSettings(queryClient),
    ], "cached read-state reconciliation failed"),
    "server-rail": () =>
      reuseOrRunForegroundTask(queryClient, "server-rail", "server-rail", () =>
        reconcileCommunityServerRail(queryClient),
      ),
    "all-cached-servers": () => {
      const serverIds = cachedServerIds(queryKeys)
      const activeServerId = resolveActiveServerId(queryClient)
      const reusableRail = findReusableForegroundRun(queryClient, "server-rail", "server-rail")
      const reusableActiveServer = activeServerId
        ? findReusableForegroundRun(queryClient, "active-server", activeServerId)
        : null
      if (activeServerId && serverIds.includes(activeServerId) && !reusableActiveServer) {
        refreshForumPostCounts(queryClient, activeServerId)
      }
      const skipServersListInvalidation = Boolean(
        reusableRail && queryClient.getQueryCache().find({ queryKey: communityKeys.servers(), exact: true }),
      )
      const hasAllServerPrefs = Boolean(
        queryClient.getQueryCache().find({ queryKey: communityKeys.allServerMyPreferences(), exact: true }),
      )
      scrubReconnectServerBotCaches(queryClient, viewerUserId)
      return settleOrThrow([
        skipServersListInvalidation
          ? (reusableRail!.completedAt === null ? reusableRail!.promise : Promise.resolve())
          : invalidateQueryKey(queryClient, communityKeys.servers(), "active", true),
        ...(hasAllServerPrefs
          ? [reuseOrRunForegroundTask(
              queryClient,
              "all-server-my-preferences",
              "all-server-my-preferences",
              () => invalidateQueryKey(queryClient, communityKeys.allServerMyPreferences(), "active", true),
            )]
          : []),
        ...serverIds.map((serverId) => {
          if (serverId === activeServerId && reusableActiveServer) {
            return settleOrThrow([
              reusableActiveServer.completedAt === null ? reusableActiveServer.promise : Promise.resolve(),
              invalidateQueryKey(queryClient, communityKeys.members(serverId), "active", false),
              invalidateQueryKey(queryClient, communityKeys.bans(serverId), "active", true),
            ], "active server bot reconciliation failed")
          }
          return reconcileCachedServer(queryClient, serverId, serverId === activeServerId)
        }),
      ], "cached server reconciliation failed")
    },
    "friends": () => invalidateQueryKey(queryClient, communityKeys.friends(), "active"),
    "status-overlay": () => {
      scrubReconnectProfileCards(queryClient, viewerUserId)
      const focusedDmPeerId = resolveFocusedDmPeerId(queryClient, sub.dmConversationId)
      const canFetchFocusedDmPeer = Boolean(
        focusedDmPeerId
        && focusedDmPeerId !== viewerUserId
        && canFetchUnscopedDmPeerProfile(queryClient, focusedDmPeerId),
      )
      const isStatusSurfaceQuery = (query: Query) => (
        (query.queryKey[0] === "community" && query.queryKey[1] === "self-profile")
        || (query.queryKey[0] === "community" && query.queryKey[1] === "user-feedback")
        || (isProfileCardKey(query.queryKey)
          && (!viewerUserId || query.queryKey[2] !== viewerUserId)
          && (!canFetchFocusedDmPeer || query.queryKey.length !== 3 || query.queryKey[2] !== focusedDmPeerId))
      )
      const tasks: Promise<unknown>[] = []
      if (canFetchFocusedDmPeer && focusedDmPeerId) {
        tasks.push(
          queryClient.query({
            queryKey: communityKeys.profile(focusedDmPeerId),
            queryFn: userProfileQueryFn(focusedDmPeerId),
            staleTime: 0,
            select: undefined,
          }),
        )
      }
      if (queryClient.getQueryCache().getAll().some(isStatusSurfaceQuery)) {
        tasks.push(queryClient.invalidateQueries({ predicate: isStatusSurfaceQuery, refetchType: "active" }))
      }
      return settleOrThrow(tasks, "status reconciliation failed")
    },
    "identity-surfaces": () => {
      const reusableBots = findReusableForegroundRun(queryClient, "bots", "bots")
      const hasIdentitySurface = queryClient.getQueryCache().getAll().some((query) => (
        query.queryKey[0] === "community"
        && ["bots", "invite-info"].includes(String(query.queryKey[1]))
      ))
      return settleOrThrow([
        ...(viewerUserId
          ? [queryClient.query({
              queryKey: communityKeys.profile(viewerUserId),
              queryFn: userProfileQueryFn(viewerUserId),
              staleTime: 0,
              select: undefined,
            })]
          : []),
        ...(reusableBots && reusableBots.completedAt === null ? [reusableBots.promise] : []),
        ...(hasIdentitySurface
          ? [queryClient.invalidateQueries({
              predicate: (query) => query.queryKey[0] === "community"
                && (
                  query.queryKey[1] === "invite-info"
                  || (query.queryKey[1] === "bots" && !reusableBots)
                ),
              refetchType: "active",
            })]
          : []),
      ], "identity reconciliation failed")
    },
    "ephemeral-typing": () => clearAllTypingIndicators(queryClient),
    "machines": () => invalidateQueryKey(queryClient, communityKeys.machines(), "active"),
    "bot-audits": () => invalidateQueryKey(queryClient, [...communityKeys.all, "bot"], "active", false),
    "bot-tasks": async () => {
      await reuseOrRunForegroundTask(queryClient, "bot-tasks", "bot-tasks", () =>
        invalidateQueryKey(queryClient, communityKeys.botTasks(), "active", true, false),
      )
      reconcileBotTaskDetailQueries(queryClient, { markInactiveStale: true })
    },
    "schedule": () => invalidateQueryKey(queryClient, communityKeys.schedule(), "active"),
  }
}

async function executePolicy(
  executor: () => void | Promise<void>,
) {
  let result: void | Promise<void>
  try {
    result = executor()
  } catch {

    return false
  }
  try {
    await result
    return true
  } catch {

    return false
  }
}

async function executePoliciesBounded(
  policies: readonly CommunityWsReconcilePolicy[],
  executors: Record<CommunityWsReconcilePolicy, () => void | Promise<void>>,
  concurrency: number,
): Promise<boolean[]> {
  const results = new Array<boolean>(policies.length)
  let nextIndex = 0
  const worker = async () => {
    while (nextIndex < policies.length) {
      const index = nextIndex
      nextIndex += 1
      const policy = policies[index]!
      results[index] = await executePolicy(executors[policy])
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(Math.max(1, concurrency), policies.length) },
      () => worker(),
    ),
  )
  return results
}

export type CommunityWsReconcileSummary = {
  policyCount: number
  successCount: number
  failureCount: number
  durationMs: number
  reconnectDurationMs: number
}

type CommunityWsReconnectOptions = {
  excludePolicies?: readonly CommunityWsReconcilePolicy[]
  viewerUserId?: string | null
  jitterMs?: number
}

export async function reconcileCommunityWsReconnect(
  queryClient: QueryClient,
  reconnectDurationMs = 0,
  options: CommunityWsReconnectOptions = {},
): Promise<CommunityWsReconcileSummary> {
  const startedAt = Date.now()
  const excludedPolicies = new Set(options.excludePolicies ?? [])
  const boundaryKeys: string[] = []
  if (!excludedPolicies.has("focused-messages")) boundaryKeys.push("focused-messages")
  if (!excludedPolicies.has("inbox-dms")) boundaryKeys.push("inbox-dms")
  if (boundaryKeys.length > 0) consumeReconnectBoundaryForegroundRuns(queryClient, boundaryKeys)
  const executors = policyExecutors(queryClient, options.viewerUserId)
  const policies = communityWsReconnectPolicies.filter((policy) => !excludedPolicies.has(policy))
  const resetPolicies = policies.filter((policy) => RESET_POLICIES.has(policy))
  const focusedMessagePolicies = policies.filter((policy) => policy === "focused-messages")
  const focusedRoutePolicies = policies.filter(
    (policy) => FOCUSED_POLICIES.has(policy) && policy !== "focused-messages",
  )
  const backgroundPolicies = policies.filter(
    (policy) => !RESET_POLICIES.has(policy) && !FOCUSED_POLICIES.has(policy),
  )

  const resetResults = await Promise.all(resetPolicies.map((policy) => executePolicy(executors[policy])))
  const focusedMessageResults = await Promise.all(focusedMessagePolicies.map((policy) => executePolicy(executors[policy])))
  const focusedRouteResults = await Promise.all(focusedRoutePolicies.map((policy) => executePolicy(executors[policy])))
  const jitterDelayMs = options.jitterMs
    ?? (reconnectDurationMs > 0 ? Math.floor(Math.random() * DEFAULT_RECONNECT_BACKGROUND_JITTER_MAX_MS) : 0)
  const runErroredRecovery = () => recoverErroredActiveCommunityQueries(queryClient).catch(() => undefined)
  let backgroundResults: boolean[]
  if (jitterDelayMs > 0 && backgroundPolicies.length > 0) {
    const visibleListPolicies = backgroundPolicies.filter((policy) => VISIBLE_LIST_POLICIES.has(policy))
    const deferredBackgroundPolicies = backgroundPolicies.filter((policy) => !VISIBLE_LIST_POLICIES.has(policy))
    const visiblePromise = visibleListPolicies.length > 0
      ? executePoliciesBounded(visibleListPolicies, executors, BACKGROUND_RECONCILE_CONCURRENCY)
      : Promise.resolve<boolean[]>([])
    const deferredPromise = new Promise<void>((resolve) => setTimeout(resolve, jitterDelayMs)).then(async () => {
      const deferred = deferredBackgroundPolicies.length > 0
        ? await executePoliciesBounded(deferredBackgroundPolicies, executors, BACKGROUND_RECONCILE_CONCURRENCY)
        : []
      await runErroredRecovery()
      return deferred
    })
    const [visibleResults, deferredResults] = await Promise.all([visiblePromise, deferredPromise])
    backgroundResults = [...visibleResults, ...deferredResults]
  } else {
    backgroundResults = await executePoliciesBounded(backgroundPolicies, executors, BACKGROUND_RECONCILE_CONCURRENCY)
    await (jitterDelayMs > 0
      ? new Promise<void>((resolve) => setTimeout(resolve, jitterDelayMs)).then(runErroredRecovery)
      : runErroredRecovery())
  }
  const results = [...resetResults, ...focusedMessageResults, ...focusedRouteResults, ...backgroundResults]
  const successCount = results.filter(Boolean).length
  const summary = {
    policyCount: results.length,
    successCount,
    failureCount: results.length - successCount,
    durationMs: Math.max(0, Date.now() - startedAt),
    reconnectDurationMs,
  }

  return summary
}
