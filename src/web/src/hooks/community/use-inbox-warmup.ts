"use client"

import { useCallback, useEffect, useLayoutEffect, useRef } from "react"
import type { QueryClient } from "@tanstack/react-query"
import type { CommunityChannelResource } from "@alook/shared"
import { isDataSaverEnabled, scheduleIdleTask } from "@/hooks/use-service-worker-entry-warm"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { messageWindowNewestSeq, messageWindowOptions, type MessageWindowData } from "@/lib/community/messages/message-window"
import { startConversationNavigationWarmup } from "@/lib/community/navigation/conversation-navigation-warmup"
import { prefetchStaleForumFeed } from "@/hooks/community/use-forum-feed"
import { pinsQueryOptions } from "@/hooks/community/use-channel-panels"
import { channelPermissionsQueryOptions } from "@/hooks/community/use-channel-posters"
import { serverProjectedQueryFn } from "@/hooks/community/use-servers"
import { communityKeys } from "@/lib/query-keys"
import { communityScopeAllowsAccess } from "@/stores/community/ws-store"

const INBOX_CHUNK_WARMUP_DELAY_MS = 1_000
const INBOX_MESSAGES_WARMUP_DELAY_MS = 4_000
const INBOX_IDLE_WARMUP_TIMEOUT_MS = 1_500
const INBOX_POST_SWITCH_IDLE_TIMEOUT_MS = 250

type InboxWarmupTarget = { channelId: string; throughSeq: number; serverId?: string }

function isChannelWindowSettled(queryClient: QueryClient, channelId: string): boolean {
  const cache = queryClient.getQueryCache()
  const queries = [
    ...cache.findAll({ queryKey: communityKeys.channelMessages(channelId) }),
    ...cache.findAll({ queryKey: communityKeys.conversationEntries(channelId) }),
  ]
  if (queries.length === 0) return false
  let hasData = false
  for (const query of queries) {
    if (query.state.fetchStatus === "fetching") return false
    if (query.state.data !== undefined) hasData = true
  }
  return hasData
}

function prefetchInboxUnreadTargets(queryClient: QueryClient, targets: readonly InboxWarmupTarget[]): void {
  if (isDataSaverEnabled()) return
  const registry = getCommunityDbRegistry(queryClient)
  if (!targets.length || !registry?.runtime.lifecycle.get().active || !registry.isOnlineAccount()) return
  if ((registry.collections.readStateClock.get("account")?.revision ?? -1) < 0) return
  const wsState = registry.runtime.ws.get()
  if (wsState.profileViewerId !== registry.accountId) return

  const currentChannelId = registry.runtime.ui.get().currentChannelId

  for (const target of targets) {
    if (currentChannelId === target.channelId) continue
    if (!communityScopeAllowsAccess(wsState, { channelId: target.channelId, serverId: target.serverId })) continue
    if ((registry.collections.readStates.get(target.channelId)?.lastReadSeq ?? 0) >= target.throughSeq) continue
    const entryKey = communityKeys.conversationEntries(target.channelId)
    if (
      queryClient
        .getQueryCache()
        .findAll({ queryKey: entryKey })
        .some((entry) => entry.isActive() || entry.state.fetchStatus === "fetching")
    ) {
      continue
    }
    const channelKey = communityKeys.channelMessages(target.channelId)
    if (queryClient.getQueryCache().findAll({ queryKey: channelKey }).some((entry) => entry.isActive())) {
      continue
    }
    const query = queryClient.getQueryCache().find<MessageWindowData>({
      queryKey: channelKey,
      exact: true,
    })
    const state = query?.state
    const first = state?.data?.pages[0]
    if (state?.fetchStatus === "fetching") continue
    if (first) {
      if (messageWindowNewestSeq(first, registry.collections.messages) >= target.throughSeq) continue
      const firstParam = state.data?.pageParams[0] as { mode?: string } | undefined
      const isInactiveSingleNewest = state.data?.pages.length === 1
        && firstParam?.mode === "newest"
        && !first.hasMoreNewer
      if (!isInactiveSingleNewest) continue
    }
    void queryClient.infiniteQuery({
      ...messageWindowOptions(queryClient, target.channelId, { mode: "newest" }, undefined, {
        analyticsSurface: "inbox_newest",
      }),
      staleTime: first ? 0 : Infinity,
    }).catch(() => undefined)
  }
}

export function useInboxWarmup(
  queryClient: QueryClient,
  targets: readonly InboxWarmupTarget[],
  preloadChunk: () => void,
): () => void {
  const targetsRef = useRef(targets)
  useLayoutEffect(() => { targetsRef.current = targets }, [targets])

  useEffect(() => {
    if (isDataSaverEnabled() || typeof window === "undefined") return
    let cancelChunkIdle: (() => void) | undefined
    let cancelMessagesIdle: (() => void) | undefined
    let chunkPreloaded = false
    let chunkScheduled = false
    let messagesPrefetched = false
    let messagesScheduled = false
    let switchedChannelSettled = false
    const registry = getCommunityDbRegistry(queryClient)
    let initialChannelId = registry?.runtime.ui.get().currentChannelId ?? null

    let unsubscribeUi: (() => void) | undefined
    let unsubscribeCache: (() => void) | undefined
    const cleanupPostSwitchWatchers = () => {
      unsubscribeUi?.()
      unsubscribeUi = undefined
      unsubscribeCache?.()
      unsubscribeCache = undefined
    }

    const runChunkWarmup = () => {
      if (chunkPreloaded || isDataSaverEnabled()) return
      chunkPreloaded = true
      chunkScheduled = true
      window.clearTimeout(chunkTimer)
      cancelChunkIdle?.()
      cancelChunkIdle = undefined
      preloadChunk()
    }

    const scheduleChunkWarmup = (timeoutMs: number) => {
      if (chunkPreloaded || chunkScheduled || isDataSaverEnabled()) return
      chunkScheduled = true
      window.clearTimeout(chunkTimer)
      cancelChunkIdle = scheduleIdleTask(() => {
        cancelChunkIdle = undefined
        runChunkWarmup()
      }, timeoutMs)
    }

    const scheduleMessagesWarmup = (timeoutMs: number, supersedePending = false) => {
      if (messagesPrefetched || isDataSaverEnabled()) return
      if (messagesScheduled && !supersedePending) return
      messagesScheduled = true
      cleanupPostSwitchWatchers()
      window.clearTimeout(messagesTimer)
      cancelMessagesIdle?.()
      cancelMessagesIdle = scheduleIdleTask(() => {
        cancelMessagesIdle = undefined
        if (messagesPrefetched || isDataSaverEnabled()) return
        messagesPrefetched = true
        const topTarget = targetsRef.current[0]
        if (topTarget) prefetchInboxUnreadTargets(queryClient, [topTarget])
      }, timeoutMs)
    }

    const chunkTimer = window.setTimeout(() => {
      scheduleChunkWarmup(INBOX_IDLE_WARMUP_TIMEOUT_MS)
    }, INBOX_CHUNK_WARMUP_DELAY_MS)
    const messagesTimer = window.setTimeout(() => {
      scheduleMessagesWarmup(INBOX_IDLE_WARMUP_TIMEOUT_MS)
    }, INBOX_MESSAGES_WARMUP_DELAY_MS)

    const maybeWarmAfterSwitch = () => {
      if (messagesPrefetched || isDataSaverEnabled() || !registry) return
      if (!switchedChannelSettled) {
        const currentChannelId = registry.runtime.ui.get().currentChannelId
        if (!currentChannelId) return
        if (initialChannelId === null) {
          initialChannelId = currentChannelId
          return
        }
        if (currentChannelId === initialChannelId) return
        if (!isChannelWindowSettled(queryClient, currentChannelId)) return
        switchedChannelSettled = true
      }
      runChunkWarmup()
      if (targetsRef.current[0]) {
        scheduleMessagesWarmup(INBOX_POST_SWITCH_IDLE_TIMEOUT_MS, true)
      }
    }

    if (registry) {
      const uiSubscription = registry.runtime.ui.subscribe(maybeWarmAfterSwitch)
      unsubscribeUi = () => uiSubscription.unsubscribe()
      unsubscribeCache = queryClient.getQueryCache().subscribe(maybeWarmAfterSwitch)
    }

    return () => {
      cleanupPostSwitchWatchers()
      window.clearTimeout(chunkTimer)
      window.clearTimeout(messagesTimer)
      cancelChunkIdle?.()
      cancelMessagesIdle?.()
    }
  }, [preloadChunk, queryClient])

  return useCallback(() => {
    preloadChunk()
    prefetchInboxUnreadTargets(queryClient, targetsRef.current)
  }, [preloadChunk, queryClient])
}

export function warmInboxJumpTarget(
  queryClient: QueryClient,
  target: {
    href: string
    channelId: string
    serverId?: string | null
    parentChannelId?: string | null
    channelType?: CommunityChannelResource["type"]
    anchorSeq?: number
  },
  preloadForumBundle?: () => void,
): void {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry?.accountId || !registry.runtime.lifecycle.get().active) return
  const channelRow = registry.collections.channels.get(target.channelId)
  const isForum = target.channelType === "forum" || channelRow?.type === "forum"
  const isThread = target.channelType === "thread" || channelRow?.type === "thread"
  const resolvedParentChannelId = target.parentChannelId ?? channelRow?.parentChannelId ?? undefined
  if (isForum) {
    preloadForumBundle?.()
    prefetchStaleForumFeed(queryClient, target.channelId)
  }
  if (target.serverId && queryClient.getQueryData(communityKeys.server(target.serverId)) === undefined) {
    void queryClient.query({
      queryKey: communityKeys.server(target.serverId),
      queryFn: serverProjectedQueryFn(queryClient, target.serverId),
      staleTime: 60_000,
    }).catch(() => undefined)
  }
  if (
    target.serverId
    && registry.isOnlineAccount()
    && communityScopeAllowsAccess(registry.runtime.ws.get(), {
      channelId: target.channelId,
      serverId: target.serverId,
      parentChannelId: resolvedParentChannelId,
    })
  ) {
    const permChannelId = isThread
      ? (resolvedParentChannelId ?? target.channelId)
      : target.channelId
    void queryClient.query(channelPermissionsQueryOptions(permChannelId)).catch(() => undefined)
    if (!isForum) {
      void queryClient.query(pinsQueryOptions(target.channelId, queryClient)).catch(() => undefined)
    }
  }
  void startConversationNavigationWarmup(queryClient, {
    href: target.href,
    viewerId: registry.accountId,
    channelId: target.channelId,
    ...(target.serverId ? { serverId: target.serverId } : {}),
    scopeKind: target.serverId ? "channel" : "dm",
    ...(target.channelType === "forum" ? { expectedSurfaceKind: "forum" as const }
      : target.channelType === "thread" ? { expectedSurfaceKind: "thread" as const } : {}),
    ...(target.anchorSeq != null ? { anchorSeq: target.anchorSeq } : {}),
  })
}
