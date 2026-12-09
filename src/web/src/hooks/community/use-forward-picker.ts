"use client"

import { useMemo, useSyncExternalStore } from "react"
import { evaluateChannelCapability } from "@alook/shared"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useChannelRefDirectory } from "@/hooks/community/use-channel-ref-directory"
import { useFriends } from "@/hooks/community/use-friends"
import {
  useCanonicalServersById,
  useDmProjection,
  useOptionalCommunityDbRegistry,
  useServerRailStructure,
} from "@/lib/community-db/projections"
import type { GroupDmMemberPreview } from "@/lib/community/models/people"
import {
  getRecentCommunityRoutes,
  recentCommunityRoutesKey,
} from "@/lib/community/navigation/last-community-route"
import {
  readNavigationMemory,
  subscribeNavigationMemory,
} from "@/lib/community/navigation/navigation-memory"
import {
  channelHref,
  dmHref,
  resolveCommunityModulePlan,
} from "@/lib/community/navigation/community-route"

type ForwardTargetKind = "dm" | "group_dm" | "channel" | "thread"

export interface ForwardTarget {
  readonly id: string
  readonly kind: ForwardTargetKind
  readonly label: string
  readonly subtitle?: string
  readonly href: string
  readonly serverId?: string
  readonly serverName?: string
  readonly serverInitial?: string
  readonly serverIcon?: string | null
  readonly categoryId?: string | null
  readonly categoryName?: string
  readonly categoryPosition?: number
  readonly position?: number
  readonly isPrivate?: boolean
  readonly pinnedAt?: string | null
  readonly canWrite: boolean
  readonly readOnlyReason?: string
  readonly userId?: string
  readonly avatar?: string
  readonly memberCount?: number
  readonly memberPreviews?: readonly GroupDmMemberPreview[]
  readonly activityAt: string
  readonly visitedRank?: number
}

export interface ForwardServerOption {
  readonly id: string
  readonly name: string
  readonly initial: string
  readonly icon: string | null
  readonly writableCount: number
}

const MAX_QUICK_PICKS = 6

function emptySnapshot(): string | null {
  return null
}

function normalizeQuery(raw: string): string {
  return raw.trim().toLowerCase()
}

function scoreMatch(target: ForwardTarget, query: string): number {
  const label = target.label.toLowerCase()
  const subtitle = (target.subtitle ?? "").toLowerCase()
  const server = (target.serverName ?? "").toLowerCase()
  if (label === query) return 400
  if (label.startsWith(query)) return 300
  if (label.includes(query)) return 200
  if (subtitle.includes(query) || server.includes(query)) return 100
  return 0
}

export function useForwardPicker({
  open,
  query,
  activeScope,
}: {
  open: boolean
  query: string
  activeScope: "recent" | "dms" | string
}) {
  const currentUser = useCurrentUser()
  const accountId = currentUser.id
  const registry = useOptionalCommunityDbRegistry()
  const rail = useServerRailStructure()
  const railServers = useMemo(() => rail?.servers ?? [], [rail])
  const serversById = useCanonicalServersById()
  const dmsRaw = useDmProjection({ includePresence: false })
  const dms = useMemo(() => dmsRaw ?? [], [dmsRaw])
  const { blocked } = useFriends({ enabled: false })
  const directory = useChannelRefDirectory(open)

  const recentRoutesRaw = useSyncExternalStore(
    subscribeNavigationMemory,
    () => (accountId ? readNavigationMemory(recentCommunityRoutesKey(accountId)) : null),
    emptySnapshot,
  )

  const recentChannelRank = useMemo(() => {
    void recentRoutesRaw
    const routes = accountId ? getRecentCommunityRoutes(accountId) : []
    const ranks = new Map<string, number>()
    routes.forEach((href, index) => {
      const plan = resolveCommunityModulePlan(href)
      if (plan.main.kind === "dm") {
        if (!ranks.has(plan.main.dmId)) ranks.set(plan.main.dmId, index)
      } else if (plan.main.kind === "server-conversation") {
        if (!ranks.has(plan.main.leafId)) ranks.set(plan.main.leafId, index)
      }
    })
    return ranks
  }, [accountId, recentRoutesRaw])

  const blockedUserIds = useMemo(
    () => new Set(blocked.map((entry) => entry.userId ?? entry.id)),
    [blocked],
  )

  const roleByServerId = useMemo(() => {
    const roles = new Map<string, "owner" | "admin" | "member">()
    for (const server of railServers) {
      if (server.role === "owner" || server.role === "admin" || server.role === "member") {
        roles.set(server.id, server.role)
      } else if (server.isOwner) {
        roles.set(server.id, "owner")
      }
    }
    if (registry && accountId) {
      for (const membership of registry.collections.serverMemberships.values()) {
        if (membership.userId !== accountId) continue
        if (membership.role === "owner" || membership.role === "admin" || membership.role === "member") {
          roles.set(membership.serverId, membership.role)
        }
      }
    }
    return roles
  }, [accountId, railServers, registry])

  const dmTargets = useMemo<ForwardTarget[]>(() => {
    return dms
      .filter((dm) => dm.kind === "group_dm" || !blockedUserIds.has(dm.userId))
      .map((dm) => {
        const isGroup = dm.kind === "group_dm"
        return {
          id: dm.id,
          kind: isGroup ? "group_dm" : "dm",
          label: dm.name,
          subtitle: isGroup
            ? `${dm.memberCount ?? dm.memberPreviews?.length ?? 2} members`
            : dm.discriminator
              ? `@${dm.name}#${dm.discriminator}`
              : "Direct Message",
          href: dmHref(dm.id),
          pinnedAt: dm.pinnedAt ?? null,
          canWrite: true,
          userId: dm.userId,
          avatar: dm.avatar,
          memberCount: dm.memberCount,
          memberPreviews: dm.memberPreviews,
          activityAt: dm.activityAt ?? "",
          visitedRank: recentChannelRank.get(dm.id),
        }
      })
  }, [blockedUserIds, dms, recentChannelRank])

  const { channelTargetsByServer, allChannelTargets } = useMemo(() => {
    const byServer = new Map<string, ForwardTarget[]>()
    const all: ForwardTarget[] = []
    if (!registry) return { channelTargetsByServer: byServer, allChannelTargets: all }

    const rawChannels = Array.from(registry.collections.channels.values())
    const seenChannelIds = new Set(rawChannels.map((row) => row.id))
    const categoryById = new Map<string, { name: string; position: number; private?: boolean | null }>()
    for (const category of registry.collections.categories.values()) {
      categoryById.set(category.id, category)
    }
    const channelById = new Map(rawChannels.map((row) => [row.id, row]))

    for (const dirServer of directory.directory) {
      for (const dirChannel of dirServer.channels) {
        if (dirChannel.type === "forum") continue
        if (seenChannelIds.has(dirChannel.id)) continue
        seenChannelIds.add(dirChannel.id)
        const server = serversById.get(dirServer.id)
        const railServer = railServers.find((entry) => entry.id === dirServer.id)
        const serverName = server?.name ?? railServer?.name ?? dirServer.name
        const serverInitial = railServer?.initial ?? serverName.slice(0, 1).toUpperCase()
        const serverIcon = server?.icon ?? railServer?.icon ?? null
        const target: ForwardTarget = {
          id: dirChannel.id,
          kind: "channel",
          label: dirChannel.name,
          subtitle: serverName,
          href: channelHref(dirServer.id, dirChannel.id),
          serverId: dirServer.id,
          serverName,
          serverInitial,
          serverIcon,
          isPrivate: false,
          canWrite: true,
          activityAt: "",
          visitedRank: recentChannelRank.get(dirChannel.id),
        }
        all.push(target)
        const list = byServer.get(dirServer.id) ?? []
        list.push(target)
        byServer.set(dirServer.id, list)
      }
    }

    for (const row of rawChannels) {
      if (!row.serverId) continue
      if (row.type === "forum") continue
      if (row.type !== "text" && row.type !== "thread") continue
      if (row.archived) continue

      const server = serversById.get(row.serverId)
      const railServer = railServers.find((entry) => entry.id === row.serverId)
      const serverName = server?.name ?? railServer?.name ?? "Server"
      const serverInitial = railServer?.initial ?? serverName.slice(0, 1).toUpperCase()
      const serverIcon = server?.icon ?? railServer?.icon ?? null
      const parentChannel = row.parentChannelId ? channelById.get(row.parentChannelId) : undefined
      if (parentChannel?.archived) continue

      const anchorCategoryId = parentChannel?.categoryId ?? row.categoryId
      const category = anchorCategoryId ? categoryById.get(anchorCategoryId) : undefined
      const isPrivate = Boolean(category?.private)

      const role = roleByServerId.get(row.serverId) ?? (server?.isOwner ? "owner" : "member")
      const postingPolicy = row.type === "thread"
        ? (parentChannel?.postingPolicy ?? row.postingPolicy ?? "everyone")
        : (row.postingPolicy ?? "everyone")
      const capability = row.type === "thread" ? "channel.reply_thread" : "channel.post"
      const allowed = evaluateChannelCapability(
        { userId: accountId, role, isBot: false },
        capability,
        {
          isPrivate,
          isCreator: row.creatorId === accountId || parentChannel?.creatorId === accountId,
          isChannelMember: true,
          postingPolicy,
        },
      )

      const target: ForwardTarget = {
        id: row.id,
        kind: row.type === "thread" ? "thread" : "channel",
        label: row.name ?? "channel",
        subtitle: row.type === "thread" && parentChannel?.name
          ? `${serverName} · #${parentChannel.name}`
          : serverName,
        href: channelHref(row.serverId, row.id),
        serverId: row.serverId,
        serverName,
        serverInitial,
        serverIcon,
        categoryId: anchorCategoryId ?? null,
        categoryName: category?.name,
        categoryPosition: category?.position,
        position: row.position,
        isPrivate,
        canWrite: allowed,
        readOnlyReason: allowed ? undefined : "Read-only",
        activityAt: row.lastMessageAt ?? row.createdAt ?? "",
        visitedRank: recentChannelRank.get(row.id),
      }
      all.push(target)
      const list = byServer.get(row.serverId) ?? []
      list.push(target)
      byServer.set(row.serverId, list)
    }

    for (const [serverId, list] of byServer) {
      list.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "channel" ? -1 : 1
        const aCatPos = a.categoryPosition ?? Number.MAX_SAFE_INTEGER
        const bCatPos = b.categoryPosition ?? Number.MAX_SAFE_INTEGER
        if (aCatPos !== bCatPos) return aCatPos - bCatPos
        const aPos = a.position ?? Number.MAX_SAFE_INTEGER
        const bPos = b.position ?? Number.MAX_SAFE_INTEGER
        if (aPos !== bPos) return aPos - bPos
        return a.label.localeCompare(b.label)
      })
      byServer.set(serverId, list)
    }

    return { channelTargetsByServer: byServer, allChannelTargets: all }
  }, [accountId, directory.directory, railServers, recentChannelRank, registry, roleByServerId, serversById])

  const servers = useMemo<ForwardServerOption[]>(() => {
    return railServers.map((server) => {
      const channels = channelTargetsByServer.get(server.id) ?? []
      return {
        id: server.id,
        name: server.name,
        initial: server.initial,
        icon: server.icon ?? null,
        writableCount: channels.filter((channel) => channel.canWrite).length,
      }
    })
  }, [channelTargetsByServer, railServers])

  const quickPickTargets = useMemo<ForwardTarget[]>(() => {
    const writableAll = [...dmTargets, ...allChannelTargets].filter((target) => target.canWrite)
    const visited = writableAll
      .filter((target) => target.visitedRank !== undefined)
      .sort((a, b) => (a.visitedRank ?? 999) - (b.visitedRank ?? 999))
    const selected: ForwardTarget[] = []
    const seen = new Set<string>()
    for (const item of visited) {
      if (selected.length >= MAX_QUICK_PICKS) break
      seen.add(item.id)
      selected.push(item)
    }
    if (selected.length < MAX_QUICK_PICKS) {
      const fallback = writableAll
        .filter((item) => !seen.has(item.id))
        .sort((a, b) => {
          const aPinned = Boolean(a.pinnedAt)
          const bPinned = Boolean(b.pinnedAt)
          if (aPinned !== bPinned) return aPinned ? -1 : 1
          return b.activityAt.localeCompare(a.activityAt) || a.label.localeCompare(b.label)
        })
      for (const item of fallback) {
        if (selected.length >= MAX_QUICK_PICKS) break
        seen.add(item.id)
        selected.push(item)
      }
    }
    return selected
  }, [allChannelTargets, dmTargets])

  const normalizedQuery = normalizeQuery(query)

  const searchResults = useMemo<ForwardTarget[]>(() => {
    if (!normalizedQuery) return []
    const scored = [...dmTargets, ...allChannelTargets]
      .map((target) => ({ target, score: scoreMatch(target, normalizedQuery) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => {
        if (a.target.canWrite !== b.target.canWrite) return a.target.canWrite ? -1 : 1
        if (b.score !== a.score) return b.score - a.score
        const aVisited = a.target.visitedRank ?? 999
        const bVisited = b.target.visitedRank ?? 999
        if (aVisited !== bVisited) return aVisited - bVisited
        return b.target.activityAt.localeCompare(a.target.activityAt)
      })
    return scored.map((entry) => entry.target)
  }, [allChannelTargets, dmTargets, normalizedQuery])

  const isServerScope = activeScope !== "dms" && activeScope !== "recent"
  const activeServer = isServerScope
    ? servers.find((server) => server.id === activeScope)
    : undefined

  const activeChannels = isServerScope
    ? (channelTargetsByServer.get(activeScope) ?? [])
    : []

  return {
    loading: directory.isLoading && allChannelTargets.length === 0,
    quickPickTargets,
    dmTargets,
    servers,
    activeServer,
    activeChannels,
    searchResults,
    isSearching: normalizedQuery.length > 0,
  }
}
