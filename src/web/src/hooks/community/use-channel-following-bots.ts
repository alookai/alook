"use client"

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useQuery, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query"
import type { CommunityBotFollowUpdate } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useCanonicalProfilesByUserId, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"
import type { ChannelFollowingBot } from "@/lib/community/bots/bots"
import type { CommunityProfile } from "@/lib/community/models/people"
import { useConversationPresentation } from "@/contexts/view-activity"
import { useCommunityOnlineAccount } from "./community-origin"

export type { ChannelFollowingBot } from "@/lib/community/bots/bots"

/**
 * Pure following relation stored in TanStack Query caches (channel, server
 * sidebar, DM sidebar). Runtime working/running state is NEVER stored here —
 * it is always derived from canonical `profiles` + `runtime.ws.presenceByUserId`
 * via `deriveBotRuntimeState`.
 */
export type ChannelFollowingBotRelation = {
  id: string
  name: string
  discriminator: string
  avatar: string | null
  lastActivityAt: string
}

export type ChannelFollowingBotsResponse = {
  bots: ChannelFollowingBotRelation[]
}

type SidebarFollowingBotsResponse = {
  channels: Record<string, ChannelFollowingBotRelation[]>
}

export type FollowingBotsFilter = "running" | "idle"

const EMPTY_BOTS: ChannelFollowingBot[] = []
const EMPTY_RELATIONS: ChannelFollowingBotRelation[] = []
const EMPTY_IDS: string[] = []
const EMPTY_SIDEBAR_MAP: Record<string, ChannelFollowingBot[]> = {}
const EMPTY_WORKING_BOTS: ReadonlyArray<{ id: string; name: string }> = []
const FOLLOWING_BOTS_STALE_MS = 30_000
const RELATIVE_TIME_TICK_MS = 30_000

function parseIsoMs(iso: string): number {
  const parsed = Date.parse(iso)
  return Number.isNaN(parsed) ? 0 : parsed
}

function newerIso(a: string | null | undefined, b: string): string {
  if (!a) return b
  return parseIsoMs(a) >= parseIsoMs(b) ? a : b
}

function toFollowingBotRelation(
  bot: Pick<ChannelFollowingBotRelation, "id" | "name" | "discriminator" | "avatar" | "lastActivityAt">,
): ChannelFollowingBotRelation {
  return {
    id: bot.id,
    name: bot.name,
    discriminator: bot.discriminator,
    avatar: bot.avatar,
    lastActivityAt: bot.lastActivityAt,
  }
}

export function isSidebarFollowingBotsKey(queryKey: readonly unknown[]): boolean {
  if (queryKey[0] !== "community") return false
  if (queryKey[1] === "server" && queryKey[3] === "following-bots") return true
  if (queryKey[1] === "dms" && queryKey[2] === "following-bots") return true
  return false
}

function isChannelFollowingBotsKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === "community" && queryKey[1] === "channel" && queryKey[3] === "following-bots"
}

function relationListsEqual(
  a: readonly ChannelFollowingBotRelation[],
  b: readonly ChannelFollowingBotRelation[],
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.id !== right.id
      || left.name !== right.name
      || left.discriminator !== right.discriminator
      || left.avatar !== right.avatar
      || left.lastActivityAt !== right.lastActivityAt
    ) {
      return false
    }
  }
  return true
}

function sortFollowingBotRelations(
  bots: readonly ChannelFollowingBotRelation[],
): ChannelFollowingBotRelation[] {
  if (bots.length <= 1) return bots.map(toFollowingBotRelation)
  return bots.map(toFollowingBotRelation).sort((a, b) => {
    const timeDiff = parseIsoMs(b.lastActivityAt) - parseIsoMs(a.lastActivityAt)
    if (timeDiff !== 0) return timeDiff
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  })
}

export function syncChannelFollowingBotsToSidebarCaches(
  queryClient: QueryClient,
  channelId: string,
  bots: readonly ChannelFollowingBotRelation[],
): void {
  const sorted = sortFollowingBotRelations(bots)
  const channel = getCommunityDbRegistry(queryClient)?.collections.channels.get(channelId)
  const targetKeys: Array<readonly unknown[]> = []
  if (channel) {
    if (channel.type === "dm" || channel.type === "group_dm" || channel.serverId === null) {
      targetKeys.push(communityKeys.dmFollowingBots())
    } else if (channel.serverId) {
      targetKeys.push(communityKeys.serverFollowingBots(channel.serverId))
    }
  }
  if (targetKeys.length === 0) {
    for (const [key, data] of queryClient.getQueriesData<SidebarFollowingBotsResponse>({
      predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
    })) {
      if (data?.channels && channelId in data.channels) {
        targetKeys.push(key)
      }
    }
  }

  for (const key of targetKeys) {
    const map = queryClient.getQueryData<SidebarFollowingBotsResponse>(key)
    if (!map) continue
    const prevList = map.channels[channelId] ?? EMPTY_RELATIONS
    if (relationListsEqual(prevList, sorted)) continue
    const nextChannels = { ...map.channels }
    if (sorted.length === 0) delete nextChannels[channelId]
    else nextChannels[channelId] = sorted
    queryClient.setQueryData<SidebarFollowingBotsResponse>(key, { channels: nextChannels })
  }
}

function patchSidebarBotList(
  existing: readonly ChannelFollowingBotRelation[],
  event: CommunityBotFollowUpdate,
): ChannelFollowingBotRelation[] | null {
  if (event.state === "unfollowed") {
    const next = existing.filter((bot) => bot.id !== event.botId)
    return next.length === existing.length ? null : next
  }
  const idx = existing.findIndex((bot) => bot.id === event.botId)
  if (idx !== -1) {
    const current = existing[idx]!
    const next = existing.slice()
    next[idx] = {
      ...current,
      ...(event.bot ? {
        name: event.bot.name,
        discriminator: event.bot.discriminator,
        avatar: event.bot.avatar,
      } : {}),
      lastActivityAt: newerIso(current.lastActivityAt, event.updatedAt),
    }
    return sortFollowingBotRelations(next)
  }
  if (!event.bot) return null
  return sortFollowingBotRelations([
    ...existing,
    {
      id: event.botId,
      name: event.bot.name,
      discriminator: event.bot.discriminator,
      avatar: event.bot.avatar,
      lastActivityAt: event.updatedAt,
    },
  ])
}

function applyBotFollowUpdateToSidebarCaches(
  queryClient: QueryClient,
  event: CommunityBotFollowUpdate,
): boolean {
  const targetKeys: Array<readonly unknown[]> = []
  if (event.serverId) {
    targetKeys.push(communityKeys.serverFollowingBots(event.serverId))
  } else if (event.serverId === null) {
    targetKeys.push(communityKeys.dmFollowingBots())
  } else {
    for (const [key] of queryClient.getQueriesData<SidebarFollowingBotsResponse>({
      predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
    })) {
      targetKeys.push(key)
    }
  }

  let patchedAll = true
  for (const key of targetKeys) {
    const map = queryClient.getQueryData<SidebarFollowingBotsResponse>(key)
    if (!map) continue
    const prevList = map.channels[event.channelId] ?? EMPTY_RELATIONS
    if (
      event.state === "following"
      && !event.bot
      && !prevList.some((bot) => bot.id === event.botId)
    ) {
      patchedAll = false
      continue
    }
    const nextList = patchSidebarBotList(prevList, event)
    if (!nextList) continue
    const nextChannels = { ...map.channels }
    if (nextList.length === 0) delete nextChannels[event.channelId]
    else nextChannels[event.channelId] = nextList
    queryClient.setQueryData<SidebarFollowingBotsResponse>(key, { channels: nextChannels })
  }
  return patchedAll
}

export function applyBotFollowUpdateToCache(
  queryClient: QueryClient,
  event: CommunityBotFollowUpdate,
): boolean {
  const sidebarOk = applyBotFollowUpdateToSidebarCaches(queryClient, event)

  const key = communityKeys.channelFollowingBots(event.channelId)
  const existing = queryClient.getQueryData<ChannelFollowingBotsResponse>(key)
  if (!existing) return sidebarOk

  if (event.state === "unfollowed") {
    const nextBots = existing.bots.filter((bot) => bot.id !== event.botId)
    if (nextBots.length !== existing.bots.length) {
      queryClient.setQueryData<ChannelFollowingBotsResponse>(key, { bots: nextBots })
    }
    return sidebarOk
  }

  const idx = existing.bots.findIndex((bot) => bot.id === event.botId)
  if (idx !== -1) {
    const current = existing.bots[idx]!
    const nextBot: ChannelFollowingBotRelation = {
      ...current,
      ...(event.bot ? {
        name: event.bot.name,
        discriminator: event.bot.discriminator,
        avatar: event.bot.avatar,
      } : {}),
      lastActivityAt: newerIso(current.lastActivityAt, event.updatedAt),
    }
    const nextBots = existing.bots.slice()
    nextBots[idx] = nextBot
    queryClient.setQueryData<ChannelFollowingBotsResponse>(key, {
      bots: sortFollowingBotRelations(nextBots),
    })
    return sidebarOk
  }

  if (!event.bot) return false

  const nextBots = sortFollowingBotRelations([
    ...existing.bots,
    {
      id: event.botId,
      name: event.bot.name,
      discriminator: event.bot.discriminator,
      avatar: event.bot.avatar,
      lastActivityAt: event.updatedAt,
    },
  ])
  queryClient.setQueryData<ChannelFollowingBotsResponse>(key, { bots: nextBots })
  return sidebarOk
}

export function removeFollowingBotFromCache(
  queryClient: QueryClient,
  botId: string,
  scope?: { serverId?: string | null; channelId?: string },
): void {
  const sidebarKeys: Array<readonly unknown[]> = scope?.serverId
    ? [communityKeys.serverFollowingBots(scope.serverId)]
    : scope?.serverId === null
      ? [communityKeys.dmFollowingBots()]
      : queryClient.getQueriesData<SidebarFollowingBotsResponse>({
          predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
        }).map(([key]) => key)

  const sidebarMatchedChannelIds = new Set<string>()
  for (const key of sidebarKeys) {
    const data = queryClient.getQueryData<SidebarFollowingBotsResponse>(key)
    if (!data?.channels) continue
    let changed = false
    const nextChannels: Record<string, ChannelFollowingBotRelation[]> = {}
    for (const [channelId, list] of Object.entries(data.channels)) {
      if (scope?.channelId && channelId !== scope.channelId) {
        nextChannels[channelId] = list
        continue
      }
      const nextList = list.filter((bot) => bot.id !== botId)
      if (nextList.length !== list.length) {
        changed = true
        sidebarMatchedChannelIds.add(channelId)
        if (nextList.length > 0) nextChannels[channelId] = nextList
      } else {
        nextChannels[channelId] = list
      }
    }
    if (changed) {
      queryClient.setQueryData<SidebarFollowingBotsResponse>(key, { channels: nextChannels })
    }
  }

  const registry = getCommunityDbRegistry(queryClient)
  const channelKeys: Array<readonly unknown[]> = scope?.channelId
    ? [communityKeys.channelFollowingBots(scope.channelId)]
    : queryClient.getQueriesData<ChannelFollowingBotsResponse>({
        predicate: (query) => {
          if (!Array.isArray(query.queryKey) || !isChannelFollowingBotsKey(query.queryKey)) return false
          if (scope?.serverId === undefined) return true
          const channelId = String(query.queryKey[2])
          if (sidebarMatchedChannelIds.has(channelId)) return true
          const channel = registry?.collections.channels.get(channelId)
          if (!channel) return false
          return scope.serverId === null
            ? channel.serverId === null
            : channel.serverId === scope.serverId
        },
      }).map(([key]) => key)

  for (const key of channelKeys) {
    const data = queryClient.getQueryData<ChannelFollowingBotsResponse>(key)
    if (!data?.bots?.length) continue
    const nextBots = data.bots.filter((bot) => bot.id !== botId)
    if (nextBots.length !== data.bots.length) {
      queryClient.setQueryData<ChannelFollowingBotsResponse>(key, { bots: nextBots })
    }
  }
}

export function sortFollowingBots(bots: readonly ChannelFollowingBot[]): ChannelFollowingBot[] {
  if (bots.length <= 1) return [...bots]
  return [...bots].sort((a, b) => {
    if (a.running !== b.running) return a.running ? -1 : 1
    const timeDiff = parseIsoMs(b.lastActivityAt) - parseIsoMs(a.lastActivityAt)
    if (timeDiff !== 0) return timeDiff
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  })
}

export function formatFollowingBotRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const targetMs = parseIsoMs(iso)
  if (!targetMs) return "—"
  const diffSec = Math.max(0, Math.floor((nowMs - targetMs) / 1000))
  if (diffSec < 10) return "just now"
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay}d ago`
}

export function formatFollowingBotAbsoluteTime(iso: string): string {
  const targetMs = parseIsoMs(iso)
  if (!targetMs) return iso
  try {
    return new Date(targetMs).toLocaleString()
  } catch {
    return iso
  }
}

function projectFollowingBotWithCanonicalProfile(
  bot: ChannelFollowingBotRelation,
  liveProfiles: ReadonlyMap<string, CommunityProfile>,
): ChannelFollowingBot {
  const profile = liveProfiles.get(bot.id)
  return {
    id: bot.id,
    name: profile?.name || bot.name,
    discriminator: profile?.discriminator || bot.discriminator,
    avatar: profile && profile.avatar !== undefined ? profile.avatar : bot.avatar,
    running: deriveBotRuntimeState(profile).isWorking,
    lastActivityAt: bot.lastActivityAt,
  }
}

function useCanonicalSidebarFollowingBots(
  rawChannels: Record<string, ChannelFollowingBotRelation[]> | undefined,
  active: boolean,
): Record<string, ChannelFollowingBot[]> {
  const botIds = useMemo(() => {
    if (!rawChannels) return EMPTY_IDS
    const ids = new Set<string>()
    for (const list of Object.values(rawChannels)) {
      for (const bot of list) ids.add(bot.id)
    }
    return ids.size > 0 ? [...ids] : EMPTY_IDS
  }, [rawChannels])
  const liveProfiles = useCanonicalProfilesByUserId(botIds, active && botIds.length > 0)

  return useMemo(() => {
    if (!rawChannels) return EMPTY_SIDEBAR_MAP
    const next: Record<string, ChannelFollowingBot[]> = {}
    for (const [channelId, list] of Object.entries(rawChannels)) {
      next[channelId] = sortFollowingBots(
        list.map((bot) => projectFollowingBotWithCanonicalProfile(bot, liveProfiles)),
      )
    }
    return next
  }, [liveProfiles, rawChannels])
}

export function useChannelFollowingBots(
  channelId: string | null,
  options?: { enabled?: boolean },
): UseQueryResult<ChannelFollowingBotsResponse> & {
  bots: ChannelFollowingBot[]
  runningCount: number
} {
  const queryClient = useQueryClient()
  const presented = useConversationPresentation()
  const onlineAccount = useCommunityOnlineAccount()
  const enabled = Boolean(channelId) && (options?.enabled ?? true) && presented && onlineAccount
  const query = useQuery({
    queryKey: channelId
      ? communityKeys.channelFollowingBots(channelId)
      : communityKeys.channelFollowingBots("__none__"),
    queryFn: async ({ signal }) => {
      const targetChannelId = channelId!
      const data = await apiFetch<ChannelFollowingBotsResponse>(
        `/api/community/channels/${encodeURIComponent(targetChannelId)}/following-bots`,
        { signal },
      )
      if (Array.isArray(data?.bots)) {
        const relations = sortFollowingBotRelations(data.bots)
        syncChannelFollowingBotsToSidebarCaches(queryClient, targetChannelId, relations)
        return { bots: relations }
      }
      return data
    },
    enabled,
    staleTime: FOLLOWING_BOTS_STALE_MS,
  })

  const rawBots = Array.isArray(query.data?.bots) ? query.data.bots : EMPTY_RELATIONS
  const botIds = useMemo(
    () => (rawBots.length > 0 ? rawBots.map((bot) => bot.id) : EMPTY_IDS),
    [rawBots],
  )
  const liveProfiles = useCanonicalProfilesByUserId(botIds, enabled && botIds.length > 0)

  const bots = useMemo(() => {
    if (rawBots.length === 0) return EMPTY_BOTS
    return sortFollowingBots(
      rawBots.map((bot) => projectFollowingBotWithCanonicalProfile(bot, liveProfiles)),
    )
  }, [liveProfiles, rawBots])

  const runningCount = useMemo(
    () => bots.reduce((count, bot) => count + (bot.running ? 1 : 0), 0),
    [bots],
  )

  return {
    ...query,
    bots,
    runningCount,
  }
}

export function useServerFollowingBots(
  serverId: string | null,
  enabled = true,
): Record<string, ChannelFollowingBot[]> {
  const onlineAccount = useCommunityOnlineAccount()
  const active = Boolean(serverId) && enabled && onlineAccount
  const query = useQuery({
    queryKey: serverId
      ? communityKeys.serverFollowingBots(serverId)
      : communityKeys.serverFollowingBots("__none__"),
    queryFn: async ({ signal }) => {
      const data = await apiFetch<SidebarFollowingBotsResponse>(
        `/api/community/servers/${encodeURIComponent(serverId!)}/following-bots`,
        { signal },
      )
      if (data?.channels) {
        const normalized: Record<string, ChannelFollowingBotRelation[]> = {}
        for (const [chId, list] of Object.entries(data.channels)) {
          normalized[chId] = sortFollowingBotRelations(list)
        }
        return { channels: normalized }
      }
      return data
    },
    enabled: active,
    staleTime: FOLLOWING_BOTS_STALE_MS,
  })
  return useCanonicalSidebarFollowingBots(query.data?.channels, active)
}

export function useDmFollowingBots(
  enabled = true,
): Record<string, ChannelFollowingBot[]> {
  const onlineAccount = useCommunityOnlineAccount()
  const active = enabled && onlineAccount
  const query = useQuery({
    queryKey: communityKeys.dmFollowingBots(),
    queryFn: async ({ signal }) => {
      const data = await apiFetch<SidebarFollowingBotsResponse>(
        "/api/community/users/me/dms/following-bots",
        { signal },
      )
      if (data?.channels) {
        const normalized: Record<string, ChannelFollowingBotRelation[]> = {}
        for (const [chId, list] of Object.entries(data.channels)) {
          normalized[chId] = sortFollowingBotRelations(list)
        }
        return { channels: normalized }
      }
      return data
    },
    enabled: active,
    staleTime: FOLLOWING_BOTS_STALE_MS,
  })
  return useCanonicalSidebarFollowingBots(query.data?.channels, active)
}

function readCachedFollowingRelationsForChannel(
  queryClient: QueryClient,
  channelId: string,
): readonly ChannelFollowingBotRelation[] {
  const direct = queryClient.getQueryData<ChannelFollowingBotsResponse>(communityKeys.channelFollowingBots(channelId))
  if (direct?.bots) return direct.bots
  for (const [, data] of queryClient.getQueriesData<SidebarFollowingBotsResponse>({
    predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
  })) {
    if (data?.channels?.[channelId]) return data.channels[channelId]!
  }
  return EMPTY_RELATIONS
}

const noopSubscribe = () => () => {}

export function useFollowedWorkingBotsInChannel(channelId: string | null): ReadonlyArray<{ id: string; name: string }> {
  const queryClient = useOptionalCommunityDbRegistry()?.queryClient ?? null
  const snapshotRef = useRef<readonly ChannelFollowingBotRelation[]>(EMPTY_RELATIONS)

  const subscribe = useCallback((onStoreChange: () => void) => {
    if (!queryClient || !channelId) return noopSubscribe()
    return queryClient.getQueryCache().subscribe((event) => {
      const key = event?.query?.queryKey
      if (Array.isArray(key) && ((isChannelFollowingBotsKey(key) && key[2] === channelId) || isSidebarFollowingBotsKey(key))) {
        onStoreChange()
      }
    })
  }, [channelId, queryClient])

  const getSnapshot = useCallback(() => {
    if (!queryClient || !channelId) return EMPTY_RELATIONS
    const next = readCachedFollowingRelationsForChannel(queryClient, channelId)
    if (relationListsEqual(snapshotRef.current, next)) return snapshotRef.current
    snapshotRef.current = next.length > 0 ? next : EMPTY_RELATIONS
    return snapshotRef.current
  }, [channelId, queryClient])

  const relations = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_RELATIONS)
  const botIds = useMemo(() => (relations.length > 0 ? relations.map((bot) => bot.id) : EMPTY_IDS), [relations])
  const liveProfiles = useCanonicalProfilesByUserId(botIds, Boolean(channelId) && botIds.length > 0)

  return useMemo(() => {
    if (relations.length === 0) return EMPTY_WORKING_BOTS
    const working = relations
      .filter((bot) => deriveBotRuntimeState(liveProfiles.get(bot.id)).isWorking)
      .map((bot) => ({ id: bot.id, name: liveProfiles.get(bot.id)?.name || bot.name }))
    return working.length > 0 ? working : EMPTY_WORKING_BOTS
  }, [liveProfiles, relations])
}

export function useChannelFollowingBotsDrawerState(channelId: string | null) {
  const [drawer, setDrawer] = useState<{
    channelId: string | null
    open: boolean
    filter: FollowingBotsFilter | null
  }>({ channelId, open: false, filter: null })
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  const isCurrent = drawer.channelId === channelId
  const open = isCurrent && drawer.open
  const filter: FollowingBotsFilter | null = isCurrent ? drawer.filter : null

  const toggle = useCallback(() => {
    setNowMs(Date.now())
    setDrawer((prev) => {
      const prevOpen = prev.channelId === channelId && prev.open
      return {
        channelId,
        open: !prevOpen,
        filter: prev.channelId === channelId ? prev.filter : null,
      }
    })
  }, [channelId])

  const close = useCallback(() => {
    setDrawer((prev) => ({
      channelId,
      open: false,
      filter: prev.channelId === channelId ? prev.filter : null,
    }))
  }, [channelId])

  const setFilter = useCallback((nextFilter: FollowingBotsFilter) => {
    setDrawer((prev) => ({
      channelId,
      open: prev.channelId === channelId && prev.open,
      filter: nextFilter,
    }))
  }, [channelId])

  useEffect(() => {
    if (!open) return
    const timer = window.setInterval(() => {
      setNowMs(Date.now())
    }, RELATIVE_TIME_TICK_MS)
    return () => window.clearInterval(timer)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation()
        close()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [close, open])

  return { open, toggle, close, filter, setFilter, nowMs }
}
