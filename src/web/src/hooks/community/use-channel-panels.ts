"use client"
import { communityRequestOptions, loadCommunityRequest } from "@/lib/community/account-cache-lifecycle"
import { webSdk } from "@/lib/alook-sdk"
import { useConversationPresentation } from "@/contexts/view-activity"
import { useMemo } from "react"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"

import { useMutationState, useQuery, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query"

import { communityKeys } from "@/lib/query-keys"
import type { Thread, Msg } from "@/lib/community/models/message"
import {
  materializeCanonicalMessages,
  useCanonicalMessagesById,
  useChildChannelsByParentId,
} from "@/lib/community-db/projections"
import {
  captureCommunityLiveSnapshotToken,
  publishCommunityResourceBundle,
  publishCommunityForumFeed,
  assertCommunityLiveSnapshotTokenCurrent,
} from "@/lib/community-db/sync"
import type { CommunityFreshQueryProof } from "@/lib/community-db/sync"
import { normalizeThreadResources, projectThread } from "@/lib/community/channels/forum-feed-window"
import { type CommunityThreadsRead, type CommunityChannelResource, type CommunityMessageResource } from "@alook/shared"
import type { ChannelRow } from "@/lib/community-db/schema"
import { forumTagsReadSchema, type ForumTagsSnapshot } from "@/lib/community/page-list-persistence"
import { shouldRefetchCommunityQueryOnReconnect } from "@/lib/community/navigation/conversation-read"
import { useCommunityOnlineAccount } from "./community-origin"
import { mergeOptimisticForumTags, useOptimisticForumAddedTags } from "./forum-optimistic-state"

export type ThreadsResponse = {
  threads: Array<Pick<CommunityChannelResource, "id"> & { openerMessageId?: CommunityMessageResource["id"] }>
  serverId: CommunityChannelResource["serverId"]
  parentType: string
  parentChannelId: CommunityChannelResource["id"]
}

const DM_SIDECHAT_THREADS_STALE_TIME_MS = 30_000

async function loadThreadResources(
  queryClient: QueryClient,
  channelId: string,
  proof: CommunityFreshQueryProof,
  options?: { minimal?: boolean },
) {
  const requestOptions = communityRequestOptions(queryClient, proof.token, proof.signal)
  const response = await webSdk.channels.listThreads<CommunityThreadsRead>(
    channelId,
    options?.minimal
      ? { archived: false }
      : { include: "parentMessage,firstMessage,tags,participants", archived: false },
    requestOptions,
  )
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  return normalizeThreadResources(channelId, response)
}

export const threadsQueryFn = (
  channelId: string,
  queryClient: QueryClient,
  options?: { minimal?: boolean },
) => async ({ signal }: { signal?: AbortSignal } = {}) => {
  const token = captureCommunityLiveSnapshotToken(queryClient, channelId), registry = getCommunityDbRegistry(queryClient)
  await registry?.ready
  assertCommunityLiveSnapshotTokenCurrent(queryClient, token, signal)
  await Promise.all([registry!.collections.channels.preload(), registry!.collections.messages.preload(), registry!.collections.channelMemberships.preload()])
  assertCommunityLiveSnapshotTokenCurrent(queryClient, token, signal)
  const data = await loadThreadResources(queryClient, channelId, { token, signal }, options)
  await publishCommunityForumFeed(queryClient, channelId, data, { token, signal })
  return { threads: data.threads.map((thread) => ({ id: thread.id, ...(thread.parentMessageId ? { openerMessageId: thread.parentMessageId } : {}) })), parentType: data.channel.type, serverId: data.channel.serverId ?? null, parentChannelId: channelId }
}

export function materializeThreadsResponse(data: ThreadsResponse | undefined, messages: ReadonlyMap<string, Msg> | undefined, channels: ReadonlyMap<string, ChannelRow>): Thread[] {
  if (!data) return []
  const items = data.threads.flatMap((window, index) => {
    const thread = channels.get(window.id), opener = window.openerMessageId ? messages?.get(window.openerMessageId) : undefined
    if (!thread || (window.openerMessageId && !opener) || thread.archived) return []
    const core = projectThread(thread, opener, data.parentType, thread.firstMessageId ? messages?.get(thread.firstMessageId) : undefined)
    return [{ index, item: { ...core, lastMessageAt: thread.lastMessageAt ?? thread.createdAt ?? "", parent: data.parentType === "forum" ? core.parent : { ...core.parent, text: core.parent.text.slice(0, 100) }, ...(window.openerMessageId ? { openerMessageId: window.openerMessageId } : {}) } }]
  })
  items.sort((a, b) => {
    const leftPinned = a.item.pinnedAt ?? null
    const rightPinned = b.item.pinnedAt ?? null
    if (leftPinned !== null && rightPinned !== null) {
      return (rightPinned > leftPinned ? 1 : rightPinned < leftPinned ? -1 : 0) || (b.item.id > a.item.id ? 1 : b.item.id < a.item.id ? -1 : 0)
    }
    if (leftPinned !== null) return -1
    if (rightPinned !== null) return 1
    return a.index - b.index
  })
  return items.map((entry) => entry.item)
}

function dmSidechatThreadsQueryOptions(channelId: string, queryClient: QueryClient) {
  return {
    queryKey: communityKeys.threads(channelId),
    queryFn: threadsQueryFn(channelId, queryClient, { minimal: true }),
    staleTime: DM_SIDECHAT_THREADS_STALE_TIME_MS,
  }
}

export function prefetchDmSidechatThreads(queryClient: QueryClient, channelId: string): void {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry?.runtime.lifecycle.get().active || !registry.isOnlineAccount()) return
  void queryClient.query(dmSidechatThreadsQueryOptions(channelId, queryClient)).catch(() => undefined)
}

export function useChannelThreadsSync(
  channelId: string,
  enabled = true,
  options?: { minimal?: boolean },
): { isFetching: boolean } {
  const queryClient = useQueryClient()
  const online = useCommunityOnlineAccount()
  const query = useQuery({
    ...(options?.minimal
      ? dmSidechatThreadsQueryOptions(channelId, queryClient)
      : { queryKey: communityKeys.threads(channelId), queryFn: threadsQueryFn(channelId, queryClient) }),
    enabled: enabled && online,
    subscribed: enabled,
    refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect,
  })
  return { isFetching: query.isFetching }
}

export function useThreads(channelId: string | null, requested = true): UseQueryResult<ThreadsResponse> & {
  threads: Thread[]
  canonicalPending: boolean
} {
  const queryClient = useQueryClient()
  const presented = useConversationPresentation()
  const online = useCommunityOnlineAccount()
  const enabled = !!channelId
  const active = enabled && presented && requested
  const channels = useChildChannelsByParentId(channelId, active)
  const query = useQuery({
    queryKey: enabled ? communityKeys.threads(channelId!) : communityKeys.threads("__none__"),
    queryFn: enabled
      ? threadsQueryFn(channelId!, queryClient)
      : (() => Promise.reject(new Error("disabled"))),
    enabled: active && online,
    subscribed: active,
    refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect,
  })
  const messageIds = useMemo(() => active ? (query.data?.threads.flatMap((thread) => [...(thread.openerMessageId ? [thread.openerMessageId] : []), ...(channels.get(thread.id)?.firstMessageId ? [channels.get(thread.id)!.firstMessageId!] : [])]) ?? []) : [], [active, query.data?.threads, channels])
  const canonicalMessages = useCanonicalMessagesById(messageIds)
  const threads = useMemo(() => active ? materializeThreadsResponse(query.data, canonicalMessages, channels) : [], [active, query.data, canonicalMessages, channels])
  return {
    ...query,
    threads,
    canonicalPending: active && !!query.data?.threads.length && !query.isError
      && (query.data.threads.some(row => !channels.has(row.id)) || messageIds.some(id => !canonicalMessages?.has(id))),
  }
}

export const forumTagsQueryFn = (channelId: string, queryClient: QueryClient) =>
  async ({ signal }: { signal?: AbortSignal } = {}): Promise<ForumTagsSnapshot> => {
    const token = captureCommunityLiveSnapshotToken(queryClient, channelId)
    const data = forumTagsReadSchema.parse(
      await loadCommunityRequest((o) => webSdk.channels.listMessageTags(channelId, o), token, signal),
    )
    assertCommunityLiveSnapshotTokenCurrent(queryClient, token, signal)
    return { ...data, observed: true }
  }

export function useForumTags(channelId: string | null, enabled: boolean): UseQueryResult<ForumTagsSnapshot> {
  const presented = useConversationPresentation()
  const online = useCommunityOnlineAccount()
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: communityKeys.forumTags(channelId ?? "__none__"),
    queryFn: channelId ? forumTagsQueryFn(channelId, queryClient) : () => Promise.reject(new Error("disabled")),
    enabled: !!channelId && enabled && presented && online,
    staleTime: (cached) => (cached.state.data?.observed !== true ? 0 : Infinity),
    refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect,
  })
  const optimisticAddedTags = useOptimisticForumAddedTags(null, channelId)
  const data = useMemo<ForumTagsSnapshot | undefined>(() => {
    if (!query.data || optimisticAddedTags.length === 0) return query.data
    const merged = mergeOptimisticForumTags(query.data.tags, optimisticAddedTags)
    return merged === query.data.tags ? query.data : { ...query.data, tags: merged }
  }, [query.data, optimisticAddedTags])
  return data === query.data ? query : ({ ...query, data } as UseQueryResult<ForumTagsSnapshot>)
}

export type PinsResponse = { pins: Array<Pick<CommunityMessageResource, "id">>; resources: import("@alook/shared").CommunityResourceBundle }
export type PinsWindowResponse = { pins: Array<Pick<CommunityMessageResource, "id">>; observed?: boolean }

const EMPTY_PINS: Msg[] = []
const EMPTY_PIN_IDS: string[] = []

export const pinsQueryFn = (channelId: string, queryClient: QueryClient) =>
  async ({ signal }: { signal?: AbortSignal } = {}): Promise<PinsWindowResponse> => {
    const publicationToken = captureCommunityLiveSnapshotToken(queryClient, channelId)
    const data = await loadCommunityRequest(
      (o) => webSdk.channels.listPins<PinsResponse>(channelId, o), publicationToken, signal,
    )
    await publishCommunityResourceBundle(queryClient, data.resources, { token: publicationToken, signal }, data.pins.map(row => ({ id: row.id, channelId })))
    queryClient.removeQueries({ queryKey: communityKeys.pinnedIdsSeed(channelId), exact: true })
    return { pins: data.pins.map((message) => ({ id: message.id })), observed: true }
  }

export function pinsQueryOptions(channelId: string, queryClient: QueryClient) {
  return {
    queryKey: communityKeys.pins(channelId),
    queryFn: pinsQueryFn(channelId, queryClient),
    staleTime: (cached: { state: { data?: PinsWindowResponse } }) => (cached.state.data?.observed !== true ? 0 : Infinity),
  }
}

export function usePins(channelId: string | null, requested = true): UseQueryResult<PinsWindowResponse> & {
  pins: Msg[]
  pinnedIds: readonly string[]
  canonicalPending: boolean
} {
  const queryClient = useQueryClient()
  const presented = useConversationPresentation()
  const online = useCommunityOnlineAccount()
  const enabled = !!channelId && requested
  const query = useQuery({
    queryKey: enabled ? communityKeys.pins(channelId!) : communityKeys.pins("__none__"),
    queryFn: enabled
      ? pinsQueryFn(channelId!, queryClient)
      : (() => Promise.reject(new Error("disabled"))),
    enabled: enabled && presented && online,
    subscribed: enabled && presented,
    staleTime: (cached) => (cached.state.data?.observed !== true ? 0 : Infinity),
    refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect,
  })
  const seededIdsQuery = useQuery<string[]>({
    queryKey: enabled ? communityKeys.pinnedIdsSeed(channelId!) : communityKeys.pinnedIdsSeed("__none__"),
    queryFn: () => EMPTY_PIN_IDS,
    enabled: false,
    subscribed: enabled && presented,
    staleTime: Infinity,
  })
  const pending = useMutationState({ filters: { mutationKey: ["community", "pin-command"], status: "pending" }, select: (mutation) => ({ channelId: (mutation.state.variables as { channelId: string }).channelId, messageId: (mutation.state.variables as { messageId: string }).messageId, pinned: mutation.options.mutationKey?.[2] === "pin" }) })
  const ids = useMemo(() => {
    const rawPins = query.data?.pins
    const hasPendingForChannel = pending.some((command) => command.channelId === channelId)
    if ((!rawPins || rawPins.length === 0) && !hasPendingForChannel) return EMPTY_PIN_IDS
    const next = new Set(rawPins?.map((row) => row.id) ?? [])
    for (const command of pending) if (command.channelId === channelId) { if (command.pinned) next.add(command.messageId); else next.delete(command.messageId) }
    return next.size === 0 ? EMPTY_PIN_IDS : [...next]
  }, [query.data?.pins, pending, channelId])
  const pinnedIds = useMemo(() => {
    if (query.data !== undefined) return ids
    const seeded = seededIdsQuery.data
    const hasPendingForChannel = pending.some((command) => command.channelId === channelId)
    if ((!seeded || seeded.length === 0) && !hasPendingForChannel) return EMPTY_PIN_IDS
    const next = new Set(seeded ?? [])
    for (const command of pending) if (command.channelId === channelId) { if (command.pinned) next.add(command.messageId); else next.delete(command.messageId) }
    return next.size === 0 ? EMPTY_PIN_IDS : [...next]
  }, [query.data, ids, seededIdsQuery.data, pending, channelId])
  const canonicalMessages = useCanonicalMessagesById(ids)
  const pins = useMemo(
    () => (ids.length === 0 ? EMPTY_PINS : materializeCanonicalMessages(ids.map((id) => ({ id })), canonicalMessages)),
    [canonicalMessages, ids],
  )
  return {
    ...query,
    pins,
    pinnedIds,
    canonicalPending: enabled && ids.length > 0 && !!query.data && !query.isError && ids.some(id => !canonicalMessages?.has(id)),
  }
}
