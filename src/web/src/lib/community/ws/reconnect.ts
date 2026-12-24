import { refreshForumPostCounts } from "@/hooks/community/use-forum-post-counts"
import {
  isSidebarFollowingBotsKey,
} from "@/hooks/community/use-channel-following-bots"
import { reconcileCommunityServerRail } from "./server-rail-reconciliation"

import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { getCommunityRuntime, readCurrentCommunityChannelMeta } from "@/stores/community/runtime"
import type { Query, QueryClient, QueryKey } from "@tanstack/react-query"
import {
  communityKeys,
  isCommunityServerDetailQueryKey,
  isCommunityServerIdSegment,
} from "@/lib/query-keys"

import { reconcileForumSidebarNotifyMemberships } from "@/hooks/community/use-forum-sidebar-threads"
import { clearAllTypingIndicators } from "@/lib/community/messages/typing"
import { communityWsReconnectPolicies } from "@/lib/community/ws/registry"
import { userProfileQueryFn } from "@/hooks/community/use-user-profile"
import { reconcileFocusedMessageQueries } from "@/lib/community/messages/message-reconcile"
import { recoverActiveConversationEntries } from "@/lib/community/navigation/conversation-entry"
import { isNonRetriableCommunityReadError } from "@/lib/community/navigation/conversation-read"
import { reconcileAccountReadState } from "@/lib/community/ws/read-state-reconciliation"
import { accountAttentionMatchesReadState, reconcileAccountAttention } from "@/hooks/community/use-account-attention"
import { reconcileNotificationSettings } from "@/hooks/community/use-notification-settings"
import {
  consumeReconnectBoundaryForegroundRuns,
  findReusableForegroundRun,
  FOREGROUND_RECONCILE_DEDUP_WINDOW_MS,
  noteCommunityWsDisconnect,
  recordForegroundRun,
  reuseOrRunForegroundTask,
} from "./foreground-reconcile-runs"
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
  "work-threads",
])

const BACKGROUND_RECONCILE_CONCURRENCY = 3
const DEFAULT_RECONNECT_BACKGROUND_JITTER_MAX_MS = 1500

function hasActiveQuery(queryClient: QueryClient, queryKey: QueryKey, exact = false) {
  return queryClient.getQueryCache().findAll({ queryKey, exact, type: "active" }).length > 0
}

function focusedScopeKey(sub: {
  channelId?: string | null
  secondaryChannelId?: string | null
  dmConversationId?: string | null
}) {
  return `${sub.channelId ?? ""}|${sub.secondaryChannelId ?? ""}|${sub.dmConversationId ?? ""}`
}

async function invalidateInboxDms(queryClient: QueryClient) {
  const settled = await Promise.allSettled([
    queryClient.invalidateQueries({ queryKey: communityKeys.accountAttention(), refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: communityKeys.inboxMarked(), exact: true, refetchType: "active" }),
    queryClient.invalidateQueries({ queryKey: communityKeys.dms(), exact: true, refetchType: "active" }),
  ])
  if (settled.some((result) => result.status === "rejected")) throw new Error("inbox reconciliation failed")
}

function hasActiveInboxDmsQuery(queryClient: QueryClient) {
  return hasActiveQuery(queryClient, communityKeys.accountAttention())
    || hasActiveQuery(queryClient, communityKeys.inboxMarked(), true)
    || hasActiveQuery(queryClient, communityKeys.dms(), true)
}

function hasActiveWorkThreadsQuery(queryClient: QueryClient) {
  return hasActiveQuery(queryClient, communityKeys.workThreads(), false)
}

function hasActiveBotsQuery(queryClient: QueryClient) {
  return hasActiveQuery(queryClient, communityKeys.bots(), true)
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
    || hasActiveQuery(queryClient, communityKeys.forumSidebarThreads(serverId), true)
}

export const EXACT_SERVER_QUERY_FAMILIES = new Set([
  "forum-sidebar-base",
  "members",
  "presence",
  "invites",
  "bans",
  "invitable-friends",
])

const DERIVED_SERVER_QUERY_FAMILIES = new Set([
  "forum-sidebar-retained",
])

type ServerQueryKey = readonly ["community", "servers", string, ...unknown[]]

function isServerQueryPrefix(key: QueryKey, serverId?: string): key is ServerQueryKey {
  return key[0] === "community"
    && key[1] === "servers"
    && isCommunityServerIdSegment(key[2])
    && (serverId === undefined || key[2] === serverId)
}

function isSearchedServerMembersQueryKey(
  key: QueryKey,
): key is readonly ["community", "servers", string, "members", "search", string] {
  return isServerQueryPrefix(key)
    && key.length === 6
    && key[3] === "members"
    && key[4] === "search"
    && typeof key[5] === "string"
    && key[5].length > 0
}

function isChannelScopedQueryKey<S extends string>(
  key: QueryKey,
  segment: S,
  allowExtra = false,
): key is readonly ["community", "channel", string, S, ...unknown[]] {
  return (allowExtra ? key.length >= 4 : key.length === 4)
    && key[0] === "community" && key[1] === "channel"
    && typeof key[2] === "string" && key[2].length > 0 && key[2] !== "__none__"
    && key[3] === segment
}

function isRecognizedServerQueryKey(key: QueryKey): key is ServerQueryKey {
  if (isCommunityServerDetailQueryKey(key)) return true
  if (isSearchedServerMembersQueryKey(key)) return true
  if (!isServerQueryPrefix(key)) return false
  if (key.length === 4) {
    return typeof key[3] === "string" && EXACT_SERVER_QUERY_FAMILIES.has(key[3])
  }
  return key.length === 5
    && typeof key[3] === "string"
    && DERIVED_SERVER_QUERY_FAMILIES.has(key[3])
    && typeof key[4] === "string"
    && key[4].length > 0
}

function metadataServerId(key: QueryKey) {
  if (key[0] !== "community" || key[1] !== "channel" || typeof key[2] !== "string") return undefined
  if (key[3] === "entry" && key.length === 6 && key[4] && typeof key[4] === "object" && "serverId" in key[4]) {
    const serverId = key[4].serverId
    return typeof serverId === "string" || serverId === null ? serverId : undefined
  }
  return undefined
}

function isDerivedServerAccessQueryKey(key: QueryKey, serverId: string) {
  if (metadataServerId(key) === serverId) return true
  if (!isServerQueryPrefix(key, serverId)) return false
  return key.length === 5
    && typeof key[3] === "string"
    && DERIVED_SERVER_QUERY_FAMILIES.has(key[3])
    && typeof key[4] === "string"
    && key[4].length > 0
}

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

async function reconcileCachedServer(
  queryClient: QueryClient,
  serverId: string,
  eager: boolean,
) {
  const refetchType = eager ? "active" : "none"
  const derivedRevalidation = queryClient.invalidateQueries({
    predicate: (query) => isDerivedServerAccessQueryKey(query.queryKey, serverId),
    refetchType,
  })

  const settled = await Promise.allSettled([
    derivedRevalidation,
    queryClient.invalidateQueries({
      queryKey: communityKeys.server(serverId),
      exact: true,
      refetchType,
    }),
    queryClient.invalidateQueries({
      queryKey: communityKeys.members(serverId),
      exact: false,
      refetchType,
    }),
    queryClient.invalidateQueries({
      queryKey: communityKeys.presence(serverId),
      exact: true,
      refetchType,
    }),
    ...(eager
      ? []
      : [
          queryClient.invalidateQueries({
            queryKey: communityKeys.serverFollowingBots(serverId),
            exact: true,
            refetchType: "none",
          }),
        ]),
    queryClient.invalidateQueries({
      queryKey: communityKeys.invites(serverId),
      exact: true,
      refetchType,
    }),
    queryClient.invalidateQueries({
      queryKey: communityKeys.bans(serverId),
      exact: true,
      refetchType,
    }),
    queryClient.invalidateQueries({
      queryKey: communityKeys.invitableFriends(serverId),
      exact: true,
      refetchType,
    }),
    eager
      ? reconcileForumSidebarNotifyMemberships(queryClient, serverId)
      : Promise.all([
          queryClient.invalidateQueries({
            queryKey: communityKeys.forumSidebarThreads(serverId),
            exact: true,
            refetchType: "none",
          }),
          queryClient.invalidateQueries({
            queryKey: communityKeys.forumPostCounts(serverId),
            exact: true,
            refetchType: "none",
          }),
        ]),
  ])
  if (settled.some((result) => result.status === "rejected")) {
    throw new Error("server reconciliation failed")
  }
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
  const settled = await Promise.allSettled(operations)
  if (settled.some((result) => result.status === "rejected")) throw new Error("focused messages failed")
}

async function reconcileForegroundCoreLists(queryClient: QueryClient) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return
  if (!getCommunityRuntime(queryClient).lifecycle.get().active) return
  const tasks: Promise<void>[] = []
  if (hasActiveInboxDmsQuery(queryClient)) {
    const existing = findReusableForegroundRun(queryClient, "inbox-dms", "inbox-dms")
    tasks.push(
      existing && existing.completedAt === null
        ? existing.promise
        : recordForegroundRun(queryClient, "inbox-dms", "inbox-dms", () => invalidateInboxDms(queryClient)),
    )
  }
  if (hasActiveServerRailQuery(queryClient)) {
    const existing = findReusableForegroundRun(queryClient, "server-rail", "server-rail")
    tasks.push(
      existing && existing.completedAt === null
        ? existing.promise
        : recordForegroundRun(queryClient, "server-rail", "server-rail", () => reconcileCommunityServerRail(queryClient)),
    )
  }
  if (hasActiveWorkThreadsQuery(queryClient)) {
    const existing = findReusableForegroundRun(queryClient, "work-threads", "work-threads")
    tasks.push(
      existing && existing.completedAt === null
        ? existing.promise
        : recordForegroundRun(queryClient, "work-threads", "work-threads", async () => {
            await queryClient.invalidateQueries({
              queryKey: communityKeys.workThreads(),
              refetchType: "active",
            })
          }),
    )
  }
  if (hasActiveBotsQuery(queryClient)) {
    const existing = findReusableForegroundRun(queryClient, "bots", "bots")
    tasks.push(
      existing && existing.completedAt === null
        ? existing.promise
        : recordForegroundRun(queryClient, "bots", "bots", async () => {
            await queryClient.invalidateQueries({
              queryKey: communityKeys.bots(),
              exact: true,
              refetchType: "active",
            })
          }),
    )
  }
  const activeServerId = resolveActiveServerId(queryClient)
  if (activeServerId && hasActiveServerQuery(queryClient, activeServerId)) {
    const existing = findReusableForegroundRun(queryClient, "active-server", activeServerId)
    tasks.push(
      existing && existing.completedAt === null
        ? existing.promise
        : recordForegroundRun(queryClient, "active-server", activeServerId, async () => {
            refreshForumPostCounts(queryClient, activeServerId)
            await reconcileCachedServer(queryClient, activeServerId, true)
          }),
    )
  }
  if (tasks.length === 0) return
  await Promise.allSettled(tasks)
}

async function reconcileFocusedFollowingBots(
  queryClient: QueryClient,
) {
  const hasCachedSidebarFollowing = queryClient.getQueryCache().findAll({
    predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
  }).length > 0
  if (!hasCachedSidebarFollowing) return
  await queryClient.invalidateQueries({
    predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
    refetchType: "active",
  })
}

export async function recoverErroredActiveCommunityQueries(queryClient: QueryClient) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return
  if (!getCommunityRuntime(queryClient).lifecycle.get().active) return
  const reusable = findReusableForegroundRun(queryClient, "errored-active-queries", "all")
  if (reusable) { await reusable.promise; return }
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
  sub: {
    channelId?: string | null
    secondaryChannelId?: string | null
    dmConversationId?: string | null
  },
) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return
  if (!getCommunityRuntime(queryClient).lifecycle.get().active) return
  const { focusedParentIds } = resolveFocusedAndParentChannelIds(queryClient, sub)
  const activeForumIds = focusedParentIds.filter((channelId) =>
    hasActiveQuery(queryClient, communityKeys.forumFeeds(channelId), false),
  )
  if (activeForumIds.length === 0) return
  const scopeKey = activeForumIds.join(",")
  const existing = findReusableForegroundRun(queryClient, "focused-forum-feeds", scopeKey)
  if (existing && existing.completedAt === null) {
    await existing.promise
    return
  }
  await recordForegroundRun(queryClient, "focused-forum-feeds", scopeKey, async () => {
    await Promise.allSettled(
      activeForumIds.map((channelId) =>
        queryClient.invalidateQueries({
          queryKey: communityKeys.forumFeeds(channelId),
          refetchType: "active",
        }),
      ),
    )
  })
}

async function reconcileForegroundReadState(
  queryClient: QueryClient,
  coreListsPromise: Promise<void>,
) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return
  if (!getCommunityRuntime(queryClient).lifecycle.get().active) return
  if (!getCommunityDbRegistry(queryClient)) return
  const attentionCoveredByCoreLists = hasActiveQuery(queryClient, communityKeys.accountAttention())
  const existing = findReusableForegroundRun(queryClient, "cached-read-state", "cached-read-state")
  if (existing && existing.completedAt === null) {
    await existing.promise
    return
  }
  await recordForegroundRun(queryClient, "cached-read-state", "cached-read-state", async () => {
    if (!attentionCoveredByCoreLists) {
      await reconcileAccountReadState(queryClient)
      return
    }
    await reconcileAccountReadState(queryClient, { reconcileAttention: false })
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
  const [focusedResult] = await Promise.allSettled([
    focusedPromise,
    followingBotsPromise,
    forumFeedsPromise,
    coreListsPromise,
    readStatePromise,
    recoverErroredActiveCommunityQueries(queryClient),
  ])
  if (focusedResult.status === "rejected") throw focusedResult.reason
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
  sub: {
    channelId?: string | null
    secondaryChannelId?: string | null
    dmConversationId?: string | null
  },
) {
  const focusedChannelIds = [
    ...new Set(
      [sub.channelId, sub.secondaryChannelId, sub.dmConversationId]
        .filter((channelId): channelId is string => !!channelId),
    ),
  ]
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
      await queryClient.invalidateQueries({
        queryKey: communityKeys.message(parentMessageId),
        exact: true,
        refetchType: "active",
      })
    },
    "focused-channel-roster": async () => {
      const channelIds = [...new Set(
        [sub.channelId, sub.secondaryChannelId, sub.dmConversationId]
          .filter((channelId): channelId is string => !!channelId),
      )]
      const focusedChannelIdSet = new Set(channelIds)
      const parentChannelIds = resolveFocusedParentChannelIds(queryClient, channelIds)
      const parentChannelIdSet = new Set(parentChannelIds)
      const inactiveCachedPresenceChannelIds = new Set<string>()
      const inactiveCachedMemberChannelIds = new Set<string>()
      const inactiveParentNotifyMemberChannelIds = new Set<string>()
      for (const key of queryKeys) {
        if (isChannelScopedQueryKey(key, "presence") && !focusedChannelIdSet.has(key[2])) {
          inactiveCachedPresenceChannelIds.add(key[2])
        } else if (isChannelScopedQueryKey(key, "members", true) && !focusedChannelIdSet.has(key[2])) {
          if (parentChannelIdSet.has(key[2])) {
            if (key[4] !== "access") inactiveParentNotifyMemberChannelIds.add(key[2])
          } else {
            inactiveCachedMemberChannelIds.add(key[2])
          }
        }
      }
      const settled = await Promise.allSettled([
        ...channelIds.map((channelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelMembers(channelId), refetchType: "active" })),
        ...[...inactiveCachedMemberChannelIds].map((channelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelMembers(channelId), refetchType: "none" })),
        ...[...inactiveParentNotifyMemberChannelIds].map((channelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelMembers(channelId, "notify"), refetchType: "none" })),
        ...channelIds.map((channelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelAddableMembers(channelId), refetchType: "active" })),
        ...channelIds.map((channelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelPosters(channelId), exact: true, refetchType: "active" })),
        ...channelIds.map((channelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelPermissions(channelId), exact: true, refetchType: "active" })),
        ...channelIds.map((channelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelPresence(channelId), exact: true, refetchType: "active" })),
        ...[...inactiveCachedPresenceChannelIds].map((channelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelPresence(channelId), exact: true, refetchType: "none" })),
        ...parentChannelIds.map((parentChannelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelMembers(parentChannelId, "access"), refetchType: "active" })),
        ...parentChannelIds.map((parentChannelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelPosters(parentChannelId), exact: true, refetchType: "active" })),
        ...parentChannelIds.map((parentChannelId) => queryClient.invalidateQueries({ queryKey: communityKeys.channelPermissions(parentChannelId), exact: true, refetchType: "active" })),
      ])
      if (settled.some((result) => result.status === "rejected")) throw new Error("focused roster failed")
    },
    "focused-pins": async () => {
      const channelIds = [...new Set(
        [sub.channelId, sub.secondaryChannelId, sub.dmConversationId]
          .filter((channelId): channelId is string => !!channelId),
      )]
      const focusedChannelIdSet = new Set(channelIds)
      const inactiveCachedPinChannelIds = new Set<string>()
      for (const key of queryKeys) {
        if ((isChannelScopedQueryKey(key, "pins") || isChannelScopedQueryKey(key, "pinned-ids-seed")) && !focusedChannelIdSet.has(key[2])) {
          inactiveCachedPinChannelIds.add(key[2])
        }
      }
      const tasks = [
        ...channelIds.flatMap((channelId) => [
          queryClient.invalidateQueries({ queryKey: communityKeys.pins(channelId), refetchType: "active" }),
          queryClient.invalidateQueries({ queryKey: communityKeys.pinnedIdsSeed(channelId), exact: true, refetchType: "none" }),
        ]),
        ...[...inactiveCachedPinChannelIds].flatMap((channelId) => [
          queryClient.invalidateQueries({ queryKey: communityKeys.pins(channelId), exact: true, refetchType: "none" }),
          queryClient.invalidateQueries({ queryKey: communityKeys.pinnedIdsSeed(channelId), exact: true, refetchType: "none" }),
        ]),
      ]
      if (tasks.length === 0) return
      const settled = await Promise.allSettled(tasks)
      if (settled.some((result) => result.status === "rejected")) throw new Error("focused pins failed")
    },
    "focused-following-bots": () =>
      reuseOrRunForegroundTask(queryClient, "focused-following-bots", focusedScopeKey(sub), () =>
        reconcileFocusedFollowingBots(queryClient),
      ),
    "focused-threads": async () => {
      const { focusedChannelIds, focusedParentIds: resolvedParents } = resolveFocusedAndParentChannelIds(queryClient, sub)
      const focusedParentIds = new Set(resolvedParents)
      const inactiveCachedThreadChannelIds = new Set<string>()
      const inactiveCachedForumTagIds = new Set<string>()
      for (const key of queryKeys) {
        if (isChannelScopedQueryKey(key, "forum-tags") && !focusedParentIds.has(key[2])) {
          inactiveCachedForumTagIds.add(key[2])
        } else if (isChannelScopedQueryKey(key, "threads", true) && !focusedParentIds.has(key[2])) {
          inactiveCachedThreadChannelIds.add(key[2])
        }
      }
      const tasks: Promise<unknown>[] = [
        ...[...focusedParentIds].map((channelId) => (
          queryClient.invalidateQueries({ queryKey: communityKeys.threads(channelId), refetchType: "active" })
        )),
        ...[...inactiveCachedThreadChannelIds].map((channelId) => (
          queryClient.invalidateQueries({ queryKey: communityKeys.threads(channelId), refetchType: "none" })
        )),
        ...focusedChannelIds.map((channelId) => (
          queryClient.invalidateQueries({ queryKey: communityKeys.threadParticipants(channelId), refetchType: "active" })
        )),
        ...[...focusedParentIds].map((channelId) => (
          queryClient.invalidateQueries({ queryKey: communityKeys.forumTags(channelId), exact: true, refetchType: "active" })
        )),
        ...[...inactiveCachedForumTagIds].map((channelId) => (
          queryClient.invalidateQueries({ queryKey: communityKeys.forumTags(channelId), exact: true, refetchType: "none" })
        )),
      ]
      if (tasks.length === 0) return
      const settled = await Promise.allSettled(tasks)
      if (settled.some((result) => result.status === "rejected")) throw new Error("focused threads failed")
    },
    "inbox-dms": () =>
      reuseOrRunForegroundTask(queryClient, "inbox-dms", "inbox-dms", () =>
        invalidateInboxDms(queryClient),
      ),
    "cached-read-state": async () => {
      const settled = await Promise.allSettled([
        reuseOrRunForegroundTask(queryClient, "cached-read-state", "cached-read-state", async () => {
          await reconcileAccountReadState(queryClient, { reconcileAttention: false })
        }),
        reconcileNotificationSettings(queryClient),
      ])
      if (settled.some((result) => result.status === "rejected")) {
        throw new Error("cached read-state reconciliation failed")
      }
    },
    "server-rail": () =>
      reuseOrRunForegroundTask(queryClient, "server-rail", "server-rail", () =>
        reconcileCommunityServerRail(queryClient),
      ),
    "all-cached-servers": async () => {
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
      const settled = await Promise.allSettled([
        skipServersListInvalidation
          ? (reusableRail!.completedAt === null ? reusableRail!.promise : Promise.resolve())
          : queryClient.invalidateQueries({
              queryKey: communityKeys.servers(),
              exact: true,
              refetchType: "active",
            }),
        ...serverIds.map((serverId) => {
          if (serverId === activeServerId && reusableActiveServer) {
            return reusableActiveServer.completedAt === null ? reusableActiveServer.promise : Promise.resolve()
          }
          return reconcileCachedServer(queryClient, serverId, serverId === activeServerId)
        }),
      ])
      if (settled.some((result) => result.status === "rejected")) throw new Error("cached server reconciliation failed")
    },
    "friends": async () => {
      await queryClient.invalidateQueries({ queryKey: communityKeys.friends(), refetchType: "active" })
    },
    "status-overlay": async () => {
      const focusedDmPeerId = resolveFocusedDmPeerId(queryClient, sub.dmConversationId)
      const hasStatusSurface = queryClient.getQueryCache().getAll().some((query) => (
        query.queryKey[0] === "community"
        && (
          query.queryKey[1] === "self-profile"
          || (
            query.queryKey[1] === "profile"
            && (!viewerUserId || query.queryKey[2] !== viewerUserId)
            && (!focusedDmPeerId || query.queryKey[2] !== focusedDmPeerId)
          )
        )
      ))
      const tasks: Promise<unknown>[] = []
      if (focusedDmPeerId && focusedDmPeerId !== viewerUserId) {
        tasks.push(
          queryClient.query({
            queryKey: communityKeys.profile(focusedDmPeerId),
            queryFn: userProfileQueryFn(focusedDmPeerId),
            staleTime: 0,
            select: undefined,
          }),
        )
      }
      if (hasStatusSurface) {
        tasks.push(
          queryClient.invalidateQueries({
            predicate: (query) => (
              query.queryKey[0] === "community"
              && (
                query.queryKey[1] === "self-profile"
                || (
                  query.queryKey[1] === "profile"
                  && (!viewerUserId || query.queryKey[2] !== viewerUserId)
                  && (!focusedDmPeerId || query.queryKey[2] !== focusedDmPeerId)
                )
              )
            ),
            refetchType: "active",
          }),
        )
      }
      if (tasks.length === 0) return
      const settled = await Promise.allSettled(tasks)
      if (settled.some((result) => result.status === "rejected")) {
        throw new Error("status reconciliation failed")
      }
    },
    "identity-surfaces": async () => {
      const reusableBots = findReusableForegroundRun(queryClient, "bots", "bots")
      const hasIdentitySurface = queryClient.getQueryCache().getAll().some((query) => (
        query.queryKey[0] === "community"
        && ["bots", "invite-info"].includes(String(query.queryKey[1]))
      ))
      const settled = await Promise.allSettled([
        ...(viewerUserId
          ? [queryClient.query({ queryKey: communityKeys.profile(viewerUserId), queryFn: userProfileQueryFn(viewerUserId), staleTime: 0, select: undefined })]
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
      ])
      if (settled.some((result) => result.status === "rejected")) {
        throw new Error("identity reconciliation failed")
      }
    },
    "ephemeral-typing": () => clearAllTypingIndicators(queryClient),
    "machines": async () => {
      await queryClient.invalidateQueries({ queryKey: communityKeys.machines(), refetchType: "active" })
    },
    "bot-audits": async () => {
      await queryClient.invalidateQueries({
        queryKey: [...communityKeys.all, "bot"],
        exact: false,
        refetchType: "active",
      })
    },
    "bot-tasks": async () => {
      await queryClient.invalidateQueries({
        queryKey: communityKeys.botTasks(),
        refetchType: "active",
      })
    },
    "schedule": async () => {
      await queryClient.invalidateQueries({
        queryKey: communityKeys.schedule(),
        refetchType: "active",
      })
    },
    "work-threads": () =>
      reuseOrRunForegroundTask(queryClient, "work-threads", "work-threads", async () => {
        await queryClient.invalidateQueries({
          queryKey: communityKeys.workThreads(),
          refetchType: "active",
        })
      }),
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
