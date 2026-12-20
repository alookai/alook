"use client"

import { useCallback, useEffect, useLayoutEffect, useRef } from "react"
import type { QueryClient } from "@tanstack/react-query"
import { isDataSaverEnabled, scheduleIdleTask } from "@/hooks/use-service-worker-entry-warm"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { messageWindowNewestSeq, messageWindowOptions, type MessageWindowData } from "@/lib/community/messages/message-window"
import { communityKeys } from "@/lib/query-keys"
import { communityScopeAllowsAccess } from "@/stores/community/ws-store"
import { useCommunityWsStore } from "@/stores/community/ws"
import { useCommunityOnlineAccount } from "./use-online-account"

const INBOX_IDLE_WARMUP_TIMEOUT_MS = 1_500

type InboxWarmupTarget = { channelId: string; throughSeq: number; serverId?: string }

function prefetchInboxUnreadTargets(queryClient: QueryClient, targets: readonly InboxWarmupTarget[]): void {
  const registry = getCommunityDbRegistry(queryClient)
  if (!targets.length || !registry?.runtime.lifecycle.get().active || !registry.isOnlineAccount()) return
  if ((registry.collections.readStateClock.get("account")?.revision ?? -1) < 0) return
  const wsState = registry.runtime.ws.get()
  if (wsState.profileViewerId !== registry.accountId) return

  for (const target of targets) {
    if (!communityScopeAllowsAccess(wsState, { channelId: target.channelId, serverId: target.serverId })) continue
    if ((registry.collections.readStates.get(target.channelId)?.lastReadSeq ?? 0) >= target.throughSeq) continue
    const state = queryClient.getQueryState<MessageWindowData>(communityKeys.channelMessages(target.channelId))
    const first = state?.data?.pages[0]
    if (state?.fetchStatus === "fetching" || (first && messageWindowNewestSeq(first, registry.collections.messages) >= target.throughSeq)) continue
    void queryClient.infiniteQuery({
      ...messageWindowOptions(queryClient, target.channelId, { mode: "newest" }),
      staleTime: first ? 0 : Infinity,
    }).catch(() => undefined)
  }
}

export function useInboxWarmup(
  queryClient: QueryClient,
  open: boolean,
  targets: readonly InboxWarmupTarget[],
  preloadChunk: () => void,
): () => void {
  const onlineAccount = useCommunityOnlineAccount(getCommunityDbRegistry(queryClient))
  const wsConnected = useCommunityWsStore((state) => state.accessConnected)
  const targetsRef = useRef(targets)
  useLayoutEffect(() => { targetsRef.current = targets }, [targets])
  const signature = targets.map((t) => `${t.channelId}:${t.throughSeq}`).join(",")

  useEffect(() => (isDataSaverEnabled() ? undefined : scheduleIdleTask(preloadChunk, INBOX_IDLE_WARMUP_TIMEOUT_MS)), [preloadChunk])
  useEffect(() => {
    if (!onlineAccount || !wsConnected || open || !signature || isDataSaverEnabled()) return
    return scheduleIdleTask(() => prefetchInboxUnreadTargets(queryClient, targetsRef.current), INBOX_IDLE_WARMUP_TIMEOUT_MS)
  }, [onlineAccount, open, queryClient, signature, wsConnected])

  return useCallback(() => {
    preloadChunk()
    prefetchInboxUnreadTargets(queryClient, targetsRef.current)
  }, [preloadChunk, queryClient])
}
