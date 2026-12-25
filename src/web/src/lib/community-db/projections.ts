"use client"

import type { CommunityResourceProfile } from "@alook/shared"

import { getServerDirectoryWindow, readServerDirectoryWindow, serverDirectoryWindowComplete } from "@/lib/community/channels/server-directory-window"
import { communityKeys } from "@/lib/query-keys"
import { useQueryClient } from "@tanstack/react-query"
import { forumSidebarWindowComplete, type ForumSidebarWindow } from "@/lib/community/forum-sidebar-window"

import { createContext, createElement, useContext, useEffect, useMemo, useCallback, useSyncExternalStore, type Context, type ReactNode } from "react"
import { ApplicationOwnerProvider, createApplicationOwner } from "@/lib/application-owner"
import { DbProvider, and, eq, inArray, isNull, useLiveQuery } from "@tanstack/react-db"
import { createStore, useSelector } from "@tanstack/react-store"
import { CommunityRuntimeProvider } from "@/stores/community/runtime"
import { serverRailTopOrder, sortServerRailRows, notifLevelDisplay } from "@alook/shared"
import { applyLiveBotRuntimeToProfile } from "@/lib/community/bots/bot-activity-status"
import { projectForumSidebarStructure, applyForumSidebarAttention, projectCommunityAttention, projectDmAttention, supportsSidebarThreads } from "@/lib/community/channels/forum-sidebar"
import { avatarInitial } from "@/lib/community/media/avatar"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { formatGroupDmDisplayName, type CommunityProfile, type DM, type GroupDmMemberPreview } from "@/lib/community/models/people"
import { sortDmsByActivity } from "@/lib/community/channels/dm-order"
import type { Category, CommunityFolder, NavigationServer } from "@/lib/community/models/navigation"
import type { Msg } from "@/lib/community/models/message"
import { presentCanonicalMessage } from "@/lib/community/messages/message-wire"
import type { CommunityMessageResource } from "@alook/shared"
import type { ChannelRefDirectory } from "@/lib/community/messages/channel-ref"
import type { CommunityDbRegistry } from "./collections"
import { communityCollectionQuery, type CollectionWhere } from "./queries"
import { useJoinedMessageSubscription } from "./message-join-hub"
import { useStructuralChannelRefRows, useStructuralRouteChannel, useStructuralServerChannels } from "./channel-structural-projection"
import { useCommunityPreviewProfiles } from "@/stores/community/profile-preview"

import type {
  CommunityCollectionName,
  CommunityCollectionRows,
  AttentionItemRow,
  AttentionScopeRow,
  ChannelRow,
  FolderItemRow,
  MessageRow,
  ServerRow,
} from "./schema"

const projectedCanonicalMessageCache = new WeakMap<MessageRow, WeakMap<ChannelRow, CommunityMessageResource>>()

function projectedCanonicalMessage(message: MessageRow, child?: ChannelRow): CommunityMessageResource {
  if (!child) return message
  let byChild = projectedCanonicalMessageCache.get(message)
  const cached = byChild?.get(child)
  if (cached) return cached
  const fallbackThread = message.thread?.id === child.id ? message.thread : undefined
  const pinnedAt = child.pinnedAt !== undefined ? child.pinnedAt : fallbackThread?.pinnedAt
  const projected: CommunityMessageResource = {
    ...message,
    thread: {
      id: child.id,
      name: child.name ?? fallbackThread?.name ?? "",
      messageCount: child.messageCount ?? fallbackThread?.messageCount ?? 0,
      lastReplyAt: child.lastMessageAt ?? fallbackThread?.lastReplyAt ?? undefined,
      tags: child.tags ?? fallbackThread?.tags,
      firstMessageId: child.firstMessageId ?? fallbackThread?.firstMessageId,
      ...(fallbackThread?.participants !== undefined ? { participants: fallbackThread.participants } : {}),
      participantCount: child.participantCount ?? fallbackThread?.participantCount,
      ...(pinnedAt !== undefined ? { pinnedAt } : {}),
    },
  }
  if (!byChild) {
    byChild = new WeakMap()
    projectedCanonicalMessageCache.set(message, byChild)
  }
  byChild.set(child, projected)
  return projected
}

function projectedMessage(message: MessageRow, child?: ChannelRow, reply?: MessageRow): Msg {
  return presentCanonicalMessage(projectedCanonicalMessage(message, child), reply?.channelId === message.channelId ? reply : undefined)
}

let communityDbContext: Context<CommunityDbRegistry | null> | null = null

function getCommunityDbContext() {
  communityDbContext ??= createContext<CommunityDbRegistry | null>(null)
  return communityDbContext
}

export function useOptionalCommunityDbRegistry() {
  return useContext(getCommunityDbContext())
}


const absentPresence = createStore({ presenceByUserId: new Map<string, "online" | "offline">(), botActivityById: new Map<string, { statusEmoji: string | null; statusText: string | null } | null>() })

export function CommunityDbProvider({
  registry,
  children,
}: {
  registry: CommunityDbRegistry
  children?: ReactNode
}) {
  const application = useMemo(() => {
    const owner = createApplicationOwner(registry.accountId ?? "__guest__", registry.queryClient, registry.assertOnlineAccount)
    owner.lifecycle = registry.runtime.lifecycle
    owner.bindAuthentication(() => registry.sessionViewer(), () => registry.retireDisk())
    return owner
  }, [registry])
  return createElement(
    ApplicationOwnerProvider, { owner: application },
    createElement(DbProvider, { client: registry.dbClient },
      createElement(getCommunityDbContext().Provider, { value: registry },
        createElement(CommunityRuntimeProvider, { value: { runtime: registry.runtime } }, children))),
  )
}

function useProjectionRecovery(registry: CommunityDbRegistry | null, result: {
  isLoadingError: boolean
  health: ReturnType<typeof useLiveQuery>["health"]
  collection?: { reload: () => Promise<void> }
}) {
  const recover = result.isLoadingError && !!result.health?.sources.length && result.health.sources.every(source => source.status === "ready" && !source.hasErrors)
  useEffect(() => {
    if (recover && registry?.runtime.lifecycle.get().active) void result.collection?.reload().catch(() => undefined)
  }, [recover, registry, result.collection])
}

function useCollectionQuery<N extends CommunityCollectionName>(
  name: N,
  where?: CollectionWhere<N>,
  enabled = true,
  filterKey?: readonly unknown[],
) {
  const registry = useOptionalCommunityDbRegistry()
  const result = useLiveQuery(communityCollectionQuery(registry, name, where, enabled, filterKey))
  useProjectionRecovery(registry, result)
  return { ...result, registry, isError: result.isLoadingError || result.isCrashed || result.isSyncError, data: result.data as CommunityCollectionRows[N][] | undefined }
}

function useCollectionRows<N extends CommunityCollectionName>(
  name: N,
  where?: CollectionWhere<N>,
  filterKey?: readonly unknown[],
) {
  const { data } = useCollectionQuery(name, where, true, filterKey)
  return data
}

const EMPTY_ATTENTION_SCOPES: readonly AttentionScopeRow[] = Object.freeze([])
const EMPTY_CHANNELS: readonly ChannelRow[] = Object.freeze([])
function useStableIds(ids?: readonly string[]): readonly string[] | undefined {
  const key = ids === undefined ? undefined : ids.join("\0")
  return useMemo(() => {
    if (key === undefined) return undefined
    if (key === "") return []
    const seen = new Set<string>()
    const result: string[] = []
    for (const id of key.split("\0")) {
      if (!seen.has(id)) {
        seen.add(id)
        result.push(id)
      }
    }
    return result
  }, [key])
}

function useServerRows(serverId?: string) {
  return useCollectionRows(
    "servers",
    ({ row }) => serverId === undefined ? eq(1, 1) : eq(row.id, serverId),
    ["by-id", serverId ?? "__all__"],
  )
}
function useViewerServerMembershipRows(viewerId: string | null | undefined) {
  return useCollectionQuery(
    "serverMemberships",
    ({ row }) => and(eq(row.viewer, true), eq(row.userId, viewerId ?? "")),
    !!viewerId,
    ["viewer", viewerId ?? ""],
  ).data
}
function useFolderRows() { return useCollectionRows("folders") }
function useFolderItemRows() { return useCollectionRows("folderItems") }
function useNotificationSettingRows() { return useCollectionRows("notificationSettings") }
function useChannelMembershipRows(channelIds?: readonly string[]) {
  const stableIds = useStableIds(channelIds)
  return useCollectionRows(
    "channelMemberships",
    ({ row }) => stableIds === undefined ? eq(1, 1) : inArray(row.channelId, [...stableIds]),
    ["by-channels", stableIds === undefined ? "__all__" : stableIds.join("\0")],
  )
}

export function useServerRailStructure() {
  const registry = useOptionalCommunityDbRegistry()
  const servers = useServerRows()
  const serverMemberships = useViewerServerMembershipRows(registry?.accountId)
  const serverRail = useCollectionRows("serverRail")
  const folders = useFolderRows()
  const folderItems = useFolderItemRows()
  const viewerId = registry?.accountId
  const viewerMembershipsKey = serverMemberships === undefined
    ? undefined
    : serverMemberships
      .filter((membership) => membership.viewer && membership.userId === viewerId)
      .map((membership) => `${membership.serverId}:${membership.role ?? ""}`)
      .sort()
      .join("\0")
  return useMemo(() => {
    if (!registry || !servers || viewerMembershipsKey === undefined) return undefined
    const roleByServer = new Map<string, NavigationServer["role"]>()
    if (viewerMembershipsKey !== "") {
      for (const entry of viewerMembershipsKey.split("\0")) {
        const sep = entry.indexOf(":")
        const serverId = sep === -1 ? entry : entry.slice(0, sep)
        const role = sep === -1 ? "" : entry.slice(sep + 1)
        roleByServer.set(
          serverId,
          role === "owner" || role === "admin" || role === "member" ? role : undefined,
        )
      }
    }
    const sortedServers: NavigationServer[] = servers
      .map((server, fallbackPosition) => ({ server, fallbackPosition }))
      .sort((left, right) => (
        (left.server.position ?? left.fallbackPosition)
        - (right.server.position ?? right.fallbackPosition)
      ))
      .filter(({ server }) => roleByServer.has(server.id))
      .map(({ server }) => {
        const role = roleByServer.get(server.id)
        return {
          id: server.id,
          name: server.name,
          discriminator: server.discriminator,
          description: server.description,
          ownerId: server.ownerId,
          initial: avatarInitial(server.name),
          active: false,
          unread: false,
          mentions: 0,
          official: server.official,
          isOwner: role !== undefined ? role === "owner" : server.isOwner,
          ...(role !== undefined ? { role } : {}),
          icon: server.icon,
          ...(server.invitePolicy !== undefined ? { invitePolicy: server.invitePolicy } : {}),
          ...(server.privateChannelCreatePolicy !== undefined ? { privateChannelCreatePolicy: server.privateChannelCreatePolicy } : {}),
          ...(server.defaultNotificationLevel !== undefined ? { defaultNotificationLevel: server.defaultNotificationLevel } : {}),
          ...(server.theme !== undefined ? { theme: server.theme } : {}),
        }
      })
    const byServer = new Map(sortedServers.map((server) => [server.id, server]))
    const itemsByFolder = new Map<string, FolderItemRow[]>()
    for (const item of folderItems ?? []) {
      const items = itemsByFolder.get(item.folderId) ?? []
      items.push(item)
      itemsByFolder.set(item.folderId, items)
    }
    const projectedFolders: CommunityFolder[] = (folders ?? [])
      .map((folder) => ({
        id: folder.id,
        name: folder.name,
        servers: (itemsByFolder.get(folder.id) ?? [])
          .slice()
          .sort((a, b) => a.position - b.position)
          .flatMap((item) => {
            const server = byServer.get(item.serverId)
            return server ? [{
              id: server.id,
              name: server.name,
              initial: server.initial,
              icon: server.icon,
            }] : []
          }),
      }))
    const state = {
      serverIds: sortedServers.map((server) => server.id),
      folderIds: projectedFolders.map((folder) => folder.id),
      folders: Object.fromEntries(projectedFolders.map((folder) => [folder.id, { id: folder.id, name: folder.name, serverIds: folder.servers.map((server) => server.id) }])),
      topOrder: serverRail?.find((row) => row.id === "account")?.entries,
    }
    const topOrder = serverRailTopOrder(state)
    const byFolder = new Map(projectedFolders.map((folder) => [folder.id, folder]))
    return { servers: sortServerRailRows(state, sortedServers), folders: topOrder.flatMap((entry) => entry.kind === "folder" ? [byFolder.get(entry.id)!] : []), topOrder }
  }, [registry, servers, viewerMembershipsKey, folders, folderItems, serverRail])
}

export function useServerRailProjection() {
  const structure = useServerRailStructure()
  const attention = useAttentionScopes()
  return useMemo(() => {
    if (!structure) return undefined
    const projected = projectCommunityAttention(attention)
    const servers = structure.servers.map(server => {
      const summary = projected.servers.get(server.id)
      const unread = summary?.unread ?? false, mentions = summary?.mentions ?? 0
      return unread === server.unread && mentions === server.mentions ? server : { ...server, unread, mentions }
    })
    return servers.every((server, index) => server === structure.servers[index]) ? structure : { ...structure, servers }
  }, [structure, attention])
}

export function useServerTreeProjection(serverId: string | null) {
  const registry = useOptionalCommunityDbRegistry()
  const queryClient = useQueryClient()
  const read = useCallback(() => queryClient.getQueryData(communityKeys.server(serverId ?? "__none__")), [queryClient, serverId])
  const subscribe = useCallback((notify: () => void) => queryClient.getQueryCache().subscribe((event) => {
    const key = event.query.queryKey
    if (key.length === 3 && key[0] === "community" && key[1] === "servers" && key[2] === (serverId ?? "__none__")) notify()
  }), [queryClient, serverId])
  const snapshot = useSyncExternalStore(subscribe, read, read)
  const directory = useMemo(() => readServerDirectoryWindow(snapshot), [snapshot])
  const servers = useCollectionQuery("servers", ({ row }) => eq(row.id, serverId ?? ""), true, ["by-id", serverId ?? ""])
  const categories = useCollectionQuery("categories", ({ row }) => eq(row.serverId, serverId ?? ""), true, ["by-server", serverId ?? ""])
  const channels = useStructuralServerChannels(registry, serverId, "tree")
  const attention = useServerAttentionScopes(serverId)
  const ready = servers.isReady && categories.isReady && channels.isReady
  const rows = { servers: servers.data, categories: categories.data, channels: channels.data }
  const structure = useMemo(() => {
    if (!ready || !serverId || !rows.servers || !rows.categories || !rows.channels) return undefined
    const server = rows.servers.find((candidate) => candidate.id === serverId)
    if (!server || !registry || !directory || !serverDirectoryWindowComplete(directory, { servers: [registry.collections.servers.base.get(serverId)].filter(row => row !== undefined), categories: directory.categoryIds.flatMap(id => { const row = registry.collections.categories.base.get(id); return row ? [row] : [] }), channels: directory.channelIds.flatMap(id => { const row = registry.collections.channels.base.get(id); return row ? [row] : [] }) }, registry.accountId, serverId)) return undefined
    const channelIds = new Set(directory.channelIds), categoryIds = new Set(directory.categoryIds)
    const channels = rows.channels.filter((channel) => (
      channel.serverId === serverId && channel.type !== "thread" && (channelIds.has(channel.id) || channel.pending)
    ))
    const channelView = (channel: ChannelRow): Category["channels"][number] => ({
      id: channel.id,
      name: channel.name ?? "",
      active: false,
      unread: false,
      muted: channel.muted,
      type: channel.type === "forum" ? "forum" : "text",
      tags: channel.tags,
      creatorId: channel.creatorId,
      ...(channel.postingPolicy !== undefined ? { postingPolicy: channel.postingPolicy } : {}),
      ...(channel.botDefaultPermission !== undefined ? { botDefaultPermission: channel.botDefaultPermission } : {}), ...(channel.defaultNotificationLevel !== undefined ? { defaultNotificationLevel: channel.defaultNotificationLevel } : {}),
      pending: channel.pending,
    })
    const byCategory = new Map<string | null, ChannelRow[]>()
    for (const channel of channels) {
      const bucket = byCategory.get(channel.categoryId) ?? []
      bucket.push(channel)
      byCategory.set(channel.categoryId, bucket)
    }
    const categories: Category[] = rows.categories
      .filter((category) => category.serverId === serverId && (categoryIds.has(category.id) || category.pending))
      .sort((a, b) => a.position - b.position)
      .map((category) => ({
        id: category.id,
        name: category.name,
        private: category.private,
        creatorId: category.creatorId,
        pending: category.pending,
        channels: (byCategory.get(category.id) ?? [])
          .sort((a, b) => a.position - b.position)
          .map(channelView),
      }))
    const uncategorized = (byCategory.get(null) ?? [])
      .sort((a, b) => a.position - b.position)
      .map(channelView)
    if (uncategorized.length > 0) {
      categories.push({ id: "__uncategorized__", name: "", private: false, channels: uncategorized })
    }
    const view = {
      id: server.id, name: server.name, discriminator: server.discriminator,
      description: server.description, icon: server.icon, official: server.official,
      ownerId: server.ownerId,
      ...(server.invitePolicy !== undefined ? { invitePolicy: server.invitePolicy } : {}),
      ...(server.privateChannelCreatePolicy !== undefined ? { privateChannelCreatePolicy: server.privateChannelCreatePolicy } : {}),
      ...(server.defaultNotificationLevel !== undefined ? { defaultNotificationLevel: server.defaultNotificationLevel } : {}),
      ...(server.theme !== undefined ? { theme: server.theme } : {}),
      categories,
    }
    return view
  }, [ready, rows.servers, rows.categories, rows.channels, serverId, directory, registry])
  return useMemo(() => {
    if (!structure || !serverId) return undefined
    const projected = projectCommunityAttention(attention), unreadChannels = projected.channels.get(serverId), activeChannels = projected.activeChannels.get(serverId)
    const categories = structure.categories.map(category => {
      const channels = category.channels.map(channel => {
        const unread = unreadChannels?.has(channel.id) ?? false, passive = unread && !(activeChannels?.has(channel.id) ?? false)
        return channel.unread === unread && Boolean(channel.passiveUnread) === passive ? channel : passive ? { ...channel, unread, passiveUnread: true } : { ...channel, unread }
      })
      return channels.every((channel, index) => channel === category.channels[index]) ? category : { ...category, channels }
    })
    return categories.every((category, index) => category === structure.categories[index]) ? structure : { ...structure, categories }
  }, [structure, attention, serverId])
}

export function useDmProjection(options?: { includePresence?: boolean }) {
  const includePresence = options?.includePresence ?? true
  const registry = useOptionalCommunityDbRegistry()
  const previewProfiles = useCommunityPreviewProfiles()
  const channels = useCollectionRows("channels", ({ row }) => inArray(row.type, ["dm", "group_dm"]), ["dm-types"])
  const channelIds = useMemo(() => (channels ?? []).map((channel) => channel.id), [channels])
  const channelMemberships = useChannelMembershipRows(channelIds)
  const peerUserIds = useMemo(() => {
    const seen = new Set<string>()
    const result: string[] = []
    for (const membership of channelMemberships ?? []) {
      if (membership.relation === "access" && membership.userId !== registry?.accountId && !seen.has(membership.userId)) {
        seen.add(membership.userId)
        result.push(membership.userId)
      }
    }
    for (const channel of channels ?? []) {
      if (channel.type !== "group_dm") continue
      if (registry?.accountId && !seen.has(registry.accountId)) {
        seen.add(registry.accountId)
        result.push(registry.accountId)
      }
      for (const previewId of channel.memberPreviewIds ?? []) {
        if (!seen.has(previewId)) {
          seen.add(previewId)
          result.push(previewId)
        }
      }
    }
    return result
  }, [channelMemberships, channels, registry?.accountId])
  const stablePeerUserIds = useStableIds(peerUserIds) ?? []
  const profiles = useCollectionQuery("profiles", ({ row }) => inArray(row.id, [...stablePeerUserIds]), true, ["by-ids", stablePeerUserIds.join("\0")]).data
  const livePresence = useSelector(
    includePresence && !previewProfiles ? (registry?.runtime.ws ?? absentPresence) : absentPresence,
    (state) => !includePresence || previewProfiles
      ? null
      : stablePeerUserIds.map((id) => [id, state.presenceByUserId.get(id)] as const),
    {
      compare: (left, right) =>
        left === right || (!!left && !!right && left.length === right.length
          && left.every(([id, presence], index) => id === right[index]?.[0] && presence === right[index]?.[1])),
    },
  )
  const attention = useDmAttentionScopes()
  return useMemo(() => {
    const viewerId = registry?.accountId
    if (!viewerId || !channels || !channelMemberships || (!profiles && !previewProfiles)) return undefined
    const peerByChannelId = new Map<string, string>()
    const accessUsersByChannelId = new Map<string, string[]>()
    for (const membership of channelMemberships) {
      if (membership.relation !== "access") continue
      let list = accessUsersByChannelId.get(membership.channelId)
      if (!list) {
        list = []
        accessUsersByChannelId.set(membership.channelId, list)
      }
      list.push(membership.userId)
      if (membership.userId !== viewerId && !peerByChannelId.has(membership.channelId)) {
        peerByChannelId.set(membership.channelId, membership.userId)
      }
    }
    const dmAttention = projectDmAttention(attention)
    const profileById = new Map<string, CommunityProfile>(
      previewProfiles
        ? [...previewProfiles.entries()]
        : (profiles ?? []).map((profile) => [profile.id, { ...profile, id: profile.id }]),
    )
    if (!previewProfiles && livePresence) {
      for (const [userId, presence] of livePresence) {
        if (presence === undefined) continue
        const prior = profileById.get(userId)
        if (prior) profileById.set(userId, { ...prior, presence })
      }
    }
    return sortDmsByActivity(channels
      .filter((channel) => channel.type === "dm" || channel.type === "group_dm")
      .flatMap((channel): DM[] => {
        const lastUnreadSeq = dmAttention.lastUnreadSeqByChannelId.get(channel.id)
        const unread = channel.type === "group_dm"
          ? dmAttention.unreadChannelIds.has(channel.id)
          : dmAttention.directUnreadChannelIds.has(channel.id)
        if (channel.type === "group_dm") {
          const accessUsers = accessUsersByChannelId.get(channel.id) ?? []
          const previewIds = channel.memberPreviewIds && channel.memberPreviewIds.length > 0
            ? channel.memberPreviewIds
            : accessUsers.slice(0, 4)
          const memberPreviews: GroupDmMemberPreview[] = previewIds.map((userId) => {
            const raw = profileById.get(userId)
            const profile = readCommunityProfile(raw, userId)
            return {
              id: userId,
              name: profile.name,
              avatar: profile.avatar,
              avatarVersion: profile.avatarVersion,
              ...(raw?.kind ? { kind: raw.kind } : {}),
            }
          })
          const displayName = formatGroupDmDisplayName(channel.name, memberPreviews)
          const memberCount = channel.memberCount ?? Math.max(accessUsers.length, memberPreviews.length)
          return [{
            id: channel.id,
            userId: "",
            kind: "group_dm",
            name: displayName,
            discriminator: "",
            avatar: avatarInitial(displayName),
            avatarVersion: 0,
            creatorId: channel.creatorId ?? null,
            memberCount,
            memberPreviews,
            status: "offline",
            preview: channel.preview ?? "",
            ...(channel.lastMessageAt ?? channel.createdAt ? { activityAt: channel.lastMessageAt ?? channel.createdAt } : {}),
            ...(channel.pinnedAt ? { pinnedAt: channel.pinnedAt } : {}),
            unread,
            ...(lastUnreadSeq !== undefined ? { lastUnreadSeq } : {}),
          }]
        }
        const peerUserId = peerByChannelId.get(channel.id)
        if (!peerUserId) return []
        const rawProfile = profileById.get(peerUserId)
        if (!rawProfile) return []
        const profile = readCommunityProfile(rawProfile, peerUserId)
        return [{
          ...profile,
          id: channel.id,
          userId: peerUserId,
          kind: "dm",
          ...(rawProfile.kind ? { peerKind: rawProfile.kind } : {}),
          status: profile.presence,
          preview: channel.preview ?? "",
          ...(channel.lastMessageAt ? { activityAt: channel.lastMessageAt } : {}),
          ...(channel.pinnedAt ? { pinnedAt: channel.pinnedAt } : {}),
          unread,
          ...(lastUnreadSeq !== undefined ? { lastUnreadSeq } : {}),
        }]
      }))
  }, [attention, registry, channels, channelMemberships, profiles, previewProfiles, livePresence])
}

export function useRouteChannelProjection(channelId: string | null) {
  return useStructuralRouteChannel(useOptionalCommunityDbRegistry(), channelId)
}

function useJoinedMessageQuery(channelId: string | null | undefined, ids?: readonly string[]) {
  const registry = useOptionalCommunityDbRegistry()
  const stableIds = useStableIds(ids)
  return useJoinedMessageSubscription(registry, channelId, stableIds)
}

export function useCanonicalMessagesById(ids?: readonly string[]): ReadonlyMap<string, Msg> | undefined {
  const { registry, data } = useJoinedMessageQuery(undefined, ids)
  return useMemo(() => !registry ? undefined : new Map(
    (data ?? []).map(({ message, child, reply }) => {
      return [message.id, projectedMessage(message, child, reply)]
    }),
  ), [registry, data])
}

export function useMessageWindowProjection(channelId: string | null, ids: readonly string[], liveIds: readonly string[]) {
  const allIds = useMemo(() => (liveIds.length === 0 ? ids : [...new Set([...ids, ...liveIds])]), [ids, liveIds])
  const { data, status } = useJoinedMessageQuery(channelId, allIds)
  const canonicalMessages = useMemo(() => !channelId || !data ? undefined : [...data]
    .sort((a, b) => (a.message.seq ?? 0) - (b.message.seq ?? 0))
    .map(({ message, child }) => projectedCanonicalMessage(message, child)), [channelId, data])
  const relatedMessages = useMemo(() => data?.flatMap(({ message, reply }) => reply?.channelId === message.channelId ? [reply] : []) ?? [], [data])
  return { canonicalMessages, relatedMessages, windowIds: ids, status }
}

function useCollectionById<N extends "categories" | "channels" | "servers">(name: N) {
  const rows = useCollectionRows(name)
  return useMemo(() => new Map((rows ?? []).map((row) => [row.id, row])), [rows])
}
export function useCanonicalChannelsById(): ReadonlyMap<string, ChannelRow> { return useCollectionById("channels") }
export function useChildChannelsByParentId(parentChannelId: string | null | undefined, enabled = true): ReadonlyMap<string, ChannelRow> {
  const { data } = useCollectionQuery("channels", ({ row }) => eq(row.parentChannelId, parentChannelId ?? ""), enabled && !!parentChannelId, ["by-parent", parentChannelId ?? ""])
  return useMemo(() => new Map((data ?? []).map((row) => [row.id, row])), [data])
}
export function useDmChildThreadRows(enabled = true): readonly ChannelRow[] {
  const { data } = useCollectionQuery(
    "channels", ({ row }) => and(isNull(row.serverId), eq(row.type, "thread")), enabled, ["dm-threads"],
  )
  return data ?? EMPTY_CHANNELS
}
export function useChannelsByIds(channelIds: readonly string[], enabled = true): ReadonlyMap<string, ChannelRow> {
  const stableIds = useStableIds(channelIds) ?? []
  const { data } = useCollectionQuery("channels", ({ row }) => inArray(row.id, [...stableIds]), enabled && stableIds.length > 0, ["by-ids", stableIds.join("\0")])
  return useMemo(() => new Map((data ?? []).map((row) => [row.id, row])), [data])
}

export function useCanonicalCategoriesById() { return useCollectionById("categories") }
export function useFriendshipProjection(ids?: readonly string[], enabled = true) {
  const stableIds = useStableIds(ids)
  return useCollectionQuery(
    "friendships",
    ({ row }) => stableIds === undefined ? eq(1, 1) : inArray(row.id, [...stableIds]),
    enabled,
    ["by-ids", stableIds === undefined ? "__all__" : stableIds.join("\0")],
  )
}

export function useFriendshipRows(ids?: readonly string[], enabled = true) {
  return useFriendshipProjection(ids, enabled).data ?? []
}

export function useCanonicalServersById(): ReadonlyMap<string, ServerRow> { return useCollectionById("servers") }

export function materializeCanonicalMessage(
  transport: Pick<Msg, "id">,
  canonical: ReadonlyMap<string, Msg> | undefined,
): Msg | undefined {
  return canonical?.get(transport.id)
}

export function materializeCanonicalMessages(
  transport: readonly Pick<Msg, "id">[],
  canonical: ReadonlyMap<string, Msg> | undefined,
): Msg[] {
  return transport.flatMap((message) => {
    const row = canonical?.get(message.id)
    return row ? [row] : []
  })
}

export function useNotificationSettingsProjection() {
  const rows = { notificationSettings: useNotificationSettingRows() }
  return useMemo(() => {
    if (!rows.notificationSettings) return undefined
    const server: Record<string, string> = {}
    const channel: Record<string, string> = {}
    for (const setting of rows.notificationSettings) {
      const display = notifLevelDisplay(setting.level)
      if (setting.channelId) channel[setting.channelId] = display
      else if (setting.serverId) server[setting.serverId] = display
    }
    return {
      raw: rows.notificationSettings.map(({ serverId, channelId, level }) => ({
        serverId,
        channelId,
        level,
      })),
      server,
      channel,
    }
  }, [rows.notificationSettings])
}

export function useCanonicalIdentitiesProjection(userIds?: readonly string[], enabled = true) {
  const previewProfiles = useCommunityPreviewProfiles()
  const stableIds = useStableIds(userIds)
  const active = enabled && (stableIds === undefined || stableIds.length > 0)
  const projection = useCollectionQuery(
    "profiles",
    ({ row }) => stableIds === undefined ? eq(1, 1) : inArray(row.id, [...stableIds]),
    active,
    ["by-ids", stableIds === undefined ? "__all__" : stableIds.join("\0")],
  )
  const resourceProfiles: ReadonlyMap<string, CommunityResourceProfile> = useMemo(
    () => new Map((projection.data ?? []).map(profile => [profile.id, profile])),
    [projection.data],
  )
  const data: ReadonlyMap<string, CommunityProfile> = useMemo(() => {
    if (previewProfiles) return previewProfiles
    return resourceProfiles
  }, [previewProfiles, resourceProfiles])
  return { ...projection, data, resourceProfiles, isReady: !!previewProfiles || !active || projection.isReady, isError: !previewProfiles && active && projection.isError, isEnabled: !!previewProfiles || (!active && enabled) || projection.isEnabled }
}

export function useCanonicalIdentitiesByUserId(userIds?: readonly string[], enabled = true): ReadonlyMap<string, CommunityProfile> {
  return useCanonicalIdentitiesProjection(userIds, enabled).data
}

function profilesShallowEqual(
  a: CommunityResourceProfile | undefined,
  b: CommunityResourceProfile | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keysA = Object.keys(a) as (keyof CommunityResourceProfile)[]
  const keysB = Object.keys(b) as (keyof CommunityResourceProfile)[]
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]!
    if (a[key] !== b[key]) return false
  }
  return true
}

class ProfileSubscriptionHub {
  private readonly listenersByUserId = new Map<string, Set<() => void>>()
  private readonly snapshotsByUserId = new Map<string, CommunityResourceProfile | undefined>()
  private totalListeners = 0
  private unsubscribeCollection: (() => void) | null = null
  private unsubscribeQueryCache: (() => void) | null = null
  private lastWarmArray: readonly CommunityResourceProfile[] | undefined
  private lastWarmById = new Map<string, CommunityResourceProfile>()

  constructor(private readonly registry: CommunityDbRegistry) {}

  private readWarmProfile(userId: string): CommunityResourceProfile | undefined {
    const rows = this.registry.queryClient.getQueryData<CommunityResourceProfile[]>(
      communityKeys.communityDbCollection(this.registry.scopeId, "profiles"),
    )
    if (!rows) {
      if (this.lastWarmArray !== undefined) {
        this.lastWarmArray = undefined
        this.lastWarmById = new Map()
      }
      return undefined
    }
    if (rows !== this.lastWarmArray) {
      this.lastWarmArray = rows
      const next = new Map<string, CommunityResourceProfile>()
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i]
        if (row) next.set(row.id, row)
      }
      this.lastWarmById = next
    }
    return this.lastWarmById.get(userId)
  }

  private readCurrentProfile(userId: string): CommunityResourceProfile | undefined {
    return this.registry.collections.profiles.get(userId) ?? this.readWarmProfile(userId)
  }

  private reconcileSnapshot(userId: string): { changed: boolean; value: CommunityResourceProfile | undefined } {
    const next = this.readCurrentProfile(userId)
    const hasPrev = this.snapshotsByUserId.has(userId)
    const prev = this.snapshotsByUserId.get(userId)
    if (hasPrev && profilesShallowEqual(prev, next)) {
      return { changed: false, value: prev }
    }
    this.snapshotsByUserId.set(userId, next)
    return { changed: hasPrev, value: next }
  }

  private notifyUserId(userId: string) {
    const bucket = this.listenersByUserId.get(userId)
    if (!bucket || bucket.size === 0) return
    const { changed } = this.reconcileSnapshot(userId)
    if (!changed) return
    for (const listener of bucket) listener()
  }

  private attach() {
    if (this.unsubscribeCollection !== null) return
    const collectionSub = this.registry.collections.profiles.subscribeChanges(
      (batch) => {
        const affected = new Set<string>()
        for (const change of batch) {
          const id = typeof change.key === "string" ? change.key : change.value?.id
          if (id) affected.add(id)
        }
        for (const id of affected) this.notifyUserId(id)
      },
      { includeInitialState: false },
    )
    this.unsubscribeCollection = () => collectionSub.unsubscribe()
    this.unsubscribeQueryCache = this.registry.queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey
      if (
        key.length === 4
        && key[0] === "community"
        && key[1] === "db"
        && key[2] === this.registry.scopeId
        && key[3] === "profiles"
      ) {
        for (const userId of this.listenersByUserId.keys()) {
          this.notifyUserId(userId)
        }
      }
    })
  }

  private detach() {
    this.unsubscribeCollection?.()
    this.unsubscribeCollection = null
    this.unsubscribeQueryCache?.()
    this.unsubscribeQueryCache = null
    this.snapshotsByUserId.clear()
    this.lastWarmArray = undefined
    this.lastWarmById = new Map()
  }

  subscribe(userId: string, listener: () => void): () => void {
    let bucket = this.listenersByUserId.get(userId)
    if (!bucket) {
      bucket = new Set()
      this.listenersByUserId.set(userId, bucket)
    }
    bucket.add(listener)
    this.totalListeners += 1
    if (this.totalListeners === 1) this.attach()
    this.reconcileSnapshot(userId)
    return () => {
      const currentBucket = this.listenersByUserId.get(userId)
      if (!currentBucket || !currentBucket.delete(listener)) return
      if (currentBucket.size === 0) {
        this.listenersByUserId.delete(userId)
        this.snapshotsByUserId.delete(userId)
      }
      this.totalListeners -= 1
      if (this.totalListeners === 0) this.detach()
    }
  }

  getSnapshot(userId: string): CommunityResourceProfile | undefined {
    return this.reconcileSnapshot(userId).value
  }
}

const profileSubscriptionHubs = new WeakMap<CommunityDbRegistry, ProfileSubscriptionHub>()
const noopSubscribe = () => () => {}
const getServerUndefinedProfile = (): CommunityResourceProfile | undefined => undefined

function getProfileSubscriptionHub(registry: CommunityDbRegistry): ProfileSubscriptionHub {
  let hub = profileSubscriptionHubs.get(registry)
  if (!hub) {
    hub = new ProfileSubscriptionHub(registry)
    profileSubscriptionHubs.set(registry, hub)
  }
  return hub
}

export function useCanonicalCommunityIdentity(userId: string | null | undefined): CommunityProfile | undefined {
  const preview = useCommunityPreviewProfiles()
  const registry = useOptionalCommunityDbRegistry()
  const hub = registry && !preview ? getProfileSubscriptionHub(registry) : null
  const subscribe = useCallback(
    (listener: () => void) => (hub && userId ? hub.subscribe(userId, listener) : noopSubscribe()),
    [hub, userId],
  )
  const getSnapshot = useCallback(
    () => (hub && userId ? hub.getSnapshot(userId) : undefined),
    [hub, userId],
  )
  const profile = useSyncExternalStore(subscribe, getSnapshot, getServerUndefinedProfile)
  if (!userId) return undefined
  if (preview) return preview.get(userId)
  return profile
}

export function useCanonicalProfileLookup(): (userId: string) => boolean {
  const registry = useOptionalCommunityDbRegistry()
  const preview = useCommunityPreviewProfiles()
  return useCallback(
    (userId: string) => preview ? preview.has(userId) : registry?.collections.profiles.has(userId) ?? false,
    [preview, registry],
  )
}

export function useCanonicalProfilesProjection(userIds?: readonly string[], enabled = true) {
  const previewProfiles = useCommunityPreviewProfiles()
  const stableIds = useStableIds(userIds)
  const active = enabled && (stableIds === undefined || stableIds.length > 0)
  const projection = useCollectionQuery(
    "profiles",
    ({ row }) => stableIds === undefined ? eq(1, 1) : inArray(row.id, [...stableIds]),
    active,
    ["by-ids", stableIds === undefined ? "__all__" : stableIds.join("\0")],
  )
  const { registry } = projection
  const resourceProfiles: ReadonlyMap<string, CommunityResourceProfile> = useMemo(() => new Map((projection.data ?? []).map(profile => [profile.id, profile])), [projection.data])
  const liveWs = useSelector(active ? (registry?.runtime.ws ?? absentPresence) : absentPresence, (state) => !active || previewProfiles ? null : (stableIds ?? [...new Set([...state.presenceByUserId.keys(), ...state.botActivityById.keys()])]).map((id) => [id, state.presenceByUserId.get(id), state.botActivityById.get(id)] as const), { compare: (l, r) => l === r || (!!l && !!r && l.length === r.length && l.every(([id, p, a], i) => id === r[i]?.[0] && p === r[i]?.[1] && a === r[i]?.[2])) })
  const data: ReadonlyMap<string, CommunityProfile> = useMemo(() => {
    if (previewProfiles) return previewProfiles
    if (!active) return new Map<string, CommunityProfile>()
    const merged = new Map<string, CommunityProfile>()
    for (const profile of projection.data ?? []) merged.set(profile.id, profile)
    for (const [userId, presence, botActivity] of liveWs ?? []) {
      if (presence === undefined && botActivity === undefined) continue
      const value = applyLiveBotRuntimeToProfile(merged.get(userId), userId, presence, botActivity)
      if (value) merged.set(userId, value)
    }
    return merged
  }, [active, projection.data, liveWs, previewProfiles])
  return { ...projection, data, resourceProfiles, isReady: !!previewProfiles || !active || projection.isReady, isError: !previewProfiles && active && projection.isError, isEnabled: !!previewProfiles || (!active && enabled) || projection.isEnabled }
}

export function useCanonicalProfilesByUserId(userIds?: readonly string[], enabled = true): ReadonlyMap<string, CommunityProfile> {
  return useCanonicalProfilesProjection(userIds, enabled).data
}

export function getMemberReadState(
  enabled: boolean,
  transport: { pending: boolean; failed: boolean },
  projections: readonly { isReady: boolean; isError: boolean; isEnabled: boolean }[],
  userIds: readonly string[],
  profiles: ReadonlyMap<string, CommunityResourceProfile>,
) {
  if (!enabled) return { loading: false, failed: false }
  const failed = transport.failed || projections.some((projection) => projection.isError)
  const loading = !failed && (transport.pending || projections.some((projection) => !projection.isEnabled || !projection.isReady))
  const missingProfile = !loading && userIds.some((id) => !profiles.has(id))
  return { loading, failed: failed || missingProfile }
}

const EMPTY_SERVER_MEMBERSHIPS: never[] = []

export function useServerMemberProjection(serverId: string | null, userIds: readonly string[]) {
  const stableIds = useStableIds(userIds) ?? []
  const active = !!serverId && stableIds.length > 0
  const projection = useCollectionQuery("serverMemberships", ({ row }) => and(eq(row.serverId, serverId), inArray(row.userId, [...stableIds])), active, ["by-server-users", serverId ?? "", stableIds.join("\0")])
  if (active) return projection
  return { ...projection, isReady: true, isError: false, isEnabled: Boolean(serverId), data: EMPTY_SERVER_MEMBERSHIPS }
}

export function useServerMemberRows(serverId: string | null, userIds: readonly string[]) {
  const { data } = useServerMemberProjection(serverId, userIds)
  return data ?? []
}

export function useChannelRosterProjection(channelId: string, relation: "access" | "notify") {
  return useCollectionQuery("channelMemberships", ({ row }) => and(eq(row.channelId, channelId), eq(row.relation, relation)), !!channelId, ["by-channel-relation", channelId, relation])
}

export function useChannelRosterRows(channelId: string, relation: "access" | "notify") {
  const { data } = useChannelRosterProjection(channelId, relation)
  return data ?? []
}

export function useCanonicalCommunityProfile(userId: string | null | undefined) {
  const preview = useCommunityPreviewProfiles()
  const { registry, data } = useCollectionQuery("profiles", ({ row }) => eq(row.id, userId), !!userId, ["by-id", userId ?? ""])
  const profile = data?.[0]
  const live = useSelector(userId ? (registry?.runtime.ws ?? absentPresence) : absentPresence, (state) => userId ? [state.presenceByUserId.get(userId), state.botActivityById.get(userId)] as const : undefined, { compare: (l, r) => l === r || (!!l && !!r && l[0] === r[0] && l[1] === r[1]) })
  return useMemo(() => (!userId ? undefined : preview ? preview.get(userId) : applyLiveBotRuntimeToProfile(profile, userId, live?.[0], live?.[1])), [userId, preview, profile, live])
}

export function useAttentionScopes(): readonly AttentionScopeRow[] {
  const { data } = useCollectionQuery("attentionScopes")
  return useMemo(() => (data?.length ? data.filter(r => (r as { kind?: string }).kind !== "work_thread") : EMPTY_ATTENTION_SCOPES), [data])
}

export function useServerAttentionScopes(serverId: string | null, enabled = true): readonly AttentionScopeRow[] {
  const { data } = useCollectionQuery("attentionScopes", ({ row }) => eq(row.serverId, serverId ?? ""), enabled && !!serverId, ["by-server", serverId ?? ""])
  return data ?? EMPTY_ATTENTION_SCOPES
}

export function useDmAttentionScopes(enabled = true): readonly AttentionScopeRow[] {
  const { data } = useCollectionQuery("attentionScopes", ({ row }) => isNull(row.serverId), enabled, ["dm"])
  return useMemo(() => (data?.length ? data.filter(r => (r as { kind?: string }).kind !== "work_thread") : EMPTY_ATTENTION_SCOPES), [data])
}

export function useAttentionItems(): readonly AttentionItemRow[] {
  const { data } = useCollectionQuery("attentionItems")
  return data ?? []
}

export function useChannelRefDirectoryProjection(): ChannelRefDirectory | undefined {
  const registry = useOptionalCommunityDbRegistry()
  const rows = { servers: useServerRows(), channels: useStructuralChannelRefRows(registry) }
  return useMemo(() => {
    if (!rows.servers || !rows.channels) return undefined
    const channelsByServer = new Map<string, Array<{ id: string; name: string; type: "text" | "forum" }>>()
    for (const channel of rows.channels) {
      if (!channel.serverId || (channel.type !== "text" && channel.type !== "forum")) continue
      let list = channelsByServer.get(channel.serverId)
      if (!list) { list = []; channelsByServer.set(channel.serverId, list) }
      list.push({ id: channel.id, name: channel.name ?? "", type: channel.type })
    }
    return rows.servers.map((server) => ({
      id: server.id,
      name: server.name,
      discriminator: server.discriminator,
      channels: channelsByServer.get(server.id) ?? [],
    }))
  }, [rows.channels, rows.servers])
}

function useForumSidebarRows(serverId: string) {
  const registry = useOptionalCommunityDbRegistry()
  const serverProjection = useCollectionQuery("servers", ({ row }) => eq(row.id, serverId), true, ["by-id", serverId])
  const channelProjection = useStructuralServerChannels(registry, serverId, "sidebar")
  const channels = channelProjection.data
  const channelIds = useMemo(() => (channels ?? []).map(row => row.id), [channels])
  const stableChannelIds = useStableIds(channelIds) ?? []
  const membershipProjection = useCollectionQuery("channelMemberships", ({ row }) => inArray(row.channelId, [...stableChannelIds]), stableChannelIds.length > 0, ["by-channels", stableChannelIds.join("\0")])
  const openerIds = useMemo(() => (channels ?? []).flatMap(row => row.parentMessageId ? [row.parentMessageId] : []), [channels])
  const stableOpenerIds = useStableIds(openerIds) ?? []
  const messageProjection = useCollectionQuery("messages", ({ row }) => inArray(row.id, [...stableOpenerIds]), stableOpenerIds.length > 0, ["by-ids", stableOpenerIds.join("\0")])
  const ready = serverProjection.isReady && channelProjection.isReady && (stableChannelIds.length === 0 || membershipProjection.isReady) && (stableOpenerIds.length === 0 || messageProjection.isReady)
  return { registry, ready, servers: serverProjection.data, channels,
    channelMemberships: stableChannelIds.length === 0 ? [] : membershipProjection.data, messages: stableOpenerIds.length === 0 ? [] : messageProjection.data, attention: useServerAttentionScopes(serverId) }
}

export function useServerSidebarProjection(
  serverId: string, retainId: string | null, serverNowMs: number | null, window: ForumSidebarWindow | undefined, failed: boolean,
) {
  const server = useServerTreeProjection(serverId)
  const { ready, registry, servers, channels, channelMemberships, messages, attention } = useForumSidebarRows(serverId)
  const structure = useMemo(() => {
    if (serverNowMs === null || !ready || !registry || !servers || !channels || !channelMemberships || !messages) return undefined
    return projectForumSidebarStructure(channels, channelMemberships, messages, registry.accountId, serverId, retainId, serverNowMs)
  }, [serverNowMs, ready, registry, servers, channels, channelMemberships, messages, serverId, retainId])
  const hasServer = !!server
  const complete = useMemo(() => !!structure && hasServer && !!registry && !!channels && !!servers && !!channelMemberships && !!messages && serverNowMs !== null
    && (!channels.some(row => supportsSidebarThreads(row.type)) || !!window && forumSidebarWindowComplete(window,
      { directory: getServerDirectoryWindow(registry, serverId), servers, channels, channelMemberships, messages }, registry.accountId, serverId, retainId, serverNowMs, structure.threads)),
  [structure, hasServer, registry, channels, servers, channelMemberships, messages, window, serverId, retainId, serverNowMs])
  const projection = useMemo(() => structure && applyForumSidebarAttention(structure, serverId, attention), [structure, serverId, attention])
  return { server, projection, status: complete ? "ready" as const : failed ? "error" as const : "pending" as const,
    needsRead: !!structure && hasServer && !!window && !complete }
}

export function useChannelReadStateProjection(channelId: string | null) {
  const read = useCollectionQuery("readStates", ({ row }) => eq(row.channelId, channelId ?? ""), !!channelId, ["by-channel", channelId ?? ""])
  const clock = useCollectionRows("readStateClock")
  return { readState: read.data?.[0], hasSnapshot: (clock?.[0]?.revision ?? -1) >= 0 }
}
