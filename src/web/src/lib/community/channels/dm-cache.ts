import {
  community_channels_dm_delete_chat_desc,
} from "#paraglide/messages/community_channels_dm_delete_chat_desc"
import {
  community_channels_dm_delete_chat_label,
} from "#paraglide/messages/community_channels_dm_delete_chat_label"
import {
  community_channels_dm_delete_chat_title,
} from "#paraglide/messages/community_channels_dm_delete_chat_title"
import { community_channels_dm_new_chat } from "#paraglide/messages/community_channels_dm_new_chat"
import { home_demo_thread_title } from "#paraglide/messages/home_demo_thread_title"
import type { QueryClient } from "@tanstack/react-query"
import type { DesktopTabNavigationBridge } from "@/contexts/community/desktop-tabs"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { channelMembershipKey } from "@/lib/community-db/schema"
import { readCommunityCollectionRow } from "@/lib/community-db/write"
import { filterLiveBotClones, isSyntheticCloneId } from "@/lib/community/bots/bot-activity-status"
import { readCommunityApplicationPathname } from "@/lib/community/navigation/application-location"
import { dmHref } from "@/lib/community/navigation/community-route"
import { communityKeys } from "@/lib/query-keys"
import type { UnreadDm } from "../models/inbox"
import type { DM } from "../models/people"

export const DELETE_BOT_CHAT_DIALOG_COPY = {
  get label() { return community_channels_dm_delete_chat_label() },
  get title() { return community_channels_dm_delete_chat_title() },
  get description() { return community_channels_dm_delete_chat_desc() },
}

function parseDesktopSlotTabId(slotId: string | null): string | null {
  if (!slotId) return null
  try {
    const parsed: unknown = JSON.parse(slotId)
    return Array.isArray(parsed) && typeof parsed[1] === "string" ? parsed[1] : null
  } catch {
    return null
  }
}

export function closeDesktopSlotTab(
  slotId: string | null,
  tabActions: Pick<DesktopTabNavigationBridge, "closeTab" | "closeActiveTab"> | null | undefined,
): boolean {
  const tabId = parseDesktopSlotTabId(slotId)
  if (tabId && tabActions?.closeTab) {
    tabActions.closeTab(tabId, { force: true })
    return true
  }
  if (tabActions?.closeActiveTab) {
    tabActions.closeActiveTab({ force: true })
    return true
  }
  return false
}

export function exitDeletedBotChatTarget({
  channelId,
  focusedDesktop,
  startingPath,
  startingSlot,
  tabActions,
  liveActiveDmId,
  onFallbackNavigate,
}: {
  channelId: string
  focusedDesktop: boolean
  startingPath: string | null
  startingSlot: string | null
  tabActions: Pick<DesktopTabNavigationBridge, "closeTab" | "closeActiveTab" | "ownsTab"> | null
  liveActiveDmId?: string | null
  onFallbackNavigate: () => void
}): void {
  if (liveActiveDmId !== undefined && liveActiveDmId !== channelId) return
  const targetPath = dmHref(channelId)
  const livePath = readCommunityApplicationPathname()
  if (startingPath === targetPath && livePath !== null && livePath !== targetPath) return
  if (focusedDesktop) {
    const tabId = parseDesktopSlotTabId(startingSlot)
    if (tabId && tabActions?.ownsTab && !tabActions.ownsTab(tabId, targetPath)) return
    if (closeDesktopSlotTab(startingSlot, tabActions)) return
  }
  onFallbackNavigate()
}

export function clearDmHasSidechatsFlag(queryClient: QueryClient, parentChannelId: string): void {
  queryClient.setQueryData<{ ids: string[]; hasSidechatsIds?: string[] }>(communityKeys.dms(), (prev) => {
    if (!prev?.hasSidechatsIds?.includes(parentChannelId)) return prev
    const next = prev.hasSidechatsIds.filter((id) => id !== parentChannelId)
    return next.length > 0 ? { ...prev, hasSidechatsIds: next } : { ids: prev.ids }
  })
}

export { filterLiveBotClones, isSyntheticCloneId }

export function normalizeSidechatTopic(topic: string | null | undefined): string {
  const clean = topic?.trim() || ""
  return /^(new chat|sidechat)$/i.test(clean) ? "" : clean
}

const LEGACY_CLONE_TITLE_SLICE_CHARS = 100

export function resolveSidechatDisplayTitle(
  channelName: string,
  clonePurpose?: string | null,
): string {
  const purpose = clonePurpose?.trim() ?? ""
  const name = channelName.trim()
  if (!purpose || !name || purpose.length <= name.length) return channelName
  const isLegacySlice =
    name === purpose.slice(0, LEGACY_CLONE_TITLE_SLICE_CHARS).trimEnd()
    || name === purpose.slice(0, LEGACY_CLONE_TITLE_SLICE_CHARS - 1).trimEnd()
  if (isLegacySlice) return purpose
  const stem = name.endsWith("…") ? name.slice(0, -1).trimEnd() : ""
  if (!stem || name.length > LEGACY_CLONE_TITLE_SLICE_CHARS || !purpose.startsWith(stem)) {
    return channelName
  }
  const trailingWs = purpose.slice(stem.length).search(/\S|$/)
  const cutOffset = trailingWs > 0 ? stem.length + trailingWs - 1 : stem.length
  return cutOffset >= Math.floor((LEGACY_CLONE_TITLE_SLICE_CHARS - 1) * 0.75) ? purpose : channelName
}

export function resolveBotClonePurpose(
  task: { id: string; purpose: string },
  channelName?: string | null,
): string {
  if (isSyntheticCloneId(task.id)) return task.purpose
  const normalizedChannel = normalizeSidechatTopic(channelName)
  if (normalizedChannel) return resolveSidechatDisplayTitle(normalizedChannel, task.purpose)
  return normalizeSidechatTopic(task.purpose) || community_channels_dm_new_chat()
}

export function formatDirectThreadTitle(parentName: string, topic: string | null | undefined, isDmThread: boolean): string {
  if (!isDmThread) return `${parentName} · ${topic?.trim() || home_demo_thread_title()}`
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
