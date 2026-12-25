import type { QueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { channelMembershipKey } from "@/lib/community-db/schema"
import { readCommunityCollectionRow } from "@/lib/community-db/write"
import { communityKeys } from "@/lib/query-keys"
import type { UnreadDm } from "../models/inbox"
import type { DM } from "../models/people"

export function normalizeSidechatTopic(topic: string | null | undefined): string {
  const clean = topic?.trim() || ""
  return /^(new chat|sidechat)$/i.test(clean) ? "" : clean
}

export function formatDirectThreadTitle(parentName: string, topic: string | null | undefined, isDmThread: boolean): string {
  if (!isDmThread) return `${parentName} · ${topic?.trim() || "Thread"}`
  const clean = normalizeSidechatTopic(topic)
  return clean ? `${parentName} · ${clean}` : parentName
}

export function dmSummaryFromInbox(unread: UnreadDm): DM {
  return {
    id: unread.channelId,
    userId: unread.otherUserId,
    ...(unread.kind && unread.kind !== "group_dm_thread" && unread.kind !== "dm_thread" ? { kind: unread.kind } : {}),
    name: unread.otherUserName,
    discriminator: unread.otherUserDiscriminator,
    avatar: unread.otherUserAvatar,
    avatarVersion: unread.otherUserAvatarVersion,
    ...(unread.memberCount !== undefined ? { memberCount: unread.memberCount } : {}),
    ...(unread.memberPreviews ? { memberPreviews: unread.memberPreviews } : {}),
    status: "offline",
    preview: "",
    activityAt: unread.lastMessageAt,
    unread: false,
  }
}

/**
 * Resolves an active, visible DM channel ID for `peerUserId` from the loaded
 * `communityKeys.dms()` list and canonical `community-db` collections.
 *
 * Returns `null` when the active DM list is unloaded or invalidated, when the
 * DM is hidden/unlisted, when the peer is blocked or channel access is revoked,
 * or when canonical channel/membership rows for the active account are absent.
 */
export function findCachedActiveDmId(
  queryClient: QueryClient,
  peerUserId: string,
): string | null {
  if (!peerUserId) return null
  const registry = getCommunityDbRegistry(queryClient)
  const viewerId = registry?.accountId
  if (!registry || !viewerId || peerUserId === viewerId || !registry.runtime.lifecycle.get().active) {
    return null
  }
  if (readCommunityCollectionRow(registry, "friendships", `blocked:${peerUserId}`)?.kind === "blocked") {
    return null
  }
  const state = queryClient.getQueryState<{ ids?: readonly string[] }>(communityKeys.dms())
  if (!state || state.isInvalidated || !Array.isArray(state.data?.ids) || state.data.ids.length === 0) {
    return null
  }
  for (const channelId of state.data.ids) {
    if (registry.runtime.ws.actions.isChannelAccessRevoked(channelId, null)) continue
    const channel = readCommunityCollectionRow(registry, "channels", channelId)
    if (!channel || channel.type !== "dm") continue
    if (
      readCommunityCollectionRow(registry, "channelMemberships", channelMembershipKey(channelId, viewerId, "access"))
      && readCommunityCollectionRow(registry, "channelMemberships", channelMembershipKey(channelId, peerUserId, "access"))
    ) {
      return channelId
    }
  }
  return null
}
