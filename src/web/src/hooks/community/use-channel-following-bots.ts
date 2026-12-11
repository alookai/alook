"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { useQuery, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query"
import { isBotActivityStatus, type CommunityBotFollowUpdate } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useCanonicalIdentitiesByUserId } from "@/lib/community-db/projections"
import { isBotActivityActive } from "@/lib/community/bots/bot-activity-status"
import type { ChannelFollowingBot } from "@/lib/community/bots/bots"
import { useConversationPresentation } from "@/contexts/view-activity"
import { useCommunityOnlineAccount } from "./community-origin"

export type { ChannelFollowingBot } from "@/lib/community/bots/bots"

type LiveBotActivityEntry = {
  running: boolean
  revision: number
}

type LiveBotActivityState = {
  accountId: string | null
  lifecycleGeneration: number
  revision: number
  byUserId: Map<string, LiveBotActivityEntry>
}

const liveBotActivityByClient = new WeakMap<QueryClient, LiveBotActivityState>()

function getLiveBotActivityState(queryClient: QueryClient, create = false): LiveBotActivityState | null {
  const registry = getCommunityDbRegistry(queryClient)
  const accountId = registry?.accountId ?? null
  const lifecycleGeneration = registry?.runtime.lifecycle.get().generation ?? 0
  const existing = liveBotActivityByClient.get(queryClient)
  if (
    existing
    && existing.accountId === accountId
    && existing.lifecycleGeneration === lifecycleGeneration
  ) {
    return existing
  }
  if (!create) {
    if (existing) liveBotActivityByClient.delete(queryClient)
    return null
  }
  const fresh: LiveBotActivityState = {
    accountId,
    lifecycleGeneration,
    revision: 0,
    byUserId: new Map(),
  }
  liveBotActivityByClient.set(queryClient, fresh)
  return fresh
}

function getLiveBotActivityRevision(queryClient: QueryClient): number {
  return getLiveBotActivityState(queryClient)?.revision ?? 0
}

function recordLiveBotActivity(queryClient: QueryClient, userId: string, running: boolean): void {
  const state = getLiveBotActivityState(queryClient, true)!
  state.revision += 1
  state.byUserId.set(userId, { running, revision: state.revision })
}

export function clearLiveBotActivity(queryClient: QueryClient): void {
  const state = getLiveBotActivityState(queryClient)
  if (!state) return
  state.byUserId.clear()
}

function isBotKnownOffline(queryClient: QueryClient, userId: string): boolean {
  return getCommunityDbRegistry(queryClient)?.runtime.ws.get().presenceByUserId.get(userId) === "offline"
}

function resolveFollowingBotUpdateRunning(
  queryClient: QueryClient,
  botId: string,
  incomingRunning: boolean,
): boolean {
  if (isBotKnownOffline(queryClient, botId)) {
    recordLiveBotActivity(queryClient, botId, false)
    return false
  }
  const live = getLiveBotActivityState(queryClient)?.byUserId.get(botId)
  if (!incomingRunning && live?.running) {
    return true
  }
  if (incomingRunning) {
    recordLiveBotActivity(queryClient, botId, true)
    return true
  }
  return incomingRunning
}

function reconcileFollowingBotsWithLiveActivity(
  queryClient: QueryClient,
  bots: readonly ChannelFollowingBot[],
  fetchStartRevision: number,
): ChannelFollowingBot[] {
  const state = getLiveBotActivityState(queryClient)
  let changed = false
  const next = bots.map((bot) => {
    const live = state?.byUserId.get(bot.id)
    if (live && live.revision > fetchStartRevision) {
      if (live.running !== bot.running) {
        changed = true
        return { ...bot, running: live.running }
      }
      return bot
    }
    if (live && live.running !== bot.running) {
      // Authoritative HTTP response supersedes older pre-fetch WS state.
      state!.byUserId.set(bot.id, { running: bot.running, revision: live.revision })
    }
    return bot
  })
  return changed ? sortFollowingBots(next) : [...bots]
}

function reconcileSidebarFollowingBotsWithLiveActivity(
  queryClient: QueryClient,
  channels: Record<string, ChannelFollowingBot[]>,
  fetchStartRevision: number,
): Record<string, ChannelFollowingBot[]> {
  let changed = false
  const next: Record<string, ChannelFollowingBot[]> = {}
  for (const [channelId, list] of Object.entries(channels)) {
    const reconciled = reconcileFollowingBotsWithLiveActivity(queryClient, list, fetchStartRevision)
    if (!followingBotListsEqual(list, reconciled)) {
      changed = true
      next[channelId] = reconciled
    } else {
      next[channelId] = list
    }
  }
  return changed ? next : channels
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

export function isSidebarFollowingBotsKey(queryKey: readonly unknown[]): boolean {
  if (queryKey[0] !== "community") return false
  if (queryKey[1] === "server" && queryKey[3] === "following-bots") return true
  if (queryKey[1] === "dms" && queryKey[2] === "following-bots") return true
  return false
}

function isChannelFollowingBotsKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === "community" && queryKey[1] === "channel" && queryKey[3] === "following-bots"
}

function mapBotListsAcrossCaches(
  queryClient: QueryClient,
  transform: (bots: readonly ChannelFollowingBot[]) => ChannelFollowingBot[] | null,
): void {
  for (const [key, data] of queryClient.getQueriesData<ChannelFollowingBotsResponse>({
    predicate: (query) => Array.isArray(query.queryKey) && isChannelFollowingBotsKey(query.queryKey),
  })) {
    if (!data?.bots?.length) continue
    const next = transform(data.bots)
    if (next) queryClient.setQueryData<ChannelFollowingBotsResponse>(key, { bots: next })
  }

  for (const [key, data] of queryClient.getQueriesData<SidebarFollowingBotsResponse>({
    predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
  })) {
    if (!data?.channels) continue
    let changed = false
    const nextChannels: Record<string, ChannelFollowingBot[]> = {}
    for (const [channelId, list] of Object.entries(data.channels)) {
      const next = transform(list)
      if (!next) {
        nextChannels[channelId] = list
      } else {
        changed = true
        if (next.length > 0) nextChannels[channelId] = next
      }
    }
    if (changed) {
      queryClient.setQueryData<SidebarFollowingBotsResponse>(key, { channels: nextChannels })
    }
  }
}

function followingBotListsEqual(
  a: readonly ChannelFollowingBot[],
  b: readonly ChannelFollowingBot[],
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
      || left.running !== right.running
      || left.lastActivityAt !== right.lastActivityAt
    ) {
      return false
    }
  }
  return true
}

export function syncChannelFollowingBotsToSidebarCaches(
  queryClient: QueryClient,
  channelId: string,
  bots: readonly ChannelFollowingBot[],
): void {
  const sorted = sortFollowingBots(bots)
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
    const prevList = map.channels[channelId] ?? EMPTY_BOTS
    if (followingBotListsEqual(prevList, sorted)) continue
    const nextChannels = { ...map.channels }
    if (sorted.length === 0) delete nextChannels[channelId]
    else nextChannels[channelId] = sorted
    queryClient.setQueryData<SidebarFollowingBotsResponse>(key, { channels: nextChannels })
  }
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
    const prevList = map.channels[event.channelId] ?? EMPTY_BOTS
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
  const resolvedEvent: CommunityBotFollowUpdate =
    event.state === "following" && event.bot
      ? {
          ...event,
          bot: {
            ...event.bot,
            running: resolveFollowingBotUpdateRunning(queryClient, event.botId, event.bot.running),
          },
        }
      : event
  const sidebarOk = applyBotFollowUpdateToSidebarCaches(queryClient, resolvedEvent)

  const key = communityKeys.channelFollowingBots(resolvedEvent.channelId)
  const existing = queryClient.getQueryData<ChannelFollowingBotsResponse>(key)
  if (!existing) return sidebarOk

  if (resolvedEvent.state === "unfollowed") {
    const nextBots = existing.bots.filter((bot) => bot.id !== resolvedEvent.botId)
    if (nextBots.length !== existing.bots.length) {
      queryClient.setQueryData<ChannelFollowingBotsResponse>(key, { bots: nextBots })
    }
    return sidebarOk
  }

  const idx = existing.bots.findIndex((bot) => bot.id === resolvedEvent.botId)
  if (idx !== -1) {
    const current = existing.bots[idx]!
    const nextBot: ChannelFollowingBot = {
      ...current,
      ...(resolvedEvent.bot ? {
        name: resolvedEvent.bot.name,
        discriminator: resolvedEvent.bot.discriminator,
        avatar: resolvedEvent.bot.avatar,
        running: resolvedEvent.bot.running,
      } : {}),
      lastActivityAt: newerIso(current.lastActivityAt, resolvedEvent.updatedAt),
    }
    const nextBots = existing.bots.slice()
    nextBots[idx] = nextBot
    queryClient.setQueryData<ChannelFollowingBotsResponse>(key, {
      bots: sortFollowingBots(nextBots),
    })
    return sidebarOk
  }

  if (!resolvedEvent.bot) return false

  const nextBots = sortFollowingBots([
    ...existing.bots,
    {
      id: resolvedEvent.botId,
      name: resolvedEvent.bot.name,
      discriminator: resolvedEvent.bot.discriminator,
      avatar: resolvedEvent.bot.avatar,
      running: resolvedEvent.bot.running,
      lastActivityAt: resolvedEvent.updatedAt,
    },
  ])
  queryClient.setQueryData<ChannelFollowingBotsResponse>(key, { bots: nextBots })
  return sidebarOk
}

export function clearFollowingBotRunningInCache(
  queryClient: QueryClient,
  userId: string,
): void {
  recordLiveBotActivity(queryClient, userId, false)
  mapBotListsAcrossCaches(queryClient, (list) => {
    const idx = list.findIndex((bot) => bot.id === userId && bot.running)
    if (idx === -1) return null
    const next = list.slice()
    next[idx] = { ...next[idx]!, running: false }
    return sortFollowingBots(next)
  })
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
  recordLiveBotActivity(queryClient, userId, nextRunning)
  mapBotListsAcrossCaches(queryClient, (list) => {
    const idx = list.findIndex((bot) => bot.id === userId)
    if (idx === -1) return null
    const current = list[idx]!
    if (current.running === nextRunning && !isActivityPreset) return null
    const next = list.slice()
    next[idx] = {
      ...current,
      running: nextRunning,
      lastActivityAt: newerIso(current.lastActivityAt, nowIso),
    }
    return sortFollowingBots(next)
  })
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
    const nextChannels: Record<string, ChannelFollowingBot[]> = {}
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

function mergeFollowingBotWithCanonicalIdentity(
  bot: ChannelFollowingBot,
  liveProfiles: ReadonlyMap<string, { name?: string; avatar?: string | null }>,
): ChannelFollowingBot {
  const profile = liveProfiles.get(bot.id)
  if (!profile) return bot
  const name = profile.name || bot.name
  const avatar = profile.avatar !== undefined ? profile.avatar : bot.avatar
  if (name === bot.name && avatar === bot.avatar) {
    return bot
  }
  return { ...bot, name, avatar }
}

function useCanonicalSidebarFollowingBots(
  rawChannels: Record<string, ChannelFollowingBot[]> | undefined,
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
  const liveProfiles = useCanonicalIdentitiesByUserId(botIds, active && botIds.length > 0)

  return useMemo(() => {
    if (!rawChannels) return EMPTY_SIDEBAR_MAP
    if (liveProfiles.size === 0) return rawChannels
    let changed = false
    const next: Record<string, ChannelFollowingBot[]> = {}
    for (const [channelId, list] of Object.entries(rawChannels)) {
      let listChanged = false
      const merged = list.map((bot) => {
        const updated = mergeFollowingBotWithCanonicalIdentity(bot, liveProfiles)
        if (updated !== bot) listChanged = true
        return updated
      })
      if (listChanged) {
        changed = true
        next[channelId] = sortFollowingBots(merged)
      } else {
        next[channelId] = list
      }
    }
    return changed ? next : rawChannels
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
      const fetchStartRevision = getLiveBotActivityRevision(queryClient)
      const data = await apiFetch<ChannelFollowingBotsResponse>(
        `/api/community/channels/${encodeURIComponent(targetChannelId)}/following-bots`,
        { signal },
      )
      if (Array.isArray(data?.bots)) {
        const reconciledBots = reconcileFollowingBotsWithLiveActivity(
          queryClient,
          data.bots,
          fetchStartRevision,
        )
        syncChannelFollowingBotsToSidebarCaches(queryClient, targetChannelId, reconciledBots)
        return { bots: reconciledBots }
      }
      return data
    },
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
    const merged = rawBots.map((bot) => mergeFollowingBotWithCanonicalIdentity(bot, liveProfiles))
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
  const queryClient = useQueryClient()
  const onlineAccount = useCommunityOnlineAccount()
  const active = Boolean(serverId) && enabled && onlineAccount
  const query = useQuery({
    queryKey: serverId
      ? communityKeys.serverFollowingBots(serverId)
      : communityKeys.serverFollowingBots("__none__"),
    queryFn: async ({ signal }) => {
      const fetchStartRevision = getLiveBotActivityRevision(queryClient)
      const data = await apiFetch<SidebarFollowingBotsResponse>(
        `/api/community/servers/${encodeURIComponent(serverId!)}/following-bots`,
        { signal },
      )
      if (data?.channels) {
        return {
          channels: reconcileSidebarFollowingBotsWithLiveActivity(
            queryClient,
            data.channels,
            fetchStartRevision,
          ),
        }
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
  const queryClient = useQueryClient()
  const onlineAccount = useCommunityOnlineAccount()
  const active = enabled && onlineAccount
  const query = useQuery({
    queryKey: communityKeys.dmFollowingBots(),
    queryFn: async ({ signal }) => {
      const fetchStartRevision = getLiveBotActivityRevision(queryClient)
      const data = await apiFetch<SidebarFollowingBotsResponse>(
        "/api/community/users/me/dms/following-bots",
        { signal },
      )
      if (data?.channels) {
        return {
          channels: reconcileSidebarFollowingBotsWithLiveActivity(
            queryClient,
            data.channels,
            fetchStartRevision,
          ),
        }
      }
      return data
    },
    enabled: active,
    staleTime: FOLLOWING_BOTS_STALE_MS,
  })
  return useCanonicalSidebarFollowingBots(query.data?.channels, active)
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
