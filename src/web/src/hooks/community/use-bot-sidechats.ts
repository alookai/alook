"use client"

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { QueryClientContext, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import type { BotCloneSummaryWithSidechat } from "@alook/shared"
import { startAnalyticsTimer } from "@/lib/analytics-foundation"
import { toastApiError } from "@/lib/api/client"
import {
  useChildChannelsByParentId,
  useDmAttentionScopes,
  useDmChildThreadRows,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { channelMembershipKey } from "@/lib/community-db/schema"
import {
  assertCommunityLiveSnapshotTokenCurrent,
  captureCommunityLiveSnapshotToken,
} from "@/lib/community-db/sync"
import { writeCommunityCollectionChanges } from "@/lib/community-db/write"
import {
  createBotSidechat,
  mergeBotSidechats,
  type BotSidechatCreateResponse,
  type BotSidechatItem,
} from "@/lib/community/bots/bot-sidechats"
import { shouldRefetchCommunityQueryOnReconnect } from "@/lib/community/navigation/conversation-read"
import { isAbortError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityOnlineAccount } from "./community-origin"
import { threadsQueryFn } from "./use-channel-panels"

const SIDECHAT_OFFLINE_TOAST = "Sidechat created — your bot will reply once it comes online."

const EMPTY_PARENT_IDS: ReadonlySet<string> = new Set()
const EMPTY_PENDING_KEYS: ReadonlySet<string> = new Set()

export function useDmChildThreadParentIds(enabled = true): ReadonlySet<string> {
  const rows = useDmChildThreadRows(enabled)
  return useMemo(() => {
    if (!enabled || rows.length === 0) return EMPTY_PARENT_IDS
    const parents = new Set<string>()
    for (const row of rows) {
      if (!row.archived && row.parentChannelId) {
        parents.add(row.parentChannelId)
      }
    }
    return parents.size > 0 ? parents : EMPTY_PARENT_IDS
  }, [rows, enabled])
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
  liveTasks: readonly BotCloneSummaryWithSidechat[]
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
  activeRouteKey,
}: {
  onNavigate: (channelId: string) => void
  activeRouteKey?: string | null
}): {
  openSidechat: (botId: string, item: BotSidechatItem) => Promise<void>
  createNewSidechat: (botId: string, title?: string) => Promise<void>
  pendingItemKeys: ReadonlySet<string>
  creatingNew: boolean
} {
  const queryClient = useContext(QueryClientContext)
  const registry = useOptionalCommunityDbRegistry()
  const [pendingItemKeys, setPendingItemKeys] = useState<ReadonlySet<string>>(EMPTY_PENDING_KEYS)
  const [creatingNew, setCreatingNew] = useState(false)
  const inFlightKeysRef = useRef(new Set<string>())
  const creatingRef = useRef(false)
  const mountedRef = useRef(true)
  const generationRef = useRef(0)
  const controllersRef = useRef(new Set<AbortController>())
  const prevRouteKeyRef = useRef(activeRouteKey)

  const abortAllInFlight = useCallback(() => {
    generationRef.current += 1
    for (const controller of controllersRef.current) {
      controller.abort()
    }
    controllersRef.current.clear()
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortAllInFlight()
    }
  }, [abortAllInFlight])

  useEffect(() => {
    if (prevRouteKeyRef.current !== activeRouteKey) {
      prevRouteKeyRef.current = activeRouteKey
      abortAllInFlight()
    }
  }, [abortAllInFlight, activeRouteKey])

  const isSnapshotStillCurrent = useCallback((
    gen: number,
    signal: AbortSignal,
    token: ReturnType<typeof captureCommunityLiveSnapshotToken> | null,
  ): boolean => {
    if (!mountedRef.current || signal.aborted || generationRef.current !== gen) return false
    if (queryClient && token) {
      try {
        assertCommunityLiveSnapshotTokenCurrent(queryClient, token, signal)
      } catch {
        return false
      }
    }
    return true
  }, [queryClient])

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

  const captureSnapshotToken = useCallback(() => {
    if (!queryClient || !registry?.accountId) return null
    try {
      return captureCommunityLiveSnapshotToken(queryClient)
    } catch {
      return null
    }
  }, [queryClient, registry])

  const openSidechat = useCallback(async (botId: string, item: BotSidechatItem) => {
    if (item.channelId) {
      navigateToChannel(item.channelId)
      return
    }
    if (inFlightKeysRef.current.has(item.key)) return
    inFlightKeysRef.current.add(item.key)
    setPendingItemKeys(new Set(inFlightKeysRef.current))
    const controller = new AbortController()
    controllersRef.current.add(controller)
    const gen = generationRef.current
    const token = captureSnapshotToken()
    try {
      const res = await createBotSidechat(
        botId,
        {
          ...(item.cloneId ? { cloneId: item.cloneId } : {}),
          ...(item.title ? { title: item.title } : {}),
        },
        { signal: controller.signal },
      )
      if (!isSnapshotStillCurrent(gen, controller.signal, token)) return
      finalizeCreated(res)
    } catch (error) {
      if (isAbortError(error) || !isSnapshotStillCurrent(gen, controller.signal, token)) return
      toastApiError(error, "Failed to open sidechat")
    } finally {
      controllersRef.current.delete(controller)
      inFlightKeysRef.current.delete(item.key)
      if (mountedRef.current) {
        setPendingItemKeys(inFlightKeysRef.current.size > 0 ? new Set(inFlightKeysRef.current) : EMPTY_PENDING_KEYS)
      }
    }
  }, [captureSnapshotToken, finalizeCreated, isSnapshotStillCurrent, navigateToChannel])

  const createNewSidechat = useCallback(async (botId: string, title?: string) => {
    if (creatingRef.current) return
    creatingRef.current = true
    setCreatingNew(true)
    const controller = new AbortController()
    controllersRef.current.add(controller)
    const gen = generationRef.current
    const token = captureSnapshotToken()
    try {
      const res = await createBotSidechat(
        botId,
        title ? { title } : {},
        { signal: controller.signal },
      )
      if (!isSnapshotStillCurrent(gen, controller.signal, token)) return
      finalizeCreated(res)
    } catch (error) {
      if (isAbortError(error) || !isSnapshotStillCurrent(gen, controller.signal, token)) return
      toastApiError(error, "Failed to create sidechat")
    } finally {
      controllersRef.current.delete(controller)
      creatingRef.current = false
      if (mountedRef.current) {
        setCreatingNew(false)
      }
    }
  }, [captureSnapshotToken, finalizeCreated, isSnapshotStillCurrent])

  return {
    openSidechat,
    createNewSidechat,
    pendingItemKeys,
    creatingNew,
  }
}
