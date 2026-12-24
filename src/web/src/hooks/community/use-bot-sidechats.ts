"use client"

import { useCallback, useContext, useMemo, useRef, useState } from "react"
import { QueryClientContext, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import type { BotCloneSummary } from "@alook/shared"
import { startAnalyticsTimer } from "@/lib/analytics-foundation"
import { toastApiError } from "@/lib/api/client"
import {
  useCanonicalChannelsById,
  useChildChannelsByParentId,
  useDmAttentionScopes,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { channelMembershipKey } from "@/lib/community-db/schema"
import { writeCommunityCollectionChanges } from "@/lib/community-db/write"
import {
  createBotSidechat,
  mergeBotSidechats,
  type BotSidechatCreateResponse,
  type BotSidechatItem,
} from "@/lib/community/bots/bot-sidechats"
import { shouldRefetchCommunityQueryOnReconnect } from "@/lib/community/navigation/conversation-read"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityOnlineAccount } from "./community-origin"
import { threadsQueryFn } from "./use-channel-panels"

const SIDECHAT_OFFLINE_TOAST = "Sidechat created — your bot will reply once it comes online."

const EMPTY_PARENT_IDS: ReadonlySet<string> = new Set()

export function useDmChildThreadParentIds(enabled = true): ReadonlySet<string> {
  const channels = useCanonicalChannelsById()
  return useMemo(() => {
    if (!enabled || channels.size === 0) return EMPTY_PARENT_IDS
    const parents = new Set<string>()
    for (const row of channels.values()) {
      if (row.serverId === null && row.type === "thread" && !row.archived && row.parentChannelId) {
        parents.add(row.parentChannelId)
      }
    }
    return parents.size > 0 ? parents : EMPTY_PARENT_IDS
  }, [channels, enabled])
}

export function useBotSidechatsThreadsQuery(dmChannelId: string | null, enabled: boolean) {
  const queryClient = useQueryClient()
  const online = useCommunityOnlineAccount()
  const active = Boolean(dmChannelId) && enabled
  return useQuery({
    queryKey: active ? communityKeys.threads(dmChannelId!) : communityKeys.threads("__none__"),
    queryFn: active
      ? threadsQueryFn(dmChannelId!, queryClient)
      : (() => Promise.reject(new Error("disabled"))),
    enabled: active && online,
    subscribed: active,
    refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect,
  })
}

export function useBotSidechats({
  dmChannelId,
  liveTasks,
  enabled,
}: {
  dmChannelId: string | null
  liveTasks: readonly BotCloneSummary[]
  enabled: boolean
}): {
  sidechats: BotSidechatItem[]
} {
  const childChannels = useChildChannelsByParentId(dmChannelId, enabled)
  const dmAttention = useDmAttentionScopes(enabled)

  const unreadChannelIds = useMemo(() => {
    if (!enabled || !dmChannelId || dmAttention.length === 0) return undefined
    const unread = new Set<string>()
    for (const scope of dmAttention) {
      if (scope.parentChannelId !== dmChannelId) continue
      if (scope.ordinaryUnread || Boolean(scope.passiveUnread) || scope.attentionCount > 0) {
        unread.add(scope.channelId)
      }
    }
    return unread.size > 0 ? unread : undefined
  }, [dmAttention, dmChannelId, enabled])

  const persistedThreads = useMemo(() => {
    if (!enabled || childChannels.size === 0) return []
    return [...childChannels.values()].filter((row) => row.type === "thread" && !row.archived)
  }, [childChannels, enabled])

  const sidechats = useMemo(
    () =>
      mergeBotSidechats({
        liveTasks,
        persistedThreads,
        unreadChannelIds,
      }),
    [liveTasks, persistedThreads, unreadChannelIds],
  )

  return { sidechats }
}

function seedCreatedSidechatInCommunityDb(
  registry: ReturnType<typeof useOptionalCommunityDbRegistry>,
  res: BotSidechatCreateResponse,
) {
  if (!registry?.collections) return
  const existing = registry.collections.channels.get(res.channelId)
  if (!existing) {
    const nowIso = new Date().toISOString()
    void writeCommunityCollectionChanges(registry, "channels", [{
      id: res.channelId,
      serverId: null,
      categoryId: null,
      name: res.name,
      type: "thread",
      topic: "",
      parentChannelId: res.parentChannelId,
      parentMessageId: res.parentMessageId,
      creatorId: registry.accountId ?? null,
      position: 0,
      archived: false,
      createdAt: nowIso,
      lastMessageAt: nowIso,
      messageCount: 0,
      muted: false,
      tags: [],
      pending: false,
    }])
  }
  if (registry.accountId) {
    const membershipId = channelMembershipKey(res.channelId, registry.accountId, "access")
    if (!registry.collections.channelMemberships.get(membershipId)) {
      void writeCommunityCollectionChanges(registry, "channelMemberships", [{
        id: membershipId,
        channelId: res.channelId,
        userId: registry.accountId,
        relation: "access",
        source: "explicit",
      }])
    }
  }
}

export function useOpenBotSidechat({
  onNavigate,
}: {
  onNavigate: (channelId: string) => void
}): {
  openSidechat: (botId: string, item: BotSidechatItem) => Promise<void>
  createNewSidechat: (botId: string, title?: string) => Promise<void>
  pendingItemKey: string | null
  creatingNew: boolean
} {
  const queryClient = useContext(QueryClientContext)
  const registry = useOptionalCommunityDbRegistry()
  const [pendingItemKey, setPendingItemKey] = useState<string | null>(null)
  const [creatingNew, setCreatingNew] = useState(false)
  const inFlightKeysRef = useRef(new Set<string>())
  const creatingRef = useRef(false)

  const navigateToChannel = useCallback((channelId: string) => {
    startAnalyticsTimer("nav", "thread.open", { surface: "open", preserve: "create", matchId: channelId })
    onNavigate(channelId)
  }, [onNavigate])

  const finalizeCreated = useCallback((res: BotSidechatCreateResponse) => {
    seedCreatedSidechatInCommunityDb(registry, res)
    if (queryClient) {
      void queryClient.invalidateQueries({
        queryKey: communityKeys.threads(res.parentChannelId),
        exact: true,
      })
    }
    if (!res.machineOnline) {
      toast(SIDECHAT_OFFLINE_TOAST)
    }
    navigateToChannel(res.channelId)
  }, [navigateToChannel, queryClient, registry])

  const openSidechat = useCallback(async (botId: string, item: BotSidechatItem) => {
    if (item.channelId) {
      navigateToChannel(item.channelId)
      return
    }
    if (inFlightKeysRef.current.has(item.key)) return
    inFlightKeysRef.current.add(item.key)
    setPendingItemKey(item.key)
    try {
      const res = await createBotSidechat(botId, {
        ...(item.cloneId ? { cloneId: item.cloneId } : {}),
        ...(item.title ? { title: item.title } : {}),
      })
      finalizeCreated(res)
    } catch (error) {
      toastApiError(error, "Failed to open sidechat")
    } finally {
      inFlightKeysRef.current.delete(item.key)
      setPendingItemKey((current) => (current === item.key ? null : current))
    }
  }, [finalizeCreated, navigateToChannel])

  const createNewSidechat = useCallback(async (botId: string, title?: string) => {
    if (creatingRef.current) return
    creatingRef.current = true
    setCreatingNew(true)
    try {
      const res = await createBotSidechat(botId, title ? { title } : {})
      finalizeCreated(res)
    } catch (error) {
      toastApiError(error, "Failed to create sidechat")
    } finally {
      creatingRef.current = false
      setCreatingNew(false)
    }
  }, [finalizeCreated])

  return {
    openSidechat,
    createNewSidechat,
    pendingItemKey,
    creatingNew,
  }
}
