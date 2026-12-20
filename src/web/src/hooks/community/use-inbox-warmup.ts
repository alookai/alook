"use client"

import { useCallback, useEffect, useLayoutEffect, useRef } from "react"
import type { QueryClient } from "@tanstack/react-query"
import { isDataSaverEnabled, scheduleIdleTask } from "@/hooks/use-service-worker-entry-warm"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { messageWindowNewestSeq, messageWindowOptions, type MessageWindowData } from "@/lib/community/messages/message-window"
import { communityKeys } from "@/lib/query-keys"
import { communityScopeAllowsAccess } from "@/stores/community/ws-store"

const INBOX_IDLE_WARMUP_TIMEOUT_MS = 1_500

type InboxWarmupTarget = { channelId: string; throughSeq: number; serverId?: string }

function prefetchInboxUnreadTargets(queryClient: QueryClient, targets: readonly InboxWarmupTarget[]): void {
  if (isDataSaverEnabled()) return
  const registry = getCommunityDbRegistry(queryClient)
  if (!targets.length || !registry?.runtime.lifecycle.get().active || !registry.isOnlineAccount()) return
  if ((registry.collections.readStateClock.get("account")?.revision ?? -1) < 0) return
  const wsState = registry.runtime.ws.get()
  if (wsState.profileViewerId !== registry.accountId) return

  for (const target of targets) {
    if (!communityScopeAllowsAccess(wsState, { channelId: target.channelId, serverId: target.serverId })) continue
    if ((registry.collections.readStates.get(target.channelId)?.lastReadSeq ?? 0) >= target.throughSeq) continue
    const query = queryClient.getQueryCache().find<MessageWindowData>({
      queryKey: communityKeys.channelMessages(target.channelId),
      exact: true,
    })
    const state = query?.state
    const first = state?.data?.pages[0]
    if (state?.fetchStatus === "fetching") continue
    if (first) {
      if (messageWindowNewestSeq(first, registry.collections.messages) >= target.throughSeq) continue
      const firstParam = state.data?.pageParams[0] as { mode?: string } | undefined
      const isInactiveSingleNewest = !query?.isActive()
        && state.data?.pages.length === 1
        && firstParam?.mode === "newest"
        && !first.hasMoreNewer
      if (!isInactiveSingleNewest) continue
    }
    void queryClient.infiniteQuery({
      ...messageWindowOptions(queryClient, target.channelId, { mode: "newest" }),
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

  useEffect(() => (isDataSaverEnabled() ? undefined : scheduleIdleTask(preloadChunk, INBOX_IDLE_WARMUP_TIMEOUT_MS)), [preloadChunk])

  return useCallback(() => {
    preloadChunk()
    prefetchInboxUnreadTargets(queryClient, targetsRef.current)
  }, [preloadChunk, queryClient])
}
