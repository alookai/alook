"use client"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { useMemo } from "react"
import { createStore, useSelector } from "@tanstack/react-store"
import {
useQuery,
useMutationState,
useQueryClient,
type QueryClient,
type QueryFunctionContext,
type UseQueryResult,
} from "@tanstack/react-query"
import { isAbortError } from "@/lib/errors"

import { apiFetch } from "@/lib/api/client"
import { apiFetchCommunity } from "@/lib/community/account-cache-lifecycle"
import { communityKeys } from "@/lib/query-keys"
import { COMMUNITY_INBOX_CONTEXT_HEADER, type CommunityResourceBundle } from "@alook/shared"
import type {
InboxFriendRequest,
InboxTodo,
Marked,
Mention,
UnreadChannel,
UnreadDm,
UnreadServer,
UnreadWorkThread,
} from "@/lib/community/models/inbox"
import { communityScopeAllowsAccess } from "@/stores/community/ws-store"
import { communityServerRetirementId, communityServerRetirementKey } from "@/lib/community-db/message-access-scope"
import { useCommunityWsStore } from "@/stores/community/ws"
import {
materializeCanonicalMessage,
useOptionalCommunityDbRegistry,
useChannelsByIds,
useCanonicalIdentitiesByUserId,
useCanonicalMessagesById,
useCanonicalServersById,
useDmProjection,
} from "@/lib/community-db/projections"
import {
assertCommunityLiveSnapshotTokenCurrent,
captureCommunityLiveSnapshotToken,
publishCommunityResourceBundle,
} from "@/lib/community-db/sync"
import { useAccountAttentionProjection } from "./use-account-attention"
import { useIncludedWorkThreads } from "@/lib/community-db/work-thread-attention"

class StaleReadError extends Error {
  constructor() {
    super("stale D1 read")
    this.name = "StaleReadError"
  }
}

function throwIfStale<T extends { stale?: boolean }>(value: T): T {
  if (value.stale) throw new StaleReadError()
  return value
}

const EMPTY_MARKED: readonly Marked[] = Object.freeze([])
const EMPTY_RESTORATION = createStore({ captured: false, names: new Set<string>(), hasData: false })


/**
 * The account attention snapshot is the only source for the badge, Unreads,
 * Mentions, and friend-request rows. All owner records arrive in that same
 * fenced response and are published atomically with its scopes and items.
 */
export function useInboxAttention() {
  const query = useAccountAttentionProjection()
  const registry = useOptionalCommunityDbRegistry()
  const viewerId = registry?.accountId ?? null
  const hasRestoredAttention = useSelector(
    registry ? registry.restoration : EMPTY_RESTORATION,
    (state) => state.names.has("attentionScopes") || state.names.has("readStateClock"),
  )
  const channelIds = useMemo(() => {
    const ids = new Set<string>()
    for (const scope of query.scopes) {
      ids.add(scope.channelId)
      if (scope.parentChannelId) ids.add(scope.parentChannelId)
    }
    for (const item of query.items) {
      if (item.scopeId) ids.add(item.scopeId)
      if (item.childChannelId) ids.add(item.childChannelId)
    }
    return [...ids]
  }, [query.items, query.scopes])
  const channelsById = useChannelsByIds(channelIds, channelIds.length > 0)
  const messageIds = useMemo(() => [...new Set(query.items.flatMap((item) => item.messageId ? [item.messageId] : []))], [query.items])
  const messagesById = useCanonicalMessagesById(messageIds)
  const friendRequestActorIds = useMemo(() => {
    const ids = new Set<string>()
    for (const item of query.items) {
      if (item.kind === "friend_request" && item.actorUserId) ids.add(item.actorUserId)
    }
    return [...ids]
  }, [query.items])
  const profilesById = useCanonicalIdentitiesByUserId(friendRequestActorIds, friendRequestActorIds.length > 0)
  const serversById = useCanonicalServersById()
  const dmProjection = useDmProjection({ includePresence: false })
  const includedWorkThreads = useIncludedWorkThreads()

  const projected = useMemo(() => {
    const scopesById = new Map(query.scopes.map((scope) => [scope.scopeId, scope]))
    const dmById = new Map((dmProjection ?? []).map((dm) => [dm.id, dm]))
    const grouped = new Map<string, Map<string, UnreadChannel>>()
    const dms: UnreadDm[] = []
    const workThreads: UnreadWorkThread[] = []

    for (const scope of query.scopes) {
      if (scope.kind === "work_thread") {
        const needsInput = Boolean(scope.needsInput)
        const hasUnread = scope.ordinaryUnread || Boolean(scope.passiveUnread) || scope.attentionCount > 0
        if (!needsInput && !hasUnread) continue
        const meta = includedWorkThreads.get(scope.channelId)
        const channel = channelsById.get(scope.channelId)
        workThreads.push({
          channelId: scope.channelId,
          title: meta?.title || channel?.name || "New thread",
          status: meta?.status ?? (needsInput ? "waiting_input" : "idle"),
          needsInput,
          lastMessageAt: meta?.lastMessageAt ?? channel?.lastMessageAt ?? "",
          lastUnreadSeq: Math.max(scope.lastUnreadSeq, meta?.lastUnreadSeq ?? 0),
          unreadCount: scope.unreadCount ?? meta?.unreadCount,
          pendingInput: meta?.pendingInput ?? null,
        })
        continue
      }
      if (!scope.ordinaryUnread && scope.attentionCount <= 0) continue
      const channel = channelsById.get(scope.channelId)
      if (!scope.serverId) {
        if (scope.parentChannelId) {
          const parentDm = dmById.get(scope.parentChannelId)
          if (!channel || !parentDm) continue
          dms.push({
            channelId: channel.id,
            kind: "group_dm_thread",
            parentChannelId: parentDm.id,
            threadName: channel.name ?? "Thread",
            otherUserId: parentDm.userId,
            otherUserName: parentDm.name,
            otherUserDiscriminator: parentDm.discriminator,
            otherUserAvatar: parentDm.avatar,
            otherUserAvatarVersion: parentDm.avatarVersion,
            ...(parentDm.memberCount !== undefined ? { memberCount: parentDm.memberCount } : {}),
            ...(parentDm.memberPreviews ? { memberPreviews: parentDm.memberPreviews } : {}),
            lastMessageAt: channel.lastMessageAt ?? "",
            lastUnreadSeq: Math.max(scope.lastUnreadSeq, scope.lastAttentionSeq ?? 0),
            unreadCount: scope.ordinaryUnread ? scope.unreadCount : scope.attentionCount,
            ...(!scope.ordinaryUnread ? { mentionsOnly: true } : {}),
          })
          continue
        }
        const dm = dmById.get(scope.channelId)
        if (!channel || !dm) continue
        dms.push({
          channelId: dm.id,
          ...(dm.kind ? { kind: dm.kind } : {}),
          otherUserId: dm.userId,
          otherUserName: dm.name,
          otherUserDiscriminator: dm.discriminator,
          otherUserAvatar: dm.avatar,
          otherUserAvatarVersion: dm.avatarVersion,
          ...(dm.memberCount !== undefined ? { memberCount: dm.memberCount } : {}),
          ...(dm.memberPreviews ? { memberPreviews: dm.memberPreviews } : {}),
          lastMessageAt: channel.lastMessageAt ?? "",
          lastUnreadSeq: Math.max(scope.lastUnreadSeq, scope.lastAttentionSeq ?? 0),
          unreadCount: scope.ordinaryUnread ? scope.unreadCount : scope.attentionCount,
          ...(!scope.ordinaryUnread ? { mentionsOnly: true } : {}),
        })
        continue
      }
      if (!channel) continue
      const serverChannels = grouped.get(scope.serverId) ?? new Map<string, UnreadChannel>()
      grouped.set(scope.serverId, serverChannels)

      if (scope.parentChannelId) {
        const parent = channelsById.get(scope.parentChannelId)
        if (!parent) continue
        const parentRow = serverChannels.get(parent.id) ?? {
          channelId: parent.id,
          channelName: parent.name ?? "",
          type: parent.type === "forum" ? "forum" : "text",
          lastMessageAt: parent.lastMessageAt ?? "",
          mentionCount: 0,
          hasDirectUnread: false,
          children: [],
        }
        parentRow.children.push({
          channelId: channel.id,
          channelName: channel.name ?? "",
          type: "thread",
          lastMessageAt: channel.lastMessageAt ?? "",
          lastUnreadSeq: Math.max(scope.lastUnreadSeq, scope.lastAttentionSeq ?? 0),
          unreadCount: scope.ordinaryUnread ? scope.unreadCount : scope.attentionCount,
          mentionCount: scope.attentionCount,
          ...(!scope.ordinaryUnread ? { mentionsOnly: true } : {}),
          parentChannelId: parent.id,
          ...(channel.parentMessageId ? { openerMessageId: channel.parentMessageId } : {}),
          ...(channel.openerSeq === undefined ? {} : { openerSeq: channel.openerSeq }),
          ...(channel.openerUnread === undefined ? {} : { openerUnread: channel.openerUnread }),
        })
        serverChannels.set(parent.id, parentRow)
        continue
      }

      const previous = serverChannels.get(channel.id)
      serverChannels.set(channel.id, {
        channelId: channel.id,
        channelName: channel.name ?? "",
        type: channel.type === "forum" ? "forum" : "text",
        lastMessageAt: channel.lastMessageAt ?? "",
        lastUnreadSeq: Math.max(scope.lastUnreadSeq, scope.lastAttentionSeq ?? 0),
        unreadCount: scope.ordinaryUnread ? scope.unreadCount : scope.attentionCount,
        mentionCount: scope.attentionCount,
        ...(!scope.ordinaryUnread ? { mentionsOnly: true } : {}),
        hasDirectUnread: scope.ordinaryUnread || scope.attentionCount > 0,
        children: previous?.children ?? [],
      })
    }

    for (const item of query.items) {
      if (item.kind !== "forum_post" || !item.scopeId || !item.childChannelId || !item.messageId || item.openerSeq === undefined) continue
      const scope = scopesById.get(item.scopeId)
      const parent = scope ? channelsById.get(scope.channelId) : undefined
      const child = channelsById.get(item.childChannelId)
      if (!scope?.serverId || !parent || child?.parentChannelId !== parent.id || child.parentMessageId !== item.messageId) continue
      const serverChannels = grouped.get(scope.serverId) ?? new Map<string, UnreadChannel>()
      grouped.set(scope.serverId, serverChannels)
      const previous = serverChannels.get(parent.id)
      serverChannels.set(parent.id, {
        channelId: parent.id,
        channelName: parent.name ?? "",
        type: "forum",
        lastMessageAt: parent.lastMessageAt ?? "",
        lastUnreadSeq: Math.max(previous?.lastUnreadSeq ?? 0, scope.lastUnreadSeq, item.openerSeq),
        unreadCount: scope.ordinaryUnread ? scope.unreadCount : scope.attentionCount,
        mentionCount: scope.attentionCount,
        ...(!scope.ordinaryUnread ? { mentionsOnly: true } : {}),
        hasDirectUnread: true,
        children: previous?.children ?? [],
        forumOpeners: [...(previous?.forumOpeners ?? []), {
          channelId: child.id,
          channelName: child.name ?? "",
          type: "thread",
          lastMessageAt: child.lastMessageAt ?? "",
          mentionCount: 0,
          parentChannelId: parent.id,
          openerMessageId: item.messageId,
          openerSeq: item.openerSeq,
          openerUnread: true,
        }],
      })
    }

    const servers: UnreadServer[] = [...grouped].flatMap(([serverId, rows]) => {
      const server = serversById.get(serverId)
      if (!server) return []
      const channels = [...rows.values()]
        .map((channel) => ({
          ...channel,
          children: channel.children
            .slice()
            .sort((left, right) => right.lastMessageAt.localeCompare(left.lastMessageAt)),
        }))
        .sort((left, right) => right.lastMessageAt.localeCompare(left.lastMessageAt))
      return [{ serverId, serverName: server.name, serverIcon: server.icon, channels }]
    })
    dms.sort((left, right) => right.lastMessageAt.localeCompare(left.lastMessageAt))
    workThreads.sort((left, right) => {
      if (left.needsInput !== right.needsInput) return left.needsInput ? -1 : 1
      return right.lastMessageAt.localeCompare(left.lastMessageAt) || left.channelId.localeCompare(right.channelId)
    })

    const friendRequests: InboxFriendRequest[] = query.items.flatMap((item) => {
      if (item.kind !== "friend_request" || !item.actorUserId) return []
      const profile = profilesById.get(item.actorUserId)
      if (!profile) return []
      return [{
        id: item.sourceId,
        userId: item.actorUserId,
        name: profile.name ?? "Deleted user",
        avatar: profile.avatar ?? "",
        avatarVersion: profile.avatarVersion ?? null,
        createdAt: item.createdAt,
      }]
    })

    const mentions: Mention[] = query.items.flatMap((item) => {
      if (
        item.kind !== "mention" && item.kind !== "reply"
        || !item.scopeId
        || !item.messageId
      ) return []
      const scope = scopesById.get(item.scopeId)
      const channel = scope ? channelsById.get(scope.channelId) : undefined
      const message = messagesById?.get(item.messageId)
      if (!scope || !channel || !message) return []
      return [{
        id: item.sourceId,
        kind: item.kind,
        server: scope.serverId
          ? serversById.get(scope.serverId)?.name ?? ""
          : dmById.get(scope.parentChannelId ?? scope.channelId)?.name ?? "",
        ...(scope.serverId ? { serverId: scope.serverId } : {}),
        channel: channel.name ?? "",
        channelId: channel.id,
        m: message,
      }]
    })

    const todos: InboxTodo[] = query.items.flatMap((item) => {
      if (item.kind !== "question" || !item.scopeId || !item.messageId) return []
      const channel = channelsById.get(item.scopeId)
      const message = messagesById?.get(item.messageId)
      if (!channel || !message?.decisionCard) return []
      if (viewerId && message.decisionCard.respondedUserIds?.includes(viewerId)) return []
      const serverId = channel.serverId ?? null
      const dm = !serverId ? dmById.get(channel.parentChannelId ?? channel.id) : undefined
      return [{
        id: item.id,
        messageId: item.messageId,
        channelId: channel.id,
        serverId,
        server: serverId
          ? serversById.get(serverId)?.name ?? ""
          : dm?.name ?? "",
        channel: channel.name ?? dm?.name ?? "",
        parentChannelId: channel.parentChannelId ?? null,
        createdAt: item.createdAt,
        m: message,
      }]
    })

    const conversations = new Set<string>()
    for (const server of servers) {
      for (const channel of server.channels) {
        if (channel.hasDirectUnread !== false) conversations.add(channel.channelId)
        for (const child of channel.children) conversations.add(child.channelId)
      }
    }
    for (const dm of dms) conversations.add(dm.channelId)
    for (const workThread of workThreads) conversations.add(workThread.channelId)
    for (const mention of mentions) conversations.add(mention.channelId ?? mention.id)
    for (const todo of todos) conversations.add(todo.channelId)
    const exactAttentionCount = conversations.size + friendRequests.length
    const needsInputWorkThreadCount = workThreads.reduce((count, wt) => count + (wt.needsInput ? 1 : 0), 0)
    const hasMarkableUnread = servers.length > 0 || dms.length > 0 || workThreads.some((wt) => !wt.needsInput || wt.lastUnreadSeq > 0)

    return { servers, dms, workThreads, needsInputWorkThreadCount, hasMarkableUnread, mentions, todos, friendRequests, exactAttentionCount }
  }, [
    channelsById,
    dmProjection,
    includedWorkThreads,
    messagesById,
    profilesById,
    query.items,
    query.scopes,
    serversById,
    viewerId,
  ])

  const hasProjectedUnread = projected.servers.length > 0 || projected.dms.length > 0 || projected.workThreads.length > 0
  const hasProjectedMention = projected.mentions.length > 0
  const hasOutstandingFriendRequest = projected.friendRequests.length > 0
  const isDisplayReady = query.data !== undefined || hasRestoredAttention || hasProjectedUnread || hasProjectedMention || hasOutstandingFriendRequest
  const isInitialError = !isDisplayReady && query.isError && !isAbortError(query.error)

  return {
    ...query,
    ...projected,
    hasUnread: hasProjectedUnread,
    hasMention: hasProjectedMention,
    hasTodo: projected.todos.length > 0,
    todosTruncated: Boolean(query.data?.todosTruncated),
    hasProjectedUnread,
    hasProjectedMention,
    hasOutstandingFriendRequest,
    isLoading: !isDisplayReady && !isInitialError,
    isInitialError,
  }
}

/** Compatibility alias for the friend-request counter in the DM layout. */
export function useInboxUnreads() {
  return useInboxAttention()
}

type MarkedResponse = MarkedWindowResponse & { resources: CommunityResourceBundle }
type MarkedWindowResponse = { marked: Array<Omit<Marked, "m"> & { m: Pick<Marked["m"], "id"> }> }

const inboxMarkedQueryFn = (queryClient: QueryClient) =>
  async ({ signal }: { signal?: AbortSignal } = {}) => {
    const publicationToken = captureCommunityLiveSnapshotToken(queryClient)
    const data = throwIfStale(await apiFetchCommunity<MarkedResponse & { stale?: boolean }>(
      "/api/community/users/me/marks",
      { signal, headers: { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" } }, publicationToken,
    ))
    await publishCommunityResourceBundle(queryClient, data.resources, { token: publicationToken, signal }, data.marked.map(row => ({ id: row.m.id, channelId: row.channelId })))
    return { marked: data.marked.map((row) => ({ ...row, m: { id: row.m.id } })) }
  }

export function useInboxMarked(enabled: boolean): UseQueryResult<MarkedWindowResponse> & {
  marked: Marked[]
  canonicalPending: boolean
  isDisplayReady: boolean
  isInitialError: boolean
} {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: communityKeys.inboxMarked(),
    queryFn: inboxMarkedQueryFn(queryClient),
    enabled,
  })
  const messageIds = useMemo(() => enabled ? (query.data?.marked.map((row) => row.m.id) ?? []) : [], [enabled, query.data?.marked])
  const canonicalMessages = useCanonicalMessagesById(messageIds)
  const pendingMarks = useMutationState({ filters: { mutationKey: ["community", "mark-command"], status: "pending" }, select: (mutation) => ({ messageId: (mutation.state.variables as { messageId: string }).messageId, marked: mutation.options.mutationKey?.[2] === true }) })
  const registry = useOptionalCommunityDbRegistry()
  const retiringServers = useMutationState({ filters: { mutationKey: communityServerRetirementKey, status: "pending" }, select: mutation => communityServerRetirementId(mutation, registry) })
  const revokedServerIds = useCommunityWsStore((state) => state.revokedServerIds)
  const channelAccessScopes = useCommunityWsStore((state) => state.channelAccessScopes)
  const eligible = useMemo(() => {
    const source = query.data?.marked ?? (EMPTY_MARKED as Marked[])
    if (!enabled || source.length === 0) return EMPTY_MARKED as Marked[]
    const latestPendingMark = new Map<string, boolean>()
    for (const command of pendingMarks) latestPendingMark.set(command.messageId, command.marked)
    const retiringSet = new Set(retiringServers)
    const accessState = { revokedServerIds, channelAccessScopes }
    return source.filter(marked => latestPendingMark.get(marked.m.id) !== false
      && communityScopeAllowsAccess(accessState, marked) && !(marked.serverId && retiringSet.has(marked.serverId)))
  }, [enabled, query.data?.marked, revokedServerIds, channelAccessScopes, pendingMarks, retiringServers])
  const marked = useMemo(() => {
    return eligible.flatMap((marked) => {
      const message = materializeCanonicalMessage(marked.m, canonicalMessages)
      return message ? [{ ...marked, m: message }] : []
    })
  }, [canonicalMessages, eligible])
  const isDisplayReady = query.data !== undefined && marked.length === eligible.length
  return { ...query, marked, isDisplayReady, isInitialError: query.isError && !isDisplayReady,
    canonicalPending: enabled && !!query.data && !query.isError && !isDisplayReady }
}

export type MessageMarkedResponse = { marked: boolean }

const messageMarkedQueryFn = (messageId: string) => async ({ client, signal }: QueryFunctionContext) => {
  const original = captureCommunityLiveSnapshotToken(client), key = communityKeys.messageMarked(messageId)
  if (!original.registry) throw new DOMException("Missing personal Marked owner", "AbortError")
  const query = client.getQueryCache().find({ queryKey: key, exact: true }), baseline = query?.state.dataUpdateCount
  const auxiliaryReadEpoch = await original.registry!.captureAuxiliaryReadEpoch()
  const assert = () => {
    assertCommunityLiveSnapshotTokenCurrent(client, original, signal)
    if (query && (client.getQueryCache().find({ queryKey: key, exact: true }) !== query || query.state.dataUpdateCount !== baseline)) throw new DOMException("Retired personal Marked read", "AbortError")
  }
  assert()
  const data = throwIfStale(await apiFetch<MessageMarkedResponse & { stale?: boolean }>(
    `/api/community/messages/${messageId}/marks`, communityRequestOptions(client, original, signal, assert)))
  assert()
  if (client.getMutationCache().findAll({ mutationKey: ["community", "mark-command"], status: "pending", predicate: mutation => (mutation.state.variables as { messageId: string }).messageId === messageId }).length)
    throw new DOMException("Personal Marked command is pending", "AbortError")
  if (typeof data.marked !== "boolean") throw new Error("Invalid personal Marked response")
  const message = original.registry.collections.messages.get(messageId)
  const channel = message ? original.registry.collections.channels.get(message.channelId) : undefined
  const scopeRef = message ? { channelId: message.channelId, ...(channel ? { serverId: channel.serverId, parentChannelId: channel.parentChannelId } : {}) } : undefined
  return { marked: data.marked, ...(scopeRef ? { scopeRef } : {}), observed: true, ...(auxiliaryReadEpoch ? { auxiliaryReadEpoch } : {}) }
}

export function useMessageMarked(
  messageId: string,
  enabled: boolean,
): UseQueryResult<MessageMarkedResponse> {
  const query = useQuery({
    queryKey: communityKeys.messageMarked(messageId),
    queryFn: messageMarkedQueryFn(messageId),
    enabled,
    staleTime: 30_000,
  })
  const pending = useMutationState({ filters: { mutationKey: ["community", "mark-command"], status: "pending", predicate: (mutation) => (mutation.state.variables as { messageId: string }).messageId === messageId }, select: (mutation) => mutation.options.mutationKey?.[2] === true }).at(-1)
  return { ...query, data: pending === undefined ? query.data : { marked: pending } } as UseQueryResult<MessageMarkedResponse>
}
