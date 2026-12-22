"use client"

import { useConversationPresentation } from "@/contexts/view-activity"
import { useCallback, useEffect, useMemo, useState } from "react"
import { createStore, useAtom, useCreateAtom } from "@tanstack/react-store"
import { useInfiniteQuery, useIsMutating, useQueryClient, type InfiniteData, type Query, type QueryClient } from "@tanstack/react-query"
import { compareAsciiSqliteBinary, DEFAULT_MESSAGE_PAGE_SIZE, type CommunityThreadsRead } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { ConversationReadTimeoutError, conversationReadRetryPolicy, shouldRefetchCommunityQueryOnReconnect, withConversationReadDeadline } from "@/lib/community/navigation/conversation-read"
import { conversationListScopeKey } from "@/lib/community/navigation/conversation-qualification"
import { assessConversationScope } from "@/lib/community/navigation/conversation-entry"
import { communityKeys } from "@/lib/query-keys"
import { isAbortError } from "@/lib/errors"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useCanonicalIdentitiesByUserId, useCanonicalMessagesById, useChildChannelsByParentId } from "@/lib/community-db/projections"
import { assertCommunityLiveSnapshotTokenCurrent, captureCommunityLiveSnapshotToken, publishCommunityForumFeed } from "@/lib/community-db/sync"
import { forumTagFromUrl, readForumTagSelection, validateForumTagSelection, writeForumTagSelection } from "@/lib/community/channels/forum-tag-selection"
import { messageProfileIds, type ForumThread, type Msg } from "@/lib/community/models/message"
import type { ChannelRow } from "@/lib/community-db/schema"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { useForumTags } from "./use-channel-panels"
import { useCommunityOnlineAccount } from "./community-origin"
import { useStoredForumTag } from "./use-stored-forum-tag"
import { createSharedConversationResource, useConversationResource } from "./use-conversation-entry"
import { forumFeedMatchesTags, forumFeedWindow, normalizeThreadResources, projectForumThread, reconcileForumFeedFirstPage, type ForumFeedPage } from "@/lib/community/channels/forum-feed-window"
import { mergeOptimisticForumTags, useOptimisticForumAddedTags } from "./forum-optimistic-state"
import type { CommunityRuntime } from "@/stores/community/runtime-owner"

export const WARM_FORUM_FEED_REFRESH_DEBOUNCE_MS = 250

type WarmForumRefreshState = {
  timers: Map<string, ReturnType<typeof setTimeout>>
  inflight: Map<string, AbortController>
}

const warmForumRefreshStates = new WeakMap<CommunityRuntime, WarmForumRefreshState>()

function getWarmForumRefreshState(runtime: CommunityRuntime): WarmForumRefreshState {
  let state = warmForumRefreshStates.get(runtime)
  if (!state) {
    state = { timers: new Map(), inflight: new Map() }
    warmForumRefreshStates.set(runtime, state)
    runtime.lifecycle.subscribe((lifecycle) => {
      if (lifecycle.active) return
      for (const timer of state!.timers.values()) clearTimeout(timer)
      state!.timers.clear()
      for (const controller of state!.inflight.values()) controller.abort()
      state!.inflight.clear()
    })
  }
  return state
}

function warmFeedInflightKey(channelId: string, tag: string | null): string {
  return `${channelId}\0${tag ?? ""}`
}

function refreshWarmForumFeedTag(
  queryClient: QueryClient,
  serverId: string,
  channelId: string,
  tag: string | null,
): void {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry || !registry.runtime.lifecycle.get().active) return
  const assessed = assessConversationScope(queryClient, { channelId, serverId })
  if (assessed.reason !== "qualified") return
  const queryKey = communityKeys.forumFeed(channelId, tag)
  const existing = queryClient.getQueryCache().find({ queryKey, exact: true })
  if (!existing || existing.state.data === undefined || existing.state.fetchStatus === "fetching") return

  const state = getWarmForumRefreshState(registry.runtime)
  const key = warmFeedInflightKey(channelId, tag)
  if (state.inflight.has(key)) return

  const controller = new AbortController()
  state.inflight.set(key, controller)
  const { token } = { token: assessed.scope.proof }
  void forumFeedPageQueryFn(channelId, tag, queryClient)({ pageParam: null, signal: controller.signal })
    .then((freshPage) => {
      if (controller.signal.aborted) return
      assertCommunityLiveSnapshotTokenCurrent(queryClient, token, controller.signal)
      const current = queryClient.getQueryCache().find({ queryKey, exact: true })
      if (!current || current.state.data === undefined) return
      queryClient.setQueryData<InfiniteData<ForumFeedPage, string | null>>(
        queryKey,
        (previous) => (previous ? reconcileForumFeedFirstPage(previous, freshPage) : previous),
      )
    })
    .catch(() => undefined)
    .finally(() => {
      if (state.inflight.get(key) === controller) state.inflight.delete(key)
    })
}

export function scheduleWarmForumFeedRefresh(
  queryClient: QueryClient,
  serverId: string,
  channelId: string,
): void {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry || !registry.runtime.lifecycle.get().active) return
  if (registry.runtime.ui.get().currentServerId !== serverId) return

  const inactiveWarm = () => queryClient
    .getQueryCache()
    .findAll({ queryKey: communityKeys.forumFeeds(channelId) })
    .filter((query) => query.state.data !== undefined && query.getObserversCount() === 0)

  if (inactiveWarm().length === 0) return
  if (assessConversationScope(queryClient, { channelId, serverId }).reason !== "qualified") return

  const state = getWarmForumRefreshState(registry.runtime)
  const existingTimer = state.timers.get(channelId)
  if (existingTimer) clearTimeout(existingTimer)
  const timer = setTimeout(() => {
    if (state.timers.get(channelId) === timer) state.timers.delete(channelId)
    if (!registry.runtime.lifecycle.get().active) return
    if (registry.runtime.ui.get().currentServerId !== serverId) return
    if (assessConversationScope(queryClient, { channelId, serverId }).reason !== "qualified") return
    for (const query of inactiveWarm()) {
      const tag = (query.queryKey[5] as string | null | undefined) ?? null
      refreshWarmForumFeedTag(queryClient, serverId, channelId, tag)
    }
  }, WARM_FORUM_FEED_REFRESH_DEBOUNCE_MS)
  state.timers.set(channelId, timer)
}

export function prefetchStaleForumFeed(
  queryClient: QueryClient,
  channelId: string,
): void {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry || !registry.runtime.lifecycle.get().active) return
  const channel = registry.collections.channels.get(channelId)
  if (!channel || channel.type !== "forum" || !channel.serverId || channel.pending || channel.archived) return

  let stored = "All"
  try {
    if (typeof window !== "undefined") stored = readForumTagSelection(window.localStorage, channelId)
  } catch {}
  const tag = stored === "All" ? null : stored
  const queryKey = communityKeys.forumFeed(channelId, tag)
  const cached = queryClient.getQueryCache().find({ queryKey, exact: true })
  if (!cached || cached.state.data === undefined || cached.state.fetchStatus === "fetching") return

  if (!cached.state.isInvalidated) return

  refreshWarmForumFeedTag(queryClient, channel.serverId, channelId, tag)
}

export { removeForumPostFromFeed } from "@/lib/community/channels/forum-feed-window"
export type { ForumFeedPage } from "@/lib/community/channels/forum-feed-window"

type ForumReadProtocol = {
  operation: Promise<unknown> | undefined
  token: ReturnType<typeof captureCommunityLiveSnapshotToken>
  publishedIds: ReadonlySet<string>
}
const forumReads = new WeakMap<Query, ReturnType<typeof createStore<ForumReadProtocol>>>()

function beginForumRead(queryClient: ReturnType<typeof useQueryClient>, channelId: string, tag: string | null) {
  const resource = queryClient.getQueryCache().find({ queryKey: communityKeys.forumFeed(channelId, tag), exact: true })
  const existing = resource ? forumReads.get(resource) : undefined
  if (existing && resource?.promise !== undefined && existing.get().operation === resource.promise) return existing
  const cached = resource?.state.data as { pages: ForumFeedPage[] } | undefined
  const protocol = createStore<ForumReadProtocol>({ operation: resource?.promise, token: captureCommunityLiveSnapshotToken(queryClient, channelId), publishedIds: new Set(resource?.state.fetchMeta?.fetchMore ? cached?.pages.flatMap((page) => page.threads.map((thread) => thread.id)) : []) })
  if (resource) forumReads.set(resource, protocol)
  return protocol
}

export function forumFeedPageQueryFn(channelId: string, tag: string | null, queryClient: ReturnType<typeof useQueryClient>) {
  return ({ pageParam, signal }: { pageParam: string | null; signal?: AbortSignal }) => withConversationReadDeadline(signal, async (readSignal) => {
    const protocol = beginForumRead(queryClient, channelId, tag)
    const token = protocol.get().token, registry = getCommunityDbRegistry(queryClient)
    await registry?.ready
    const resource = queryClient.getQueryCache().find({ queryKey: communityKeys.forumFeed(channelId, tag), exact: true })
    if (resource && forumReads.get(resource) === protocol && protocol.get().operation === undefined) protocol.setState((state) => ({ ...state, operation: resource.promise }))
    assertCommunityLiveSnapshotTokenCurrent(queryClient, token, readSignal)
    await Promise.all([registry!.collections.channels.preload(), registry!.collections.messages.preload(), registry!.collections.channelMemberships.preload(), registry!.collections.profiles.preload()])
    assertCommunityLiveSnapshotTokenCurrent(queryClient, token, readSignal)
    const params = new URLSearchParams({ order: "createdAt", limit: String(DEFAULT_MESSAGE_PAGE_SIZE), include: "parentMessage,firstMessage,tags,participants" })
    if (tag) params.set("tag", tag)
    if (pageParam) params.set("cursor", pageParam)
    const request = communityRequestOptions(queryClient, token, readSignal)
    const transport = await apiFetch<CommunityThreadsRead>(`/api/community/channels/${channelId}/threads?${params}`, request)
    assertCommunityLiveSnapshotTokenCurrent(queryClient, token, readSignal)
    const page = normalizeThreadResources(channelId, transport)
    const freshThreads = page.threads.filter((thread) => !protocol.get().publishedIds.has(thread.id))
    const ids = new Set(freshThreads.map((thread) => thread.id)), openerIds = new Set(freshThreads.map((thread) => thread.parentMessageId))
    const rootSet = new Set<typeof page.included.messages[number]>()
    const replyChannelsById = new Map<string, Set<string>>()
    for (const message of page.included.messages) {
      if (openerIds.has(message.id) || ids.has(message.channelId)) {
        rootSet.add(message)
        if (message.replyToId) {
          let channels = replyChannelsById.get(message.replyToId)
          if (!channels) { channels = new Set(); replyChannelsById.set(message.replyToId, channels) }
          channels.add(message.channelId)
        }
      }
    }
    const messages = page.included.messages.filter((message) => rootSet.has(message) || replyChannelsById.get(message.id)?.has(message.channelId) === true)
    const users = new Set([...page.included.members.filter((member) => ids.has(member.channelId)).map((member) => member.userId), ...messages.flatMap(messageProfileIds)])
    await publishCommunityForumFeed(queryClient, channelId, { ...page, threads: freshThreads, included: {
      messages,
      previews: page.included.previews.filter((message) => ids.has(message.channelId)),
      tags: page.included.tags.filter((row) => openerIds.has(row.messageId)),
      members: page.included.members.filter((row) => ids.has(row.channelId)),
      profiles: page.included.profiles.filter((profile) => users.has(profile.id)),
      participantCounts: page.included.participantCounts.filter((row) => ids.has(row.channelId)),
    } }, { token, signal: readSignal })
    protocol.setState((state) => ({ ...state, publishedIds: new Set([...state.publishedIds, ...ids]) }))
    return forumFeedWindow(page)
  })
}

export function mapForumFeedPages(pages: ForumFeedPage[], messages: ReadonlyMap<string, Msg>, channels: ReadonlyMap<string, ChannelRow>, profiles: ReturnType<typeof useCanonicalIdentitiesByUserId>, filter: string | null = null): ForumThread[] {
  const byId = new Map<string, ForumThread>()
  for (const page of pages) for (const window of page.threads) {
    if (byId.has(window.id)) continue
    const thread = channels.get(window.id), opener = window.openerMessageId ? messages.get(window.openerMessageId) : undefined
    if (!thread || !opener || thread.parentMessageId !== opener.id || !forumFeedMatchesTags(filter, thread.tags, thread.archived)) continue
    const first = thread.firstMessageId ? messages.get(thread.firstMessageId) : undefined
    const participants = window.participantIds.map((id) => {
      const profile = readCommunityProfile(profiles.get(id), id)
      return { id, name: profile.name, avatar: profile.avatar, avatarVersion: profile.avatarVersion }
    })
    byId.set(thread.id, projectForumThread(thread, opener, first, participants))
  }
  return [...byId.values()].sort((a, b) => {
    const leftPinned = a.pinnedAt ?? null
    const rightPinned = b.pinnedAt ?? null
    if (leftPinned !== null && rightPinned !== null) {
      return compareAsciiSqliteBinary(rightPinned, leftPinned) || compareAsciiSqliteBinary(b.id, a.id)
    }
    if (leftPinned !== null) return -1
    if (rightPinned !== null) return 1
    return compareAsciiSqliteBinary(channels.get(b.id)?.createdAt ?? "", channels.get(a.id)?.createdAt ?? "") || compareAsciiSqliteBinary(b.id, a.id)
  })
}

export function useForumFeed(serverId: string, channelId: string, options?: { routeTag?: string | null; onSelectTag?: (tag: string) => void }) {
  const presented = useConversationPresentation()
  const onlineAccount = useCommunityOnlineAccount()
  const queryClient = useQueryClient()
  const persistedTag = useStoredForumTag(channelId)
  const routeTag = forumTagFromUrl(options?.routeTag)
  const [fallbackSelection, setFallbackSelection] = useAtom(useCreateAtom<{ channelId: string | null; tag: string }>({ channelId: null, tag: "All" }))
  const resolvedTag = routeTag ?? (fallbackSelection.channelId === channelId ? fallbackSelection.tag : persistedTag)
  const selectionReady = resolvedTag !== null
  const tag = resolvedTag ?? "All"
  const onSelectTag = options?.onSelectTag
  const selectTag = useCallback((next: string) => {
    try {
      writeForumTagSelection(window.localStorage, channelId, next)
      setFallbackSelection({ channelId: null, tag: "All" })
    } catch { setFallbackSelection({ channelId, tag: next }) }
    onSelectTag?.(next)
  }, [channelId, onSelectTag, setFallbackSelection])
  const tagsQuery = useForumTags(channelId, presented)
  const optimisticAddedTags = useOptimisticForumAddedTags(serverId, channelId)
  const availableTags = useMemo(
    () => mergeOptimisticForumTags(tagsQuery.data?.tags ?? [], optimisticAddedTags),
    [tagsQuery.data?.tags, optimisticAddedTags],
  )
  const tagsError = tagsQuery.isEnabled && tagsQuery.isLoadingError && tagsQuery.fetchStatus === "idle" && !isAbortError(tagsQuery.error)
  const pendingTagCommands = useIsMutating({ mutationKey: ["community", "forum-tag-command"], exact: true, predicate: (mutation) => {
    const args = mutation.state.variables as { serverId?: string; forumChannelId?: string } | undefined
    return args?.serverId === serverId && args.forumChannelId === channelId
  } })
  useEffect(() => { if (selectionReady && !pendingTagCommands && tagsQuery.isSuccess && !tagsQuery.isFetching && tagsQuery.data.observed === true && tag !== "All" && validateForumTagSelection(tag, tagsQuery.data.tags) === "All") selectTag("All") }, [selectionReady, pendingTagCommands, tag, tagsQuery.isSuccess, tagsQuery.isFetching, tagsQuery.data, selectTag])
  const selectedTag = tag === "All" ? null : tag
  const entryTarget = useMemo(
    () => (selectionReady ? { channelId, serverId, tag: selectedTag } : null),
    [channelId, selectedTag, selectionReady, serverId],
  )
  const entry = useConversationResource(entryTarget, null, "forum")
  const sharedResource = useMemo(
    () => createSharedConversationResource(entryTarget, null, true, entry),
    [entry, entryTarget],
  )
  const canRead = entry.canRead
  const queryKey = communityKeys.forumFeed(canRead ? channelId : "__none__", selectedTag)
  const query = useInfiniteQuery({ queryKey, queryFn: forumFeedPageQueryFn(channelId, selectedTag, queryClient), initialPageParam: null as string | null, getNextPageParam: (lastPage) => lastPage.hasMore ? lastPage.nextCursor : undefined,
    enabled: presented && selectionReady && canRead && onlineAccount && !entry?.verificationFetching && (!entry?.verificationFailed || entry?.displayWindow !== undefined), subscribed: selectionReady && canRead, staleTime: Infinity, refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect,
    retry: conversationReadRetryPolicy(queryClient.defaultQueryOptions({ queryKey }).retry), networkMode: "always" })
  const displayCandidate = selectionReady && canRead && entry?.displayWindow !== undefined
  const channels = useChildChannelsByParentId(channelId, displayCandidate)
  const participantIds = useMemo(() => [...new Set(displayCandidate ? query.data?.pages.flatMap((page) => page.threads.flatMap((thread) => thread.participantIds)) ?? [] : [])], [displayCandidate, query.data?.pages])
  const profiles = useCanonicalIdentitiesByUserId(participantIds, displayCandidate && participantIds.length > 0)
  const messageIds = useMemo(() => [...new Set(displayCandidate ? query.data?.pages.flatMap((page) => page.threads.flatMap((thread) => [...(thread.openerMessageId ? [thread.openerMessageId] : []), ...(channels.get(thread.id)?.firstMessageId ? [channels.get(thread.id)!.firstMessageId!] : [])])) ?? [] : [])], [displayCandidate, query.data?.pages, channels])
  const messages = useCanonicalMessagesById(messageIds)
  const displayReady = displayCandidate && query.data !== undefined && messageIds.every(id => messages?.has(id))
    && query.data.pages.every(page => page.threads.every(thread => channels.has(thread.id) && thread.participantIds.every(id => profiles.has(id))))
  const posts = useMemo(() => displayReady ? mapForumFeedPages(query.data?.pages ?? [], messages ?? new Map(), channels, profiles, selectedTag) : [], [displayReady, query.data?.pages, messages, channels, profiles, selectedTag])
  const projectionScope = JSON.stringify([queryKey, entry?.scope ? conversationListScopeKey({ proof: entry.scope.proof, tag: selectedTag }) : null])
  const hasWindowData = query.data !== undefined
  const [retryAttempt, setRetryAttempt] = useState(0)
  const [projectionFailure, setProjectionFailure] = useState<{ scope: string; attempt: number; error: Error } | null>(null)
  useEffect(() => {
    if (!presented || !canRead || !hasWindowData || displayReady) return
    const controller = new AbortController()
    void withConversationReadDeadline(controller.signal, () => new Promise<never>(() => {})).catch(error => {
      if (!controller.signal.aborted && error instanceof ConversationReadTimeoutError) setProjectionFailure({ scope: projectionScope, attempt: retryAttempt, error })
    })
    return () => controller.abort()
  }, [presented, canRead, hasWindowData, projectionScope, retryAttempt, displayReady])
  const initialLoadError = !displayReady && projectionFailure?.scope === projectionScope && projectionFailure?.attempt === retryAttempt
    ? projectionFailure.error : null
  const pending = !displayReady && !initialLoadError && !query.isError && !entry?.verificationFailed && !entry?.denied
  const refetchQuery = query.refetch
  const refetch = useCallback((...args: Parameters<typeof refetchQuery>) => {
    setRetryAttempt(attempt => attempt + 1)
    return refetchQuery(...args)
  }, [refetchQuery])
  const fetchNextPage = query.fetchNextPage
  const entryWindowReady = entry?.windowReady ?? false
  const fetchOlder = useCallback(() => { if (presented && displayReady && entryWindowReady) void fetchNextPage({ cancelRefetch: false }) }, [fetchNextPage, presented, displayReady, entryWindowReady])
  return { ...query, refetch, isPending: pending, isLoading: pending, displayReady, initialLoadError,
    posts, tag, selectionReady, selectTag, tagsKnown: tagsQuery.data !== undefined, tagsError, retryTags: tagsQuery.refetch, availableTags, hasMoreOlder: displayReady && entryWindowReady && query.hasNextPage, isFetchingOlder: query.isFetchingNextPage, fetchOlder, sharedResource }
}
