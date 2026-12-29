import type { CommunityApiError } from "@/lib/errors"
import { getCommunityRuntime, readCurrentCommunityChannelMeta } from "@/stores/community/runtime-owner"
import { notifyManager, type QueryClient, type Query } from "@tanstack/react-query"
import { communityKeys, isChannelScopedKey, isProfileCardKey, isServerScopedKey } from "@/lib/query-keys"
import { pruneChannelRefPointers } from "@/lib/community/messages/channel-ref-pointers"
import { clearTypingIndicator } from "@/lib/community/messages/typing"
import { takeMessageIdsForAccessScope } from "./message-access-scope"
import { clearLastChannel, getLastChannel } from "@/lib/community/navigation/last-channel"
import { clearLastMeLocation, getLastMeLeaf } from "@/lib/community/navigation/last-me-location"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "./collections"
import { channelMembershipKey, serverMembershipKey } from "./schema"
import {
  applyBotVisibilityTransition,
  collectCachedDirectBotTargets,
  hasVisibleBotServerCache,
  isViewerOwnedBotId,
  pruneBotTasksForMessage,
  pruneSidebarFollowingBots,
  resolveChannelServerId,
  retireBotCaches,
  scrubBotMembersByPredicate,
  scrubProfileCards,
  scrubServerMemberBotInCache,
} from "@/lib/community/bots/bot-cache-lifecycle"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { type CommunityFreshQueryProof, assertCommunityLiveSnapshotTokenCurrent, canonicalEntityKey, canonicalRevisionState, collectionRows, deleteRows, garbageCollectCommunityProfiles, getCanonicalCommunityChannels, isProtectedFromQueryWrite, patchRows, withCanonicalWriteContext } from "./sync-internal"

function pruneInboxCaches(
  queryClient: QueryClient,
  channelIds: ReadonlySet<string>,
  serverId: string | null,
) {
  const markedKey = communityKeys.inboxMarked()
  const markedQuery = queryClient.getQueryCache().find({ queryKey: markedKey, exact: true })
  const marked = markedQuery?.state.data as {
    marked: Array<{ channelId: string; serverId: string | null }>
  } | undefined
  if (marked) {
    const remaining = marked.marked.filter((entry) => (
      !channelIds.has(entry.channelId) && (!serverId || entry.serverId !== serverId)
    ))
    if (marked.marked.length > 0 && remaining.length === 0) markedQuery!.reset()
    else queryClient.setQueryData(markedKey, { ...marked, marked: remaining })
  }
  void queryClient.invalidateQueries({
    queryKey: communityKeys.inbox(),
    refetchType: "active",
  })
}

function clearChannelTransientState(
  registry: CommunityDbRegistry,
  channelIds: ReadonlySet<string>,
  serverId: string | null,
  preserveQuery?: Query,
  options?: { queries?: ReadonlySet<Query>; assertView?: () => void; skipFollowingBots?: boolean },
) {
  const messageIds = new Set([
    ...takeMessageIdsForAccessScope(registry.queryClient, channelIds, serverId),
    ...collectionRows(registry, "messages")
      .filter((row) => channelIds.has(row.channelId))
      .map((row) => row.id),
  ])
  for (const messageId of messageIds) {
    void registry.queryClient.cancelQueries({
      queryKey: communityKeys.message(messageId),
      exact: true,
    })
    registry.queryClient.removeQueries({
      queryKey: communityKeys.message(messageId),
      exact: true,
    })
  }
  if (serverId) void registry.queryClient.invalidateQueries({ queryKey: communityKeys.forumSidebarThreads(serverId), exact: true })
  if (channelIds.size === 0) return
  registry.runtime.ws.actions.deleteChannelTitles(channelIds)
  for (const entry of registry.runtime.messageStream.get().entries.values()) {
    if (channelIds.has(entry.scope.id)) registry.runtime.messageStream.actions.removeScope(entry.scope)
  }
  const community = registry.runtime.ui.get()
  for (const channelId of channelIds) {
    for (const scope of [`ch:${channelId}`, `dm:${channelId}`]) {
      for (const userId of community.typingByScope.get(scope)?.keys() ?? []) {
        clearTypingIndicator(registry.queryClient, scope, userId)
      }
    }
  }
  pruneInboxCaches(registry.queryClient, channelIds, null)
  if (!options?.skipFollowingBots) {
    pruneSidebarFollowingBots(registry.queryClient, { channelIds, serverId: serverId ?? undefined })
  }
  if (serverId) {
    const remembered = getLastChannel(serverId)
    if (remembered && channelIds.has(remembered)) clearLastChannel(serverId)
  } else {
    const remembered = getLastMeLeaf()
    if (remembered && channelIds.has(remembered) && registry.runtime.ws.get().channelAccessScopes.get(remembered)?.denialCode !== "blocked") clearLastMeLocation()
  }
  let viewCurrent = true
  try { options?.assertView?.() } catch { viewCurrent = false }
  if (viewCurrent && !preserveQuery && community.currentChannelId && channelIds.has(community.currentChannelId)) {
    registry.runtime.ui.actions.setCurrentChannelId(null)
  }
  const subscription = { ...community.subscription }
  if (subscription.channelId && channelIds.has(subscription.channelId)) delete subscription.channelId
  if (subscription.secondaryChannelId && channelIds.has(subscription.secondaryChannelId)) {
    delete subscription.secondaryChannelId
    registry.runtime.ui.setState((state) => ({ ...state, secondaryChannelOwner: null }))
  }
  if (subscription.dmConversationId && channelIds.has(subscription.dmConversationId)) {
    delete subscription.dmConversationId
  }
  registry.runtime.ui.setState((state) => ({ ...state, subscription }))
  if (community.pendingReply && channelIds.has(community.pendingReply.channelId)) {
    registry.runtime.ui.actions.setPendingReply(null)
  }
  const predicate = (query: Query) => {
    if (query === preserveQuery || options?.queries && !options.queries.has(query)) return false
    const key = query.queryKey
    if (key[0] !== "community" || key[1] === "db") return false
    if ((key[1] === "channel" || key[1] === "dm") && channelIds.has(String(key[2]))) return true
    if (key[1] === "message-context" && channelIds.has(String(key[3]))) return true
    if (
      isServerScopedKey(key, "forum-sidebar-retained", { serverId: serverId ?? undefined, allowExtra: true })
      && channelIds.has(String(key[4]))
    ) return true
    const data = query.state.data as { channelId?: unknown; scope?: { channelId?: unknown } } | undefined
    return typeof data?.channelId === "string" && channelIds.has(data.channelId)
      || typeof data?.scope?.channelId === "string" && channelIds.has(data.scope.channelId)
  }
  void registry.queryClient.cancelQueries({ predicate })
  registry.queryClient.removeQueries({ predicate })
}

export function retireCommunityNotificationScope(registry: CommunityDbRegistry, channelId: string) {
  const scope = collectionRows(registry, "attentionScopes").find((row) => row.channelId === channelId)
  if (!scope) return
  if (scope.attentionCount === 0) {
    deleteRows(registry, "attentionScopes", (row) => row.channelId === channelId, [scope.scopeId])
  } else {
    patchRows(
      registry,
      "attentionScopes",
      (row) => ({
        ...row,
        ordinaryUnread: false,
        ...(row.passiveUnread !== undefined ? { passiveUnread: false } : {}),
        unreadCount: 0,
      }),
      (row) => row.channelId === channelId,
      [scope.scopeId],
      ["ordinaryUnread", "passiveUnread", "unreadCount"],
    )
  }
}

function unblockedAcceptedFriendIds(registry: CommunityDbRegistry): Set<string> {
  const friendships = collectionRows(registry, "friendships")
  const blockedIds = new Set(friendships.filter((r) => r.kind === "blocked").map((r) => r.userId))
  return new Set(
    friendships.filter((r) => r.kind === "accepted" && !blockedIds.has(r.userId)).map((r) => r.userId),
  )
}

export function hadPriorScopePresence(
  registry: CommunityDbRegistry,
  userId: string,
  serverId: string | null,
  channelId?: string,
): boolean {
  if (serverId) {
    return registry.collections.serverMemberships.has(serverMembershipKey(serverId, userId))
      || registry.queryClient.getQueryData(communityKeys.profile(userId, serverId)) !== undefined
  }
  if (!channelId) return false
  return registry.collections.channelMemberships.has(channelMembershipKey(channelId, userId, "access"))
    || registry.collections.channelMemberships.has(channelMembershipKey(channelId, userId, "notify"))
    || registry.queryClient.getQueryCache().findAll({
      queryKey: communityKeys.channelMembers(channelId),
    }).some((q) => (
      q.state.data as { members?: Array<{ userId: string }> } | undefined
    )?.members?.some((m) => m.userId === userId))
}

export function reconcileDemotedServerBots(
  registry: CommunityDbRegistry,
  userIds: readonly string[],
  serverId: string | null,
): void {
  if (userIds.length === 0) return
  if (serverId) {
    for (const uid of userIds) scrubServerMemberBotInCache(registry.queryClient, serverId, uid)
  }
  downgradeBotsWithoutVisibleSource(registry, userIds, serverId)
}

export function downgradeBotsWithoutVisibleSource(
  registry: CommunityDbRegistry,
  candidateUserIds?: Iterable<string>,
  excludeServerId?: string | null,
): string[] {
  const acceptedIds = unblockedAcceptedFriendIds(registry)
  const wsState = registry.runtime.ws.get()
  const rawIds = candidateUserIds ?? [
    ...collectionRows(registry, "profiles").filter((p) => p.kind === "bot").map((p) => p.id),
    ...[...wsState.botActivityById].filter(([, a]) => Boolean(a)).map(([id]) => id),
  ]
  const downgraded = [...new Set(rawIds)].filter((userId) => {
    if (!userId || userId === registry.accountId || acceptedIds.has(userId) || wsState.botRuntimeById.has(userId)) {
      return false
    }
    const profile = registry.collections.profiles.get(userId)
    return (profile?.kind === "bot" || Boolean(wsState.botActivityById.get(userId)))
      && !isViewerOwnedBotProfile(profile, registry.accountId)
      && !hasVisibleBotServerCache(registry, userId, excludeServerId)
  })
  if (downgraded.length === 0) return downgraded
  registry.runtime.ws.actions.applyBotActivitySnapshot(downgraded, [])
  const patches = downgraded
    .filter((id) => registry.collections.profiles.get(id)?.kind === "bot")
    .map((id) => ({ id, identityAbout: { kind: "human" as const } }))
  void writeCommunityProfilePatches(patches, registry)
  for (const userId of downgraded) scrubProfileCards(registry.queryClient, communityKeys.profile(userId), true)
  return downgraded
}

export function scrubCachedDirectBotsForUnloadedFriendRemove(registry: CommunityDbRegistry): void {
  const { userIds, memberKeys, profileKeys } = collectCachedDirectBotTargets(registry)
  const acceptedIds = unblockedAcceptedFriendIds(registry)
  const targetIds = new Set([...userIds].filter((uid) => !acceptedIds.has(uid)))
  if (targetIds.size === 0) return
  const seenScopes = new Set<string>()
  const scopes: Array<{
    kind: "channel-member"; channelId: string; userId: string; relation: "access" | "notify"
  }> = []
  const addScope = (channelId: string, userId: string, relation: "access" | "notify") => {
    const k = `${channelId}:${userId}:${relation}`
    if (seenScopes.has(k)) return
    seenScopes.add(k)
    scopes.push({ kind: "channel-member", channelId, userId, relation })
  }
  for (const key of memberKeys) {
    if (scrubBotMembersByPredicate(registry.queryClient, key, false, (uid) => targetIds.has(uid))) {
      void registry.queryClient.invalidateQueries({ queryKey: key, exact: true }, { cancelRefetch: true })
    }
    const channelId = typeof key[2] === "string" ? key[2] : null
    const relation = key[4] === "notify" ? "notify" : "access"
    if (channelId) {
      for (const uid of targetIds) addScope(channelId, uid, relation)
    }
  }
  for (const key of profileKeys) {
    if (typeof key[2] === "string" && targetIds.has(key[2])) scrubProfileCards(registry.queryClient, key, true)
  }
  for (const row of collectionRows(registry, "channelMemberships")) {
    if (targetIds.has(row.userId) && resolveChannelServerId(registry, row.channelId) === null) {
      addScope(row.channelId, row.userId, row.relation)
    }
  }
  if (scopes.length > 0) {
    void registry.retireAuxiliaryDisk(scopes)
      .catch((error: unknown) => console.error("Directory cache retirement failed", error))
  }
  downgradeBotsWithoutVisibleSource(registry, targetIds)
}

export function collectDirectBotHideCandidatesForFriendships(
  registry: CommunityDbRegistry,
  nextAccepted: ReadonlySet<string>,
): Set<string> {
  const { userIds } = collectCachedDirectBotTargets(registry)
  const result = new Set<string>()
  for (const uid of userIds) {
    if (!nextAccepted.has(uid) && uid !== registry.accountId && !isViewerOwnedBotId(registry, uid)) {
      result.add(uid)
    }
  }
  return result
}

export function reconcileNonServerFriendBotVisibility(
  registry: CommunityDbRegistry,
  userId: string,
  mode: "hide" | "restore",
): void {
  if (!userId || userId === registry.accountId) return
  const hide = mode === "hide"
  if (hide && isViewerOwnedBotProfile(registry.collections.profiles.get(userId), registry.accountId)) return
  applyBotVisibilityTransition(registry, {
    userId,
    nextKind: hide ? "human" : "bot",
    serverId: null,
    ...(hide ? {} : { prevKind: "human" as const }),
  })
  if (hide && !downgradeBotsWithoutVisibleSource(registry, [userId]).includes(userId)) {
    scrubProfileCards(registry.queryClient, communityKeys.profile(userId), true, false)
  }
}

export function purgeCommunityServer(registry: CommunityDbRegistry, serverId: string) {
  if (isProtectedFromQueryWrite(registry, "servers", serverId)) return
  void retireBotCaches(registry, [{ kind: "server-admin", id: serverId }])
  const removedChannelIds = collectChannelScopeIds(registry.queryClient, serverId)
  for (const id of removedChannelIds) registry.runtime.ws.actions.revokeChannelAccess(serverId, id)
  clearChannelTransientState(registry, removedChannelIds, serverId, undefined, { skipFollowingBots: true })
  pruneChannelRefPointers(registry, { serverId, channelIds: removedChannelIds })
  pruneInboxCaches(registry.queryClient, removedChannelIds, serverId)
  clearLastChannel(serverId)
  registry.runtime.ws.actions.revokeServerAccess(serverId)
  void registry.retireReadingDisk(removedChannelIds).catch((error: unknown) => console.error("Server cache retirement failed", error))
  void registry.retireAuxiliaryDisk([{ kind: "server", id: serverId }]).catch((error: unknown) => console.error("Directory cache retirement failed", error))
  registry.runtime.messageStream.actions.removeServer(serverId)
  registry.queryClient.setQueryData<string[]>(communityKeys.servers(), (current) => current?.filter((id) => id !== serverId))
  void registry.queryClient.cancelQueries({ queryKey: communityKeys.server(serverId) }, { revert: false })
  registry.queryClient.removeQueries({ queryKey: communityKeys.server(serverId) })
  for (const query of registry.queryClient.getQueryCache().findAll({ queryKey: ["community", "profile"] })) {
    if (isProfileCardKey(query.queryKey) && query.queryKey.length === 4 && query.queryKey[3] === serverId) {
      scrubProfileCards(registry.queryClient, query.queryKey, true)
    }
  }
  const community = registry.runtime.ui.get()
  if (community.currentServerId === serverId) {
    registry.runtime.ui.actions.setCurrentChannelId(null)
    registry.runtime.ui.actions.setCurrentServerId(null)
  }
  notifyManager.batch(() => {
    deleteRows(registry, "servers", (row) => row.id === serverId, [serverId])
    deleteRows(registry, "categories", (row) => row.serverId === serverId)
    deleteRows(registry, "channels", (row) => removedChannelIds.has(row.id), removedChannelIds)
    deleteRows(registry, "serverMemberships", (row) => row.serverId === serverId)
    deleteRows(registry, "channelMemberships", (row) => removedChannelIds.has(row.channelId))
    deleteRows(registry, "messages", (row) => removedChannelIds.has(row.channelId))
    deleteRows(registry, "readStates", (row) => removedChannelIds.has(row.channelId))
    deleteRows(registry, "attentionScopes", (row) => (
      row.serverId === serverId || removedChannelIds.has(row.channelId)
    ))
    deleteRows(registry, "attentionItems", (row) => (
      Boolean(row.scopeId && removedChannelIds.has(row.scopeId) || row.childChannelId && removedChannelIds.has(row.childChannelId) || row.readTarget && removedChannelIds.has(row.readTarget.channelId))
    ))
    deleteRows(registry, "folderItems", (row) => row.serverId === serverId)
    deleteRows(registry, "notificationSettings", (row) => (
      row.serverId === serverId || Boolean(row.channelId && removedChannelIds.has(row.channelId))
    ))
    garbageCollectCommunityProfiles(registry)
    downgradeBotsWithoutVisibleSource(registry)
  })
}

type ThreadPageLike = {
  serverId?: string | null
  threads?: Array<{ id?: string }>
}

export function collectChannelScopeIds(
  queryClient: QueryClient,
  serverId: string | null,
  channelId?: string,
) {
  const ids = new Set<string>(channelId ? [channelId] : [])
  const store = getCommunityRuntime(queryClient).ui.get()
  const current = readCurrentCommunityChannelMeta(queryClient)
  if (store.currentServerId === serverId && store.currentChannelId
    && (!channelId || current?.parentChannelId === channelId)) ids.add(store.currentChannelId)
  for (const [id, scope] of getCommunityRuntime(queryClient).ws.get().channelAccessScopes) {
    if (scope.serverId === serverId && (!channelId || scope.parentChannelId === channelId)) ids.add(id)
  }
  for (const row of getCanonicalCommunityChannels(queryClient)) {
    if (row.serverId === serverId && (!channelId || row.parentChannelId === channelId)) ids.add(row.id)
  }
  for (const { scope } of getCommunityRuntime(queryClient).messageStream.get().entries.values()) {
    if (!channelId && scope.kind === "channel" && scope.serverId === serverId) ids.add(scope.id)
  }
  const registry = getCommunityDbRegistry(queryClient)
  for (const row of registry?.collections.channels.values() ?? []) {
    if (row.serverId === serverId && (!channelId || row.id === channelId || row.parentChannelId === channelId)) ids.add(row.id)
  }
  for (const [key, data] of queryClient.getQueriesData<
    ThreadPageLike | { pages: ThreadPageLike[] }
  >({
    queryKey: ["community", "channel"],
    predicate: (query) =>
      isChannelScopedKey(query.queryKey, "threads", true) && (!channelId || query.queryKey[2] === channelId),
  })) {
    if (!data) continue
    const pages = "pages" in data ? data.pages : [data]
    for (const page of pages) {
      if (page.serverId !== serverId) continue
      ids.add(key[2] as string)
      for (const thread of page.threads ?? []) if (thread.id) ids.add(thread.id)
    }
  }
  return ids
}

export function retireCommunityChannelReading(
  registry: CommunityDbRegistry,
  channelId: string,
  options: { reason: "read-denied" | "resource-deleted"; denialCode?: CommunityApiError["code"]; serverId?: string | null; preserveQuery?: Query; queries?: ReadonlySet<Query>; assertView?: () => void; clearTransient?: boolean },
) {
  if (options.reason === "resource-deleted") void retireBotCaches(registry, { kind: "channel", channelId })
  const root = registry.collections.channels.get(channelId)
  const serverId = options.serverId === undefined ? root?.serverId ?? null : options.serverId
  const removed = collectChannelScopeIds(registry.queryClient, serverId, channelId)
  const revoke = (id: string) => options.denialCode === undefined
    ? registry.runtime.ws.actions.revokeChannelAccess(serverId, id)
    : registry.runtime.ws.actions.revokeChannelAccess(serverId, id, options.denialCode)
  for (const id of revoke(channelId)) removed.add(id)
  for (const id of removed) if (!registry.runtime.ws.actions.isChannelAccessRevoked(id, serverId)) revoke(id)
  void registry.retireReadingDisk(removed, options.reason === "resource-deleted")
    .catch((error: unknown) => console.error("Channel cache retirement failed", error))
  pruneChannelRefPointers(registry, { channelIds: removed })
  if (options.clearTransient !== false) clearChannelTransientState(registry, removed, serverId, options.preserveQuery, options)
  withCanonicalWriteContext(registry.queryClient, { kind: "event" }, () => notifyManager.batch(() => {
    patchRows(registry, "channels", (row) => ({ ...row, preview: "" }),
      (row) => removed.has(row.id), removed, ["preview"])
    deleteRows(registry, "messages", (row) => removed.has(row.channelId))
    if (options.reason === "resource-deleted") {
      const orphanedThreadMessageIds = collectionRows(registry, "messages")
        .filter((row) => row.thread && removed.has(row.thread.id))
        .map((row) => row.id)
      if (orphanedThreadMessageIds.length > 0) {
        const orphanedSet = new Set(orphanedThreadMessageIds)
        patchRows(
          registry,
          "messages",
          (row) => {
            if (!row.thread || !removed.has(row.thread.id)) return row
            const { thread: _removedThread, ...rest } = row
            return rest
          },
          (row) => orphanedSet.has(row.id),
          orphanedThreadMessageIds,
          ["thread"],
        )
      }
    }
    deleteRows(registry, "readStates", (row) => removed.has(row.channelId))
    deleteRows(registry, "attentionScopes", (row) => removed.has(row.channelId))
    deleteRows(registry, "attentionItems", (row) => Boolean(row.scopeId && removed.has(row.scopeId) || row.childChannelId && removed.has(row.childChannelId) || row.readTarget && removed.has(row.readTarget.channelId)))
    if (options.reason === "resource-deleted" || root?.type !== "dm") {
      deleteRows(registry, "channels", (row) => removed.has(row.id), removed)
      deleteRows(registry, "channelMemberships", (row) => removed.has(row.channelId))
      deleteRows(registry, "notificationSettings", (row) => Boolean(row.channelId && removed.has(row.channelId)))
      garbageCollectCommunityProfiles(registry)
    }
  }))
  return removed
}

export function purgeCommunityChannel(registry: CommunityDbRegistry, channelId: string, clearTransient = true, preserveQuery?: Query) {
  if (isProtectedFromQueryWrite(registry, "channels", channelId) || !registry.collections.channels.has(channelId) && registry.runtime.ws.actions.isChannelAccessRevoked(channelId)) return
  retireCommunityChannelReading(registry, channelId, { reason: "resource-deleted", clearTransient, preserveQuery })
}

export function purgeCommunityForumPost(registry: CommunityDbRegistry, unit: { childChannelId: string; openerMessageId: string; serverId?: string }, options?: { queries?: ReadonlySet<Query>; assertView?: () => void }) {
  void registry.retireAuxiliaryDisk([{ kind: "message", id: unit.openerMessageId }]).catch(error => console.error("Message cache retirement failed", error))
  pruneBotTasksForMessage(registry.queryClient, unit.openerMessageId)
  for (const key of [communityKeys.messageMarked(unit.openerMessageId), communityKeys.reactionDetails(unit.openerMessageId)]) {
    const query = registry.queryClient.getQueryCache().find({ queryKey: key, exact: true })
    void query?.cancel({ revert: false })
    query?.setState({ data: undefined, dataUpdatedAt: 0 })
    registry.queryClient.removeQueries({ queryKey: key, exact: true })
  }
  withCanonicalWriteContext(registry.queryClient, { kind: "event" }, () => notifyManager.batch(() => {
    if (registry.collections.channels.has(unit.childChannelId) || !registry.runtime.ws.actions.isChannelAccessRevoked(unit.childChannelId, unit.serverId)) retireCommunityChannelReading(registry, unit.childChannelId, { reason: "resource-deleted", serverId: unit.serverId, ...options })
    deleteRows(registry, "messages", (row) => row.id === unit.openerMessageId, [unit.openerMessageId], [unit.openerMessageId])
    deleteRows(registry, "attentionItems", (row) => row.childChannelId === unit.childChannelId || row.messageId === unit.openerMessageId)
  }))
}

export function publishCommunityDeletedForumPost(queryClient: QueryClient, unit: { childChannelId: string; openerMessageId: string; serverId?: string }, proof: CommunityFreshQueryProof, options?: { queries?: ReadonlySet<Query>; assertView?: () => void }) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const state = canonicalRevisionState(queryClient)
  if ((state.entityRevisions.get(canonicalEntityKey("channels", unit.childChannelId)) ?? 0) > proof.token.canonicalRevision || (state.entityRevisions.get(canonicalEntityKey("messages", unit.openerMessageId)) ?? 0) > proof.token.canonicalRevision) return false
  purgeCommunityForumPost(proof.token.registry!, unit, options)
  return true
}
