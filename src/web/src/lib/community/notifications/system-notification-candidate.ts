import {
  buildCommunityNotificationCopy,
  type CommunityMessageCreate,
  type CommunityUnreadBump,
} from "@alook/shared"
import type { QueryClient } from "@tanstack/react-query"
import { channelMetadataOptions } from "@/lib/community/channels/channel-metadata"
import { formatDirectThreadTitle } from "@/lib/community/channels/dm-cache"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import {
  assertCommunityLiveSnapshotTokenCurrent,
  captureCommunityLiveSnapshotToken,
} from "@/lib/community-db/sync"
import type { ChannelRow } from "@/lib/community-db/schema"
import type { DesktopSystemNotificationTarget } from "./system-notification-route"

export type SystemNotificationCandidate = {
  viewerUserId: string
  title: string
  body: string
  target: DesktopSystemNotificationTarget
}

type SystemNotificationConversation = {
  conversationKind:
    | "dm"
    | "dm_thread"
    | "group_dm"
    | "group_dm_thread"
    | "channel"
    | "thread"
  serverName?: string | null
  channelName?: string | null
  parentChannelName?: string | null
}

function collectionConversation(
  create: CommunityMessageCreate,
  viewerUserId: string,
  queryClient: QueryClient,
): SystemNotificationConversation | null {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry || registry.accountId !== viewerUserId) return null
  const channel = registry.collections.channels.get(create.channelId)
  if (!create.serverId) {
    if (channel?.type === "group_dm") {
      return {
        conversationKind: "group_dm",
        channelName: channel.name,
      }
    }
    if (channel?.type === "thread" || create.parentChannelId) {
      const parentId = channel?.parentChannelId ?? create.parentChannelId
      const parent = parentId ? registry.collections.channels.get(parentId) : undefined
      if (parent?.type === "dm") {
        return {
          conversationKind: "dm_thread",
          channelName: channel ? (channel.name ?? "") : undefined,
          parentChannelName: null,
        }
      }
      if (parent?.type === "group_dm") {
        return {
          conversationKind: "group_dm_thread",
          channelName: channel?.name,
          parentChannelName: parent.name,
        }
      }
      return null
    }
    return null
  }
  const server = registry.collections.servers.get(create.serverId)
  const parent = channel?.parentChannelId
    ? registry.collections.channels.get(channel.parentChannelId)
    : undefined
  return {
    conversationKind: channel?.type === "thread" ? "thread" : "channel",
    serverName: server?.name,
    channelName: channel?.name,
    parentChannelName: parent?.name,
  }
}

export function buildSystemNotificationCandidate(
  create: CommunityMessageCreate,
  bump: CommunityUnreadBump,
  viewerUserId: string | null,
  conversation: SystemNotificationConversation | null = null,
): SystemNotificationCandidate | null {
  if (!viewerUserId || bump.userId !== viewerUserId || bump.passive) return null
  if (create.channelId !== bump.channelId || create.serverId !== bump.serverId) return null
  if (create.message.authorId === viewerUserId || create.message.type === "system") return null

  const target: DesktopSystemNotificationTarget = create.serverId
    ? {
        kind: "server",
        serverId: create.serverId,
        channelId: create.channelId,
        messageId: create.message.id,
        seq: create.message.seq,
      }
    : {
        kind: "dm",
        channelId: create.channelId,
        messageId: create.message.id,
        seq: create.message.seq,
      }
  const isDmThread = !create.serverId && conversation?.conversationKind === "dm_thread"
  const directKind =
    conversation?.conversationKind === "group_dm"
    || conversation?.conversationKind === "group_dm_thread"
      ? conversation.conversationKind
      : "dm"
  const copy = buildCommunityNotificationCopy({
    conversationKind: create.serverId
      ? (conversation?.conversationKind === "thread" ? "thread" : "channel")
      : (isDmThread ? "dm" : directKind),
    authorName: create.message.authorName,
    content: create.message.content,
    attachments: create.message.attachments,
    approval: create.message.approval,
    botCreation: create.message.botCreation,
    serverSetup: create.message.serverSetup,
    botTrigger: create.message.botTrigger,
    systemKind: create.message.systemKind,
    embeds: create.message.embeds,
    serverName: conversation?.serverName,
    channelName: conversation?.channelName,
    parentChannelName: conversation?.parentChannelName,
  })
  const title = isDmThread
    ? formatDirectThreadTitle(copy.title, conversation?.channelName, true)
    : copy.title
  return { viewerUserId, ...copy, title, target }
}

export async function resolveSystemNotificationCandidate(
  create: CommunityMessageCreate,
  bump: CommunityUnreadBump,
  viewerUserId: string | null,
  queryClient: QueryClient,
): Promise<SystemNotificationCandidate | null> {
  const cached = viewerUserId
    ? collectionConversation(create, viewerUserId, queryClient)
    : null
  const fallback = buildSystemNotificationCandidate(create, bump, viewerUserId, cached)
  if (!fallback || !viewerUserId) return fallback

  if (!create.serverId) {
    const isDmThreadCached = cached?.conversationKind === "dm_thread"
    const isGroupThreadCached = cached?.conversationKind === "group_dm_thread"
    const channels = getCommunityDbRegistry(queryClient)?.collections.channels
    const cachedChannel = channels?.get(create.channelId)
    if (isDmThreadCached && cachedChannel) return fallback
    if (isGroupThreadCached && cached.channelName && cached.parentChannelName) return fallback
    if (
      !isDmThreadCached
      && !isGroupThreadCached
      && !create.parentChannelId
      && cachedChannel?.type !== "thread"
    ) {
      return fallback
    }
    const token = captureCommunityLiveSnapshotToken(queryClient)
    try {
      if (!cachedChannel) {
        await queryClient.query({
          ...channelMetadataOptions(queryClient, null, create.channelId),
          select: undefined,
        })
        assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
      }
      const channel = channels?.get(create.channelId)
      if (!channel) return fallback
      const parentId = channel.parentChannelId ?? create.parentChannelId ?? null
      let parent: ChannelRow | undefined = parentId ? channels?.get(parentId) : undefined
      if (!isDmThreadCached && parentId && parent?.type !== "dm" && (!parent || !parent.name)) {
        await queryClient.query({
          ...channelMetadataOptions(queryClient, null, parentId),
          select: undefined,
        })
        assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
        parent = channels?.get(parentId)
      }
      const kind = isDmThreadCached || parent?.type === "dm"
        ? "dm_thread"
        : parent?.type === "group_dm"
          ? "group_dm_thread"
          : null
      if (!kind) return fallback
      return buildSystemNotificationCandidate(create, bump, viewerUserId, {
        conversationKind: kind,
        channelName: channel.name,
        parentChannelName: kind === "dm_thread" ? null : parent?.name,
      })
    } catch {
      return fallback
    }
  }

  if (
    cached?.channelName
    && (cached.conversationKind !== "thread" || cached.parentChannelName)
  ) {
    return fallback
  }

  const token = captureCommunityLiveSnapshotToken(queryClient)
  try {
    await queryClient.query({
      ...channelMetadataOptions(queryClient, create.serverId, create.channelId),
      select: undefined,
    })
    assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
    const channel = getCommunityDbRegistry(queryClient)?.collections.channels.get(create.channelId)
    if (!channel) return fallback
    let parent: ChannelRow | undefined
    if (channel.parentChannelId) {
      parent = getCommunityDbRegistry(queryClient)?.collections.channels.get(channel.parentChannelId)
    }
    if (channel.parentChannelId && !parent?.name) {
      await queryClient.query({
        ...channelMetadataOptions(queryClient, create.serverId, channel.parentChannelId),
        select: undefined,
      })
      assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
      parent = getCommunityDbRegistry(queryClient)?.collections.channels.get(channel.parentChannelId)
    }

    return buildSystemNotificationCandidate(create, bump, viewerUserId, {
      conversationKind: channel.parentChannelId ? "thread" : "channel",
      serverName: cached?.serverName,
      channelName: channel.name,
      parentChannelName: parent?.name,
    })
  } catch {
    return fallback
  }
}
