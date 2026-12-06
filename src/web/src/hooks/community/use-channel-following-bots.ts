"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { useQuery, type QueryClient, type UseQueryResult } from "@tanstack/react-query"
import { isBotActivityStatus, type CommunityBotFollowUpdate } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { useCanonicalIdentitiesByUserId } from "@/lib/community-db/projections"
import { isBotActivityActive } from "@/lib/community/bot-activity-status"
import { useConversationPresentation } from "@/contexts/view-activity"
import { useCommunityOnlineAccount } from "./community-origin"

export type ChannelFollowingBot = {
  id: string
  name: string
  discriminator: string
  avatar: string | null
  running: boolean
  lastActivityAt: string
}

export type ChannelFollowingBotsResponse = {
  bots: ChannelFollowingBot[]
}

type SidebarFollowingBotsResponse = {
  channels: Record<string, ChannelFollowingBot[]>
}

export type FollowingBotsFilter = "running" | "idle"

const EMPTY_BOTS: ChannelFollowingBot[] = []
const EMPTY_IDS: string[] = []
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

function isSidebarFollowingBotsKey(queryKey: readonly unknown[]): boolean {
  if (queryKey[0] !== "community") return false
  if (queryKey[1] === "server" && queryKey[3] === "following-bots") return true
  if (queryKey[1] === "dms" && queryKey[2] === "following-bots") return true
  return false
}

function patchSidebarBotList(
  existing: readonly ChannelFollowingBot[],
  event: CommunityBotFollowUpdate,
): ChannelFollowingBot[] | null {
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
        running: event.bot.running,
      } : {}),
      lastActivityAt: newerIso(current.lastActivityAt, event.updatedAt),
    }
    return sortFollowingBots(next)
  }
  if (!event.bot) return null
  return sortFollowingBots([
    ...existing,
    {
      id: event.botId,
      name: event.bot.name,
      discriminator: event.bot.discriminator,
      avatar: event.bot.avatar,
      running: event.bot.running,
      lastActivityAt: event.updatedAt,
    },
  ])
}

function applyBotFollowUpdateToSidebarCaches(
  queryClient: QueryClient,
  event: CommunityBotFollowUpdate,
): void {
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

  for (const key of targetKeys) {
    const map = queryClient.getQueryData<SidebarFollowingBotsResponse>(key)
    if (!map) continue
    const prevList = map.channels[event.channelId] ?? EMPTY_BOTS
    const nextList = patchSidebarBotList(prevList, event)
    if (!nextList) continue
    const nextChannels = { ...map.channels }
    if (nextList.length === 0) delete nextChannels[event.channelId]
    else nextChannels[event.channelId] = nextList
    queryClient.setQueryData<SidebarFollowingBotsResponse>(key, { channels: nextChannels })
  }
}

export function applyBotFollowUpdateToCache(
  queryClient: QueryClient,
  event: CommunityBotFollowUpdate,
): boolean {
  applyBotFollowUpdateToSidebarCaches(queryClient, event)

  const key = communityKeys.channelFollowingBots(event.channelId)
  const existing = queryClient.getQueryData<ChannelFollowingBotsResponse>(key)
  if (!existing) return true

  if (event.state === "unfollowed") {
    const nextBots = existing.bots.filter((bot) => bot.id !== event.botId)
    if (nextBots.length !== existing.bots.length) {
      queryClient.setQueryData<ChannelFollowingBotsResponse>(key, { bots: nextBots })
    }
    return true
  }

  const idx = existing.bots.findIndex((bot) => bot.id === event.botId)
  if (idx !== -1) {
    const current = existing.bots[idx]!
    const nextBot: ChannelFollowingBot = {
      ...current,
      ...(event.bot ? {
        name: event.bot.name,
        discriminator: event.bot.discriminator,
        avatar: event.bot.avatar,
        running: event.bot.running,
      } : {}),
      lastActivityAt: newerIso(current.lastActivityAt, event.updatedAt),
    }
    const nextBots = existing.bots.slice()
    nextBots[idx] = nextBot
    queryClient.setQueryData<ChannelFollowingBotsResponse>(key, {
      bots: sortFollowingBots(nextBots),
    })
    return true
  }

  if (!event.bot) return false

  const nextBots = sortFollowingBots([
    ...existing.bots,
    {
      id: event.botId,
      name: event.bot.name,
      discriminator: event.bot.discriminator,
      avatar: event.bot.avatar,
      running: event.bot.running,
      lastActivityAt: event.updatedAt,
    },
  ])
  queryClient.setQueryData<ChannelFollowingBotsResponse>(key, { bots: nextBots })
  return true
}

export function patchFollowingBotStatusInCache(
  queryClient: QueryClient,
  userId: string,
  statusEmoji: string | null,
  statusText: string | null,
  nowIso: string = new Date().toISOString(),
): void {
  const nextRunning = isBotActivityActive(statusEmoji, statusText)
  const isActivityPreset = isBotActivityStatus(statusEmoji, statusText)
  const entries = queryClient.getQueriesData<ChannelFollowingBotsResponse>({
    predicate: (query) =>
      Array.isArray(query.queryKey)
      && query.queryKey[0] === "community"
      && query.queryKey[1] === "channel"
      && query.queryKey[3] === "following-bots",
  })
  for (const [key, data] of entries) {
    if (!data?.bots?.length) continue
    const idx = data.bots.findIndex((bot) => bot.id === userId)
    if (idx === -1) continue
    const current = data.bots[idx]!
    const runningChanged = current.running !== nextRunning
    if (!runningChanged && !isActivityPreset) continue
    const nextBots = data.bots.slice()
    nextBots[idx] = {
      ...current,
      running: nextRunning,
      lastActivityAt: newerIso(current.lastActivityAt, nowIso),
    }
    queryClient.setQueryData<ChannelFollowingBotsResponse>(key, {
      bots: sortFollowingBots(nextBots),
    })
  }

  const sidebarEntries = queryClient.getQueriesData<SidebarFollowingBotsResponse>({
    predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
  })
  for (const [key, data] of sidebarEntries) {
    if (!data?.channels) continue
    let changed = false
    const nextChannels: Record<string, ChannelFollowingBot[]> = {}
    for (const [channelId, list] of Object.entries(data.channels)) {
      const idx = list.findIndex((bot) => bot.id === userId)
      if (idx === -1) {
        nextChannels[channelId] = list
        continue
      }
      const current = list[idx]!
      const runningChanged = current.running !== nextRunning
      if (!runningChanged && !isActivityPreset) {
        nextChannels[channelId] = list
        continue
      }
      changed = true
      const nextList = list.slice()
      nextList[idx] = {
        ...current,
        running: nextRunning,
        lastActivityAt: newerIso(current.lastActivityAt, nowIso),
      }
      nextChannels[channelId] = sortFollowingBots(nextList)
    }
    if (changed) {
      queryClient.setQueryData<SidebarFollowingBotsResponse>(key, { channels: nextChannels })
    }
  }
}

export function touchFollowingBotActivityInCache(
  queryClient: QueryClient,
  channelId: string,
  authorId: string,
  createdAt: string,
): void {
  const key = communityKeys.channelFollowingBots(channelId)
  const existing = queryClient.getQueryData<ChannelFollowingBotsResponse>(key)
  if (!existing?.bots?.length) return
  const idx = existing.bots.findIndex((bot) => bot.id === authorId)
  if (idx === -1) return
  const current = existing.bots[idx]!
  const nextActivityAt = newerIso(current.lastActivityAt, createdAt)
  if (nextActivityAt === current.lastActivityAt) return
  const nextBots = existing.bots.slice()
  nextBots[idx] = {
    ...current,
    lastActivityAt: nextActivityAt,
  }
  queryClient.setQueryData<ChannelFollowingBotsResponse>(key, {
    bots: sortFollowingBots(nextBots),
  })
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

export function useChannelFollowingBots(
  channelId: string | null,
  options?: { enabled?: boolean },
): UseQueryResult<ChannelFollowingBotsResponse> & {
  bots: ChannelFollowingBot[]
  runningCount: number
} {
  const presented = useConversationPresentation()
  const onlineAccount = useCommunityOnlineAccount()
  const enabled = Boolean(channelId) && (options?.enabled ?? true) && presented && onlineAccount
  const query = useQuery({
    queryKey: channelId
      ? communityKeys.channelFollowingBots(channelId)
      : communityKeys.channelFollowingBots("__none__"),
    queryFn: ({ signal }) =>
      apiFetch<ChannelFollowingBotsResponse>(
        `/api/community/channels/${encodeURIComponent(channelId!)}/following-bots`,
        { signal },
      ),
    enabled,
    staleTime: FOLLOWING_BOTS_STALE_MS,
  })

  const rawBots = Array.isArray(query.data?.bots) ? query.data.bots : EMPTY_BOTS
  const botIds = useMemo(
    () => (rawBots.length > 0 ? rawBots.map((bot) => bot.id) : EMPTY_IDS),
    [rawBots],
  )
  const liveProfiles = useCanonicalIdentitiesByUserId(botIds, enabled && botIds.length > 0)

  const bots = useMemo(() => {
    if (rawBots.length === 0) return EMPTY_BOTS
    const merged = rawBots.map((bot) => {
      const profile = liveProfiles.get(bot.id)
      if (!profile) return bot
      const name = profile.name || bot.name
      const avatar = profile.avatar ?? bot.avatar
      if (name === bot.name && avatar === bot.avatar) {
        return bot
      }
      return { ...bot, name, avatar }
    })
    return sortFollowingBots(merged)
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

const EMPTY_SIDEBAR_MAP: Record<string, ChannelFollowingBot[]> = {}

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
    queryFn: ({ signal }) =>
      apiFetch<SidebarFollowingBotsResponse>(
        `/api/community/servers/${encodeURIComponent(serverId!)}/following-bots`,
        { signal },
      ),
    enabled: active,
    staleTime: FOLLOWING_BOTS_STALE_MS,
  })
  return query.data?.channels ?? EMPTY_SIDEBAR_MAP
}

export function useDmFollowingBots(
  enabled = true,
): Record<string, ChannelFollowingBot[]> {
  const onlineAccount = useCommunityOnlineAccount()
  const active = enabled && onlineAccount
  const query = useQuery({
    queryKey: communityKeys.dmFollowingBots(),
    queryFn: ({ signal }) =>
      apiFetch<SidebarFollowingBotsResponse>(
        "/api/community/users/me/dms/following-bots",
        { signal },
      ),
    enabled: active,
    staleTime: FOLLOWING_BOTS_STALE_MS,
  })
  return query.data?.channels ?? EMPTY_SIDEBAR_MAP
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

  const openTray = useCallback(() => {
    setNowMs(Date.now())
    setDrawer((prev) => ({
      channelId,
      open: true,
      filter: prev.channelId === channelId ? prev.filter : null,
    }))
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

  return { open, openTray, toggle, close, filter, setFilter, nowMs }
}
