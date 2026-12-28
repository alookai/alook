"use client"

import { useCallback, useMemo, useRef, useSyncExternalStore } from "react"
import { useQuery, type QueryClient } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import type { CommunityBotFollowUpdate, OwnedBotRuntimeEntry } from "@alook/shared"
import { webSdk } from "@/lib/alook-sdk"
import { communityKeys } from "@/lib/query-keys"
import { useCanonicalProfilesByUserId, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import type { ChannelFollowingBot } from "@/lib/community/bots/bots"
import type { CommunityProfile } from "@/lib/community/models/people"
import { useCommunityOnlineAccount } from "./community-origin"

export type { ChannelFollowingBot } from "@/lib/community/bots/bots"

/**
 * Pure following relation stored in TanStack Query caches (channel, server
 * sidebar, DM sidebar). Runtime working/running state is NEVER stored here —
 * it is always derived from canonical `profiles` + `runtime.ws.presenceByUserId`
 * via `deriveBotRuntimeState`.
 */
type ChannelFollowingBotRelation = {
  id: string
  name: string
  discriminator: string
  avatar: string | null
  lastActivityAt: string
}

type SidebarFollowingBotsResponse = {
  channels: Record<string, ChannelFollowingBotRelation[]>
}

const EMPTY_RELATIONS: ChannelFollowingBotRelation[] = []
const EMPTY_IDS: string[] = []
const EMPTY_SIDEBAR_MAP: Record<string, ChannelFollowingBot[]> = {}
const EMPTY_WORKING_BOTS: ReadonlyArray<{ id: string; name: string }> = []
const FOLLOWING_BOTS_STALE_MS = 30_000
const absentBotRuntimeStore = createStore({
  botRuntimeById: new Map<string, OwnedBotRuntimeEntry>(),
  botRuntimeHydrated: false,
})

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

function resolveSidebarFollowingBotKeys(
  queryClient: QueryClient,
  serverId: string | null | undefined,
): Array<readonly unknown[]> {
  if (serverId) return [communityKeys.serverFollowingBots(serverId)]
  if (serverId === null) return [communityKeys.dmFollowingBots()]
  return queryClient
    .getQueriesData<SidebarFollowingBotsResponse>({
      predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
    })
    .map(([key]) => key)
}

function applyBotFollowUpdateToSidebarCaches(
  queryClient: QueryClient,
  event: CommunityBotFollowUpdate,
): boolean {
  const targetKeys = resolveSidebarFollowingBotKeys(queryClient, event.serverId)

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
  return applyBotFollowUpdateToSidebarCaches(queryClient, event)
}

export function removeFollowingBotFromCache(
  queryClient: QueryClient,
  botId: string,
  scope?: { serverId?: string | null; channelId?: string },
): void {
  const sidebarKeys = resolveSidebarFollowingBotKeys(queryClient, scope?.serverId)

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
        if (nextList.length > 0) nextChannels[channelId] = nextList
      } else {
        nextChannels[channelId] = list
      }
    }
    if (changed) {
      queryClient.setQueryData<SidebarFollowingBotsResponse>(key, { channels: nextChannels })
    }
  }
}

export function removeChannelFollowingBotsFromCache(
  queryClient: QueryClient,
  channelId: string,
  serverId?: string | null,
): void {
  const sidebarKeys = resolveSidebarFollowingBotKeys(queryClient, serverId)
  for (const key of sidebarKeys) {
    const data = queryClient.getQueryData<SidebarFollowingBotsResponse>(key)
    if (!data?.channels || !(channelId in data.channels)) continue
    const nextChannels = { ...data.channels }
    delete nextChannels[channelId]
    queryClient.setQueryData<SidebarFollowingBotsResponse>(key, { channels: nextChannels })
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

function projectFollowingBotWithCanonicalProfile(
  bot: ChannelFollowingBotRelation,
  liveProfiles: ReadonlyMap<string, CommunityProfile>,
  botRuntimeById: ReadonlyMap<string, OwnedBotRuntimeEntry>,
  botRuntimeHydrated: boolean,
  viewerId: string | null | undefined,
): ChannelFollowingBot {
  const profile = liveProfiles.get(bot.id)
  const ownedHydrated = botRuntimeHydrated && isViewerOwnedBotProfile(profile, viewerId)
  return {
    id: bot.id,
    name: profile?.name || bot.name,
    discriminator: profile?.discriminator || bot.discriminator,
    avatar: profile && profile.avatar !== undefined ? profile.avatar : bot.avatar,
    running: deriveBotRuntimeState(profile, profile?.presence, botRuntimeById.get(bot.id), ownedHydrated).isWorking,
    lastActivityAt: bot.lastActivityAt,
  }
}

function useCanonicalSidebarFollowingBots(
  rawChannels: Record<string, ChannelFollowingBotRelation[]> | undefined,
  active: boolean,
): Record<string, ChannelFollowingBot[]> {
  const registry = useOptionalCommunityDbRegistry()
  const botIds = useMemo(() => {
    if (!rawChannels) return EMPTY_IDS
    const ids = new Set<string>()
    for (const list of Object.values(rawChannels)) {
      for (const bot of list) ids.add(bot.id)
    }
    return ids.size > 0 ? [...ids] : EMPTY_IDS
  }, [rawChannels])
  const liveProfiles = useCanonicalProfilesByUserId(botIds, active && botIds.length > 0)
  const wsStore = active && botIds.length > 0
    ? (registry?.runtime.ws ?? absentBotRuntimeStore)
    : absentBotRuntimeStore
  const botRuntimeById = useSelector(wsStore, (state) => state.botRuntimeById)
  const botRuntimeHydrated = useSelector(wsStore, (state) => state.botRuntimeHydrated)
  const viewerId = registry?.accountId

  return useMemo(() => {
    if (!rawChannels) return EMPTY_SIDEBAR_MAP
    const next: Record<string, ChannelFollowingBot[]> = {}
    for (const [channelId, list] of Object.entries(rawChannels)) {
      next[channelId] = sortFollowingBots(
        list.map((bot) => projectFollowingBotWithCanonicalProfile(
          bot,
          liveProfiles,
          botRuntimeById,
          botRuntimeHydrated,
          viewerId,
        )),
      )
    }
    return next
  }, [botRuntimeById, botRuntimeHydrated, liveProfiles, rawChannels, viewerId])
}

function normalizeFollowingBotsResponse(
  data: SidebarFollowingBotsResponse,
): SidebarFollowingBotsResponse {
  if (data?.channels) {
    const normalized: Record<string, ChannelFollowingBotRelation[]> = {}
    for (const [chId, list] of Object.entries(data.channels)) {
      normalized[chId] = sortFollowingBotRelations(list)
    }
    return { channels: normalized }
  }
  return data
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
    queryFn: async ({ signal }) =>
      normalizeFollowingBotsResponse(
        await webSdk.servers.listFollowingBots<SidebarFollowingBotsResponse>(serverId!, { signal }),
      ),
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
    queryFn: async ({ signal }) =>
      normalizeFollowingBotsResponse(await webSdk.me.getDmFollowingBots<SidebarFollowingBotsResponse>({ signal })),
    enabled: active,
    staleTime: FOLLOWING_BOTS_STALE_MS,
  })
  return useCanonicalSidebarFollowingBots(query.data?.channels, active)
}

function readCachedFollowingRelationsForChannel(
  queryClient: QueryClient,
  channelId: string,
): readonly ChannelFollowingBotRelation[] {
  for (const [, data] of queryClient.getQueriesData<SidebarFollowingBotsResponse>({
    predicate: (query) => Array.isArray(query.queryKey) && isSidebarFollowingBotsKey(query.queryKey),
  })) {
    if (data?.channels?.[channelId]) return data.channels[channelId]!
  }
  return EMPTY_RELATIONS
}

const noopSubscribe = () => () => {}

export function useFollowedWorkingBotsInChannel(channelId: string | null): ReadonlyArray<{ id: string; name: string }> {
  const registry = useOptionalCommunityDbRegistry()
  const queryClient = registry?.queryClient ?? null
  const snapshotRef = useRef<readonly ChannelFollowingBotRelation[]>(EMPTY_RELATIONS)

  const subscribe = useCallback((onStoreChange: () => void) => {
    if (!queryClient || !channelId) return noopSubscribe()
    return queryClient.getQueryCache().subscribe((event) => {
      const key = event?.query?.queryKey
      if (Array.isArray(key) && isSidebarFollowingBotsKey(key)) {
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
  const wsStore = Boolean(channelId) && botIds.length > 0
    ? (registry?.runtime.ws ?? absentBotRuntimeStore)
    : absentBotRuntimeStore
  const botRuntimeById = useSelector(wsStore, (state) => state.botRuntimeById)
  const botRuntimeHydrated = useSelector(wsStore, (state) => state.botRuntimeHydrated)
  const viewerId = registry?.accountId

  return useMemo(() => {
    if (relations.length === 0) return EMPTY_WORKING_BOTS
    const working = relations
      .filter((bot) => {
        const profile = liveProfiles.get(bot.id)
        const ownedHydrated = botRuntimeHydrated && isViewerOwnedBotProfile(profile, viewerId)
        return deriveBotRuntimeState(profile, profile?.presence, botRuntimeById.get(bot.id), ownedHydrated).isWorking
      })
      .map((bot) => ({ id: bot.id, name: liveProfiles.get(bot.id)?.name || bot.name }))
    return working.length > 0 ? working : EMPTY_WORKING_BOTS
  }, [botRuntimeById, botRuntimeHydrated, liveProfiles, relations, viewerId])
}
