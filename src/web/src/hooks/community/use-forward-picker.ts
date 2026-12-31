"use client"

import * as m from "#paraglide/messages"
import { useMemo, useSyncExternalStore } from "react"
import { evaluateChannelCapability } from "@alook/shared"
import { FORUM_ARCHIVE_TAG } from "@alook/shared/constants/community"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useChannelRefDirectory } from "@/hooks/community/use-channel-ref-directory"
import {
  useForumSidebarThreads,
  type ForumSidebarThread,
} from "@/hooks/community/use-forum-sidebar-threads"
import { useFriends } from "@/hooks/community/use-friends"
import { useServer } from "@/hooks/community/use-servers"
import {
  useCanonicalServersById,
  useDmProjection,
  useOptionalCommunityDbRegistry,
  useServerRailStructure,
} from "@/lib/community-db/projections"
import { resolveSidebarThreadTitle } from "@/lib/community/channels/forum-sidebar"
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
  readonly parentChannelId?: string | null
  readonly parentChannelName?: string
  readonly parentChannelType?: "text" | "forum"
  readonly canWrite: boolean
  readonly readOnlyReason?: string
  readonly userId?: string
  readonly avatar?: string
  readonly memberCount?: number
  readonly memberPreviews?: readonly GroupDmMemberPreview[]
  readonly activityAt: string
  readonly visitedRank?: number
}

interface ForwardChannelNode {
  readonly id: string
  readonly kind: "channel" | "forum"
  readonly label: string
  readonly target: ForwardTarget | null
  readonly threads: readonly ForwardTarget[]
}

export interface ForwardChannelCategoryGroup {
  readonly key: string
  readonly name: string | null
  readonly isPrivate: boolean
  readonly channels: readonly ForwardChannelNode[]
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
  const parent = (target.parentChannelName ?? "").toLowerCase()
  if (label === query) return 400
  if (label.startsWith(query)) return 300
  if (label.includes(query)) return 200
  if (parent.includes(query) || subtitle.includes(query) || server.includes(query)) return 100
  return 0
}

function compareNestedThreads(a: ForwardTarget, b: ForwardTarget): number {
  const aPinned = a.pinnedAt ?? null
  const bPinned = b.pinnedAt ?? null
  if (aPinned !== null && bPinned !== null) {
    return bPinned.localeCompare(aPinned) || a.label.localeCompare(b.label)
  }
  if (aPinned !== null) return -1
  if (bPinned !== null) return 1
  return b.activityAt.localeCompare(a.activityAt) || a.label.localeCompare(b.label)
}

export function buildForwardChannelGroups(
  targets: readonly ForwardTarget[],
): ForwardChannelCategoryGroup[] {
  const channels = targets.filter((item) => item.kind === "channel")
  const threads = targets.filter((item) => item.kind === "thread")

  const threadsByParent = new Map<string, ForwardTarget[]>()
  for (const thread of threads) {
    if (!thread.parentChannelId) continue
    const list = threadsByParent.get(thread.parentChannelId) ?? []
    list.push(thread)
    threadsByParent.set(thread.parentChannelId, list)
  }
  for (const list of threadsByParent.values()) {
    list.sort(compareNestedThreads)
  }

  interface MutableGroup {
    key: string
    name: string | null
    isPrivate: boolean
    position: number
    nodes: Array<{ position: number; node: ForwardChannelNode }>
  }

  const groups = new Map<string, MutableGroup>()
  const ensureGroup = (item: Pick<ForwardTarget, "categoryId" | "categoryName" | "categoryPosition" | "isPrivate">) => {
    const hasCategory = Boolean(item.categoryName)
    const key = hasCategory ? (item.categoryId ?? `cat:${item.categoryName}`) : "__uncategorized__"
    const existing = groups.get(key)
    if (existing) return existing
    const created: MutableGroup = {
      key,
      name: hasCategory ? (item.categoryName ?? null) : null,
      isPrivate: hasCategory ? Boolean(item.isPrivate) : false,
      position: hasCategory ? (item.categoryPosition ?? Number.MAX_SAFE_INTEGER) : -1,
      nodes: [],
    }
    groups.set(key, created)
    return created
  }

  const attachedParentIds = new Set<string>()
  for (const ch of channels) {
    const group = ensureGroup(ch)
    attachedParentIds.add(ch.id)
    group.nodes.push({
      position: ch.position ?? Number.MAX_SAFE_INTEGER,
      node: {
        id: ch.id,
        kind: "channel",
        label: ch.label,
        target: ch,
        threads: threadsByParent.get(ch.id) ?? [],
      },
    })
  }

  for (const [parentId, parentThreads] of threadsByParent) {
    if (attachedParentIds.has(parentId) || parentThreads.length === 0) continue
    const sample = parentThreads[0]!
    if (sample.parentChannelType !== "forum" || !sample.parentChannelName) continue
    const group = ensureGroup(sample)
    group.nodes.push({
      position: sample.position ?? Number.MAX_SAFE_INTEGER,
      node: {
        id: parentId,
        kind: "forum",
        label: sample.parentChannelName,
        target: null,
        threads: parentThreads,
      },
    })
  }

  return [...groups.values()]
    .sort((a, b) => {
      if (a.name === null && b.name !== null) return -1
      if (a.name !== null && b.name === null) return 1
      if (a.position !== b.position) return a.position - b.position
      return (a.name ?? "").localeCompare(b.name ?? "")
    })
    .map((group) => ({
      key: group.key,
      name: group.name,
      isPrivate: group.isPrivate,
      channels: group.nodes
        .sort((a, b) => a.position - b.position || a.node.label.localeCompare(b.node.label))
        .map((entry) => entry.node),
    }))
    .filter((group) => group.channels.length > 0)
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

  const isServerScope = activeScope !== "dms" && activeScope !== "recent"
  const activeServerId = open && isServerScope ? activeScope : null
  const activeServerQuery = useServer(activeServerId)
  const activeServerDetail = activeServerQuery.server
  const forumSidebar = useForumSidebarThreads(
    activeServerId ?? "",
    null,
    Boolean(activeServerId && activeServerDetail?.categories),
  )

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
            ? m.community_social_invite_member_count_many({
              count: String(dm.memberCount ?? dm.memberPreviews?.length ?? 2),
            })
            : dm.discriminator
              ? `@${dm.name}#${dm.discriminator}`
              : m.community_shell_tabs_direct_message(),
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

  const { topLevelChannelsByServer, allSearchableChannelTargets } = useMemo(() => {
    const topByServer = new Map<string, ForwardTarget[]>()
    const allSearchable: ForwardTarget[] = []
    if (!registry) {
      return {
        topLevelChannelsByServer: topByServer,
        allSearchableChannelTargets: allSearchable,
      }
    }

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
        allSearchable.push(target)
        const list = topByServer.get(dirServer.id) ?? []
        list.push(target)
        topByServer.set(dirServer.id, list)
      }
    }

    for (const row of rawChannels) {
      if (!row.serverId) continue
      if (row.pending || row.archived) continue
      if (row.type === "forum") continue
      if (row.type !== "text" && row.type !== "thread") continue
      if (row.type === "thread" && row.tags.includes(FORUM_ARCHIVE_TAG)) continue

      const server = serversById.get(row.serverId)
      const railServer = railServers.find((entry) => entry.id === row.serverId)
      const serverName = server?.name ?? railServer?.name ?? m.tools_mcp_server_trigger()
      const serverInitial = railServer?.initial ?? serverName.slice(0, 1).toUpperCase()
      const serverIcon = server?.icon ?? railServer?.icon ?? null
      const parentChannel = row.parentChannelId ? channelById.get(row.parentChannelId) : undefined
      if (row.type === "thread" && (!parentChannel || parentChannel.archived)) continue

      const opener = row.type === "thread" && row.parentMessageId
        ? registry.collections.messages.get(row.parentMessageId)
        : undefined
      const label = row.type === "thread"
        ? resolveSidebarThreadTitle(parentChannel?.type, row.name, opener?.content, "")
        : (row.name ?? "")
      if (!label) continue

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
        label,
        subtitle: row.type === "thread" && parentChannel?.name
          ? `${serverName} · /${parentChannel.name}`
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
        pinnedAt: row.pinnedAt ?? null,
        parentChannelId: row.type === "thread" ? (row.parentChannelId ?? null) : null,
        parentChannelName: row.type === "thread" ? (parentChannel?.name ?? undefined) : undefined,
        parentChannelType: row.type === "thread" && parentChannel
          ? (parentChannel.type === "forum" ? "forum" : "text")
          : undefined,
        canWrite: allowed,
        readOnlyReason: allowed ? undefined : m.community_members_perm_read_only(),
        activityAt: row.lastMessageAt ?? row.createdAt ?? "",
        visitedRank: recentChannelRank.get(row.id),
      }
      allSearchable.push(target)
      if (row.type === "text") {
        const list = topByServer.get(row.serverId) ?? []
        list.push(target)
        topByServer.set(row.serverId, list)
      }
    }

    return {
      topLevelChannelsByServer: topByServer,
      allSearchableChannelTargets: allSearchable,
    }
  }, [accountId, directory.directory, railServers, recentChannelRank, registry, roleByServerId, serversById])

  const activeChannelGroups = useMemo<ForwardChannelCategoryGroup[]>(() => {
    if (!activeServerId) return []

    const server = serversById.get(activeServerId)
    const railServer = railServers.find((entry) => entry.id === activeServerId)
    const serverName = activeServerDetail?.name ?? server?.name ?? railServer?.name ?? m.tools_mcp_server_trigger()
    const serverInitial = railServer?.initial ?? serverName.slice(0, 1).toUpperCase()
    const serverIcon = activeServerDetail?.icon ?? server?.icon ?? railServer?.icon ?? null
    const role = roleByServerId.get(activeServerId) ?? (server?.isOwner ? "owner" : "member")

    if (!activeServerDetail) {
      if (activeServerQuery.isError) {
        return buildForwardChannelGroups(topLevelChannelsByServer.get(activeServerId) ?? [])
      }
      return []
    }

    const sidebarThreadsByParent = new Map<string, ForumSidebarThread[]>()
    for (const thread of forumSidebar.threads) {
      const list = sidebarThreadsByParent.get(thread.parentChannelId) ?? []
      list.push(thread)
      sidebarThreadsByParent.set(thread.parentChannelId, list)
    }

    const orderedCategories = [
      ...activeServerDetail.categories.filter((category) => category.name === ""),
      ...activeServerDetail.categories.filter((category) => category.name !== ""),
    ]

    const groups: ForwardChannelCategoryGroup[] = []
    for (const [catIndex, category] of orderedCategories.entries()) {
      const isUncategorized = category.name === ""
      const isPrivate = !isUncategorized && Boolean(category.private)
      const nodes: ForwardChannelNode[] = []

      for (const [channelIndex, channel] of category.channels.entries()) {
        if (channel.pending) continue
        const parentType: "text" | "forum" = channel.type === "forum" ? "forum" : "text"
        const rawSidebarThreads = sidebarThreadsByParent.get(channel.id) ?? []

        const nestedThreads: ForwardTarget[] = rawSidebarThreads.map((thread) => {
          const cachedRow = registry?.collections.channels.get(thread.id)
          const postingPolicy = channel.postingPolicy ?? cachedRow?.postingPolicy ?? "everyone"
          const allowed = evaluateChannelCapability(
            { userId: accountId, role, isBot: false },
            "channel.reply_thread",
            {
              isPrivate,
              isCreator: cachedRow?.creatorId === accountId || channel.creatorId === accountId,
              isChannelMember: true,
              postingPolicy,
            },
          )
          return {
            id: thread.id,
            kind: "thread",
            label: thread.title,
            subtitle: `${serverName} · /${channel.name}`,
            href: channelHref(activeServerId, thread.id),
            serverId: activeServerId,
            serverName,
            serverInitial,
            serverIcon,
            categoryId: isUncategorized ? null : category.id,
            categoryName: isUncategorized ? undefined : category.name,
            categoryPosition: isUncategorized ? undefined : catIndex,
            position: channelIndex,
            isPrivate,
            pinnedAt: thread.pinnedAt ?? null,
            parentChannelId: channel.id,
            parentChannelName: channel.name,
            parentChannelType: parentType,
            canWrite: allowed,
            readOnlyReason: allowed ? undefined : m.community_members_perm_read_only(),
            activityAt: thread.activityAt,
            visitedRank: recentChannelRank.get(thread.id),
          }
        })

        if (parentType === "forum") {
          if (nestedThreads.length === 0) continue
          nodes.push({
            id: channel.id,
            kind: "forum",
            label: channel.name,
            target: null,
            threads: nestedThreads,
          })
          continue
        }

        const cachedChannel = registry?.collections.channels.get(channel.id)
        const postingPolicy = channel.postingPolicy ?? cachedChannel?.postingPolicy ?? "everyone"
        const allowed = evaluateChannelCapability(
          { userId: accountId, role, isBot: false },
          "channel.post",
          {
            isPrivate,
            isCreator: channel.creatorId === accountId || cachedChannel?.creatorId === accountId,
            isChannelMember: true,
            postingPolicy,
          },
        )
        const channelTarget: ForwardTarget = {
          id: channel.id,
          kind: "channel",
          label: channel.name,
          subtitle: serverName,
          href: channelHref(activeServerId, channel.id),
          serverId: activeServerId,
          serverName,
          serverInitial,
          serverIcon,
          categoryId: isUncategorized ? null : category.id,
          categoryName: isUncategorized ? undefined : category.name,
          categoryPosition: isUncategorized ? undefined : catIndex,
          position: channelIndex,
          isPrivate,
          canWrite: allowed,
          readOnlyReason: allowed ? undefined : m.community_members_perm_read_only(),
          activityAt: cachedChannel?.lastMessageAt ?? cachedChannel?.createdAt ?? "",
          visitedRank: recentChannelRank.get(channel.id),
        }
        nodes.push({
          id: channel.id,
          kind: "channel",
          label: channel.name,
          target: channelTarget,
          threads: nestedThreads,
        })
      }

      if (nodes.length > 0) {
        groups.push({
          key: isUncategorized ? "__uncategorized__" : category.id,
          name: isUncategorized ? null : category.name,
          isPrivate,
          channels: nodes,
        })
      }
    }

    return groups
  }, [
    accountId,
    activeServerDetail,
    activeServerId,
    activeServerQuery.isError,
    forumSidebar.threads,
    railServers,
    recentChannelRank,
    registry,
    roleByServerId,
    serversById,
    topLevelChannelsByServer,
  ])

  const activeChannels = useMemo<ForwardTarget[]>(() => {
    const flattened: ForwardTarget[] = []
    for (const group of activeChannelGroups) {
      for (const node of group.channels) {
        if (node.target) flattened.push(node.target)
        for (const thread of node.threads) flattened.push(thread)
      }
    }
    return flattened
  }, [activeChannelGroups])

  const servers = useMemo<ForwardServerOption[]>(() => {
    return railServers.map((server) => {
      const channels = topLevelChannelsByServer.get(server.id) ?? []
      return {
        id: server.id,
        name: server.name,
        initial: server.initial,
        icon: server.icon ?? null,
        writableCount: channels.filter((channel) => channel.canWrite).length,
      }
    })
  }, [railServers, topLevelChannelsByServer])

  const searchableChannelTargets = useMemo<ForwardTarget[]>(() => {
    if (activeChannels.length === 0) return allSearchableChannelTargets
    const byId = new Map<string, ForwardTarget>()
    for (const target of allSearchableChannelTargets) byId.set(target.id, target)
    for (const target of activeChannels) byId.set(target.id, target)
    return [...byId.values()]
  }, [activeChannels, allSearchableChannelTargets])

  const quickPickTargets = useMemo<ForwardTarget[]>(() => {
    const writableAll = [...dmTargets, ...searchableChannelTargets].filter((target) => target.canWrite)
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
        .filter((item) => !seen.has(item.id) && (item.kind !== "thread" || Boolean(item.pinnedAt)))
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
  }, [dmTargets, searchableChannelTargets])

  const normalizedQuery = normalizeQuery(query)

  const searchResults = useMemo<ForwardTarget[]>(() => {
    if (!normalizedQuery) return []
    const scored = [...dmTargets, ...searchableChannelTargets]
      .map((target) => ({ target, score: scoreMatch(target, normalizedQuery) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => {
        if (a.target.canWrite !== b.target.canWrite) return a.target.canWrite ? -1 : 1
        if (b.score !== a.score) return b.score - a.score
        const aPinned = Boolean(a.target.pinnedAt)
        const bPinned = Boolean(b.target.pinnedAt)
        if (aPinned !== bPinned) return aPinned ? -1 : 1
        const aVisited = a.target.visitedRank ?? 999
        const bVisited = b.target.visitedRank ?? 999
        if (aVisited !== bVisited) return aVisited - bVisited
        return b.target.activityAt.localeCompare(a.target.activityAt)
      })
    return scored.map((entry) => entry.target)
  }, [dmTargets, normalizedQuery, searchableChannelTargets])

  const activeServer = isServerScope
    ? servers.find((server) => server.id === activeScope)
    : undefined

  const loading = Boolean(
    activeServerId
    && !activeServerDetail
    && !activeServerQuery.isError
    && (activeServerQuery.isPending || activeServerQuery.isFetching || directory.isLoading),
  )

  return {
    loading,
    quickPickTargets,
    dmTargets,
    servers,
    activeServer,
    activeChannels,
    activeChannelGroups,
    searchResults,
    isSearching: normalizedQuery.length > 0,
  }
}
