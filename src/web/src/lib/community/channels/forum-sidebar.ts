import { FORUM_SIDEBAR_MAX_PER_PARENT, FORUM_SIDEBAR_MAX_PINNED_PER_PARENT, FORUM_SIDEBAR_ACTIVITY_WINDOW_MS } from "@alook/shared/community-forum-sidebar"
import { FORUM_ARCHIVE_TAG } from "@alook/shared/constants/community"
import { compareAsciiSqliteBinary } from "@alook/shared/lib/sqlite-binary"
import type { AttentionScopeRow, ChannelMembershipRow, ChannelRow, MessageRow } from "@/lib/community-db/schema"

export type ForumSidebarThread = Pick<ChannelRow, "id"> & { unread: boolean; passiveUnread?: boolean } & {
  parentChannelId: string
  parentMessageId: string
  title: string
  activityAt: string
  expiresAt: string
  pinnedAt?: string | null
}

export function supportsSidebarThreads(type: string | null | undefined) {
  return type === "forum" || type === "text"
}

export function resolveSidebarThreadTitle(
  parentType: string | null | undefined,
  channelName: string | null | undefined,
  openerContent: string | null | undefined,
  fallback = "",
) {
  if (parentType === "text") {
    if (channelName?.trim()) return channelName
    if (openerContent?.trim()) return openerContent
    return fallback
  }
  if (openerContent?.trim()) return openerContent
  if (channelName?.trim()) return channelName
  return fallback
}


type AttentionProjection = {
  servers: Map<string, { unread: boolean; mentions: number }>
  channels: Map<string, Set<string>>
  activeChannels: Map<string, Set<string>>
  parents: Map<string, Set<string>>
  scopes: Set<string>
  activeScopes: Set<string>
}
const attentionProjections = new WeakMap<readonly AttentionScopeRow[], AttentionProjection>()

export function projectCommunityAttention(attention: readonly AttentionScopeRow[]) {
  const previous = attentionProjections.get(attention)
  if (previous) return previous
  const result: AttentionProjection = { servers: new Map(), channels: new Map(), activeChannels: new Map(), parents: new Map(), scopes: new Set(), activeScopes: new Set() }
  for (const scope of attention) {
    const activeUnread = scope.ordinaryUnread || scope.attentionCount > 0
    const unread = activeUnread || Boolean(scope.passiveUnread)
    if (unread) result.scopes.add(scope.scopeId)
    if (activeUnread) result.activeScopes.add(scope.scopeId)
    if (!scope.serverId) continue
    const server = result.servers.get(scope.serverId) ?? { unread: false, mentions: 0 }
    server.unread ||= scope.ordinaryUnread
    server.mentions += scope.attentionCount
    result.servers.set(scope.serverId, server)
    if (!unread) continue
    const channels = result.channels.get(scope.serverId) ?? new Set<string>()
    channels.add(scope.channelId)
    result.channels.set(scope.serverId, channels)
    if (activeUnread) {
      const activeChannels = result.activeChannels.get(scope.serverId) ?? new Set<string>()
      activeChannels.add(scope.channelId)
      result.activeChannels.set(scope.serverId, activeChannels)
    }
    if (!scope.parentChannelId) {
      const parents = result.parents.get(scope.serverId) ?? new Set<string>()
      parents.add(scope.channelId)
      result.parents.set(scope.serverId, parents)
    }
  }
  attentionProjections.set(attention, result)
  return result
}

export function projectDmAttention(attention: readonly AttentionScopeRow[]) {
  const unreadChannelIds = new Set<string>()
  const directUnreadChannelIds = new Set<string>()
  const lastUnreadSeqByChannelId = new Map<string, number>()
  for (const scope of attention) {
    if (scope.serverId) continue
    const unread = scope.ordinaryUnread || Boolean(scope.passiveUnread) || scope.attentionCount > 0
    if (!lastUnreadSeqByChannelId.has(scope.channelId)) {
      lastUnreadSeqByChannelId.set(scope.channelId, scope.lastUnreadSeq)
    }
    if (!unread) continue
    unreadChannelIds.add(scope.channelId)
    if (scope.parentChannelId) unreadChannelIds.add(scope.parentChannelId)
    else directUnreadChannelIds.add(scope.channelId)
  }
  return { unreadChannelIds, directUnreadChannelIds, lastUnreadSeqByChannelId }
}

export function projectHomeRailAttention(attention: readonly AttentionScopeRow[]): { unread: boolean; count: number } {
  let count = 0
  for (const scope of attention) {
    if (scope.serverId) continue
    if (!scope.ordinaryUnread && scope.attentionCount <= 0) continue
    const scopeUnread = scope.unreadCount ?? (scope.ordinaryUnread ? 1 : 0)
    count += Math.max(scopeUnread, scope.attentionCount)
  }
  return { unread: count > 0, count }
}

export type NativeUnreadBadge = {
  count: number
  hasUnread: boolean
}

export function projectNativeUnreadBadge(attention: readonly AttentionScopeRow[]): NativeUnreadBadge {
  let count = projectHomeRailAttention(attention).count
  let hasServerOrdinaryUnread = false
  for (const scope of attention) {
    if (!scope.serverId) continue
    if (scope.attentionCount > 0) count += scope.attentionCount
    if (scope.ordinaryUnread) hasServerOrdinaryUnread = true
  }
  return {
    count,
    hasUnread: count > 0 || hasServerOrdinaryUnread,
  }
}

export function viewerNotifyChannelIds(memberships: readonly ChannelMembershipRow[], viewerId: string | null) {
  return new Set(memberships.filter((row) => row.relation === "notify" && row.userId === viewerId).map((row) => row.channelId))
}

export function forumSidebarActivityAt(channel: Pick<ChannelRow, "lastMessageAt" | "createdAt">) {
  return channel.lastMessageAt ?? channel.createdAt
}

export function compareForumSidebarThreads(left: ForumSidebarThread, right: ForumSidebarThread) {
  const parentOrder = compareAsciiSqliteBinary(left.parentChannelId, right.parentChannelId)
  if (parentOrder !== 0) return parentOrder
  const leftPinned = left.pinnedAt ?? null
  const rightPinned = right.pinnedAt ?? null
  if (leftPinned !== null && rightPinned !== null) {
    return compareAsciiSqliteBinary(rightPinned, leftPinned) || compareAsciiSqliteBinary(right.id, left.id)
  }
  if (leftPinned !== null) return -1
  if (rightPinned !== null) return 1
  return compareAsciiSqliteBinary(right.activityAt, left.activityAt) || compareAsciiSqliteBinary(right.id, left.id)
}

export function forumSidebarCandidates(
  channels: readonly ChannelRow[], memberships: readonly ChannelMembershipRow[], messages: readonly MessageRow[],
  viewerId: string | null, serverId: string, attention: readonly AttentionScopeRow[] = [],
) {
  const participating = viewerNotifyChannelIds(memberships, viewerId)
  const messageById = new Map(messages.map((message) => [message.id, message]))
  const projected = projectCommunityAttention(attention)
  const parents = channels.filter((channel) => channel.serverId === serverId && supportsSidebarThreads(channel.type))
  const parentById = new Map(parents.map((channel) => [channel.id, channel]))
  return channels.flatMap((channel) => {
    const parent = channel.parentChannelId ? parentById.get(channel.parentChannelId) : undefined
    const pinnedAt = channel.pinnedAt ?? null
    if (channel.serverId !== serverId || channel.type !== "thread" || channel.archived
      || channel.tags.includes(FORUM_ARCHIVE_TAG) || (!pinnedAt && !participating.has(channel.id))
      || !channel.parentChannelId || !parent || !channel.parentMessageId) return []
    const activityAt = forumSidebarActivityAt(channel), activityMs = Date.parse(activityAt)
    const expiresAt = Number.isFinite(activityMs) ? new Date(activityMs + FORUM_SIDEBAR_ACTIVITY_WINDOW_MS).toISOString() : activityAt
    const unread = projected.scopes.has(channel.id)
    const passiveUnread = unread && !projected.activeScopes.has(channel.id)
    return [{ id: channel.id, parentChannelId: channel.parentChannelId, parentMessageId: channel.parentMessageId,
      title: resolveSidebarThreadTitle(parent.type, channel.name, messageById.get(channel.parentMessageId)?.content),
      activityAt, expiresAt, pinnedAt, unread, ...(passiveUnread ? { passiveUnread: true } : {}) }]
  }).sort(compareForumSidebarThreads)
}

export function projectForumSidebarStructure(
  channels: readonly ChannelRow[], memberships: readonly ChannelMembershipRow[], messages: readonly MessageRow[],
  viewerId: string | null, serverId: string, retainId: string | null, serverNowMs: number,
) {
  const candidates = forumSidebarCandidates(channels, memberships, messages, viewerId, serverId)
    .filter((thread) => Boolean(thread.pinnedAt) || thread.id === retainId || !Number.isFinite(Date.parse(thread.expiresAt)) || Date.parse(thread.expiresAt) > serverNowMs)
  const byParent = new Map<string, ForumSidebarThread[]>()
  for (const thread of candidates) {
    const siblings = byParent.get(thread.parentChannelId) ?? []
    siblings.push(thread)
    byParent.set(thread.parentChannelId, siblings)
  }
  const threads = [...byParent.values()].flatMap((siblings) => {
    const pinned = siblings.filter((thread) => Boolean(thread.pinnedAt)).slice(0, FORUM_SIDEBAR_MAX_PINNED_PER_PARENT)
    const active = siblings.filter((thread) => !thread.pinnedAt)
    const retained = retainId ? active.find((thread) => thread.id === retainId) : undefined
    const selectedActive = !retained || active.slice(0, FORUM_SIDEBAR_MAX_PER_PARENT).some((thread) => thread.id === retainId)
      ? active.slice(0, FORUM_SIDEBAR_MAX_PER_PARENT)
      : [...active.filter((thread) => thread.id !== retainId).slice(0, FORUM_SIDEBAR_MAX_PER_PARENT - 1), retained].sort(compareForumSidebarThreads)
    return [...pinned, ...selectedActive]
  })
  return { threads, parentIds: channels.filter(channel => channel.serverId === serverId && channel.type !== "thread").map(channel => channel.id) }
}

export function applyForumSidebarAttention(structure: ReturnType<typeof projectForumSidebarStructure>, serverId: string, attention: readonly AttentionScopeRow[]) {
  const projected = projectCommunityAttention(attention)
  const parentUnread: Record<string, boolean> = Object.fromEntries(structure.parentIds.map(id => [id, false]))
  for (const id of projected.parents.get(serverId) ?? []) parentUnread[id] = true
  return {
    threads: structure.threads.map((thread) => {
      const unread = projected.scopes.has(thread.id)
      const passiveUnread = unread && !projected.activeScopes.has(thread.id)
      if (thread.unread === unread && Boolean(thread.passiveUnread) === passiveUnread) return thread
      return passiveUnread
        ? { ...thread, unread, passiveUnread: true }
        : thread.passiveUnread
          ? { ...thread, unread, passiveUnread: false }
          : { ...thread, unread }
    }),
    parentUnread,
  }
}

export function projectForumSidebar(
  channels: readonly ChannelRow[], memberships: readonly ChannelMembershipRow[], messages: readonly MessageRow[],
  viewerId: string | null, serverId: string, retainId: string | null, serverNowMs: number, attention: readonly AttentionScopeRow[] = [],
) {
  return applyForumSidebarAttention(projectForumSidebarStructure(channels, memberships, messages, viewerId, serverId, retainId, serverNowMs), serverId, attention)
}
