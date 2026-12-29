import { projectDmAttention } from "@/lib/community/channels/forum-sidebar"
import { sortDmsByActivity } from "@/lib/community/channels/dm-order"
import { avatarInitial } from "@/lib/community/media/avatar"
import {
  formatGroupDmDisplayName,
  type CommunityProfile,
  type DM,
  type GroupDmMemberPreview,
} from "@/lib/community/models/people"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { applyDmLivePresence, type useDmLivePresence } from "./profile-live-overlay"
import type {
  AttentionScopeRow,
  ChannelMembershipRow,
  ChannelRow,
  FriendshipRow,
  ProfileRow,
} from "./schema"

export function collectDmPeerUserIds(
  channels: readonly ChannelRow[] | undefined,
  memberships: readonly ChannelMembershipRow[] | undefined,
  viewerId: string | null | undefined,
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const membership of memberships ?? []) {
    if (membership.relation === "access" && membership.userId !== viewerId && !seen.has(membership.userId)) {
      seen.add(membership.userId)
      result.push(membership.userId)
    }
  }
  for (const channel of channels ?? []) {
    if (channel.type !== "group_dm") continue
    if (viewerId && !seen.has(viewerId)) {
      seen.add(viewerId)
      result.push(viewerId)
    }
    for (const previewId of channel.memberPreviewIds ?? []) {
      if (!seen.has(previewId)) {
        seen.add(previewId)
        result.push(previewId)
      }
    }
  }
  return result
}

export function projectDmRows({
  viewerId,
  channels,
  memberships,
  profiles,
  previewProfiles,
  friendships,
  livePresence,
  attention,
}: {
  viewerId: string
  channels: readonly ChannelRow[]
  memberships: readonly ChannelMembershipRow[]
  profiles: readonly ProfileRow[] | undefined
  previewProfiles: ReadonlyMap<string, CommunityProfile> | null | undefined
  friendships: readonly FriendshipRow[]
  livePresence: ReturnType<typeof useDmLivePresence>
  attention: readonly AttentionScopeRow[]
}): DM[] {
  const blockedIds = new Set(
    friendships.filter((row) => row.kind === "blocked").map((row) => row.userId),
  )
  const acceptedFriendIds = new Set(
    friendships
      .filter((row) => row.kind === "accepted" && !blockedIds.has(row.userId))
      .map((row) => row.userId),
  )
  const isDmVisibleBot = (raw: CommunityProfile | undefined) =>
    raw?.kind === "bot" && (isViewerOwnedBotProfile(raw, viewerId) || acceptedFriendIds.has(raw.id))
  const peerByChannelId = new Map<string, string>()
  const accessUsersByChannelId = new Map<string, string[]>()
  for (const membership of memberships) {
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
    applyDmLivePresence(profileById, livePresence, viewerId)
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
            kind: isDmVisibleBot(raw) ? "bot" : "human",
          }
        })
        const displayName = formatGroupDmDisplayName(channel.name, memberPreviews)
        const memberCount = channel.memberCount ?? Math.max(accessUsers.length, memberPreviews.length)
        const activityAt = channel.lastMessageAt ?? channel.createdAt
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
          ...(activityAt ? { activityAt } : {}),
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
        peerKind: isDmVisibleBot(rawProfile) ? "bot" : "human",
        status: profile.presence,
        preview: channel.preview ?? "",
        ...(channel.lastMessageAt ? { activityAt: channel.lastMessageAt } : {}),
        ...(channel.pinnedAt ? { pinnedAt: channel.pinnedAt } : {}),
        unread,
        ...(lastUnreadSeq !== undefined ? { lastUnreadSeq } : {}),
      }]
    }))
}
