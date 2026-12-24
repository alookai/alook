import {
  buildCommunityNotificationCopy,
  isDesktop,
  tauriInvoke,
  type CommunityMessageCreate,
  type CommunityUnreadBump,
} from "@alook/shared"
import type { QueryClient } from "@tanstack/react-query"
import type { TauriWindow } from "@/lib/native-window-lifecycle"
import { channelMetadataOptions } from "@/lib/community/channels/channel-metadata"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import type { ChannelRow } from "@/lib/community-db/schema"
import {
  parseDesktopSystemNotificationActivation,
  type DesktopSystemNotificationActivation,
  type DesktopSystemNotificationTarget,
} from "./system-notification-route"

export function traceNotificationDiagnostic(stage: string, data: Record<string, unknown>) {
  if (process.env.NODE_ENV !== "development"
    || process.env.NEXT_PUBLIC_ALOOK_NOTIFICATION_DIAGNOSTICS !== "208" || !isDesktop()) return
  try { console.info("ALOOK208", JSON.stringify({ stage, timeMs: Date.now(), data })) } catch {}
}

export type DesktopSystemNotificationCandidate = {
  viewerUserId: string
  title: string
  body: string
  target: DesktopSystemNotificationTarget
}

type DesktopSystemNotificationConversation = {
  conversationKind: "dm" | "dm_thread" | "group_dm" | "group_dm_thread" | "channel" | "thread"
  serverName?: string | null
  channelName?: string | null
  parentChannelName?: string | null
}

function collectionConversation(
  create: CommunityMessageCreate,
  viewerUserId: string,
  queryClient: QueryClient,
): DesktopSystemNotificationConversation | null {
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
          channelName: channel?.name,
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

export function buildDesktopSystemNotificationCandidate(
  create: CommunityMessageCreate,
  bump: CommunityUnreadBump,
  viewerUserId: string | null,
  conversation: DesktopSystemNotificationConversation | null = null,
): DesktopSystemNotificationCandidate | null {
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
  const copy = buildCommunityNotificationCopy({
    conversationKind: create.serverId
      ? (conversation?.conversationKind === "thread" ? "thread" : "channel")
      : isDmThread
        ? "dm"
        : (conversation?.conversationKind === "group_dm" || conversation?.conversationKind === "group_dm_thread"
            ? conversation.conversationKind
            : "dm"),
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
  const sidechatTopic = isDmThread ? conversation?.channelName?.trim() || "" : ""
  const title = isDmThread && sidechatTopic && sidechatTopic.toLowerCase() !== "sidechat"
    ? `${copy.title} · ${sidechatTopic}`
    : copy.title

  return {
    viewerUserId,
    ...copy,
    title,
    target,
  }
}

export async function resolveDesktopSystemNotificationCandidate(
  create: CommunityMessageCreate,
  bump: CommunityUnreadBump,
  viewerUserId: string | null,
  queryClient: QueryClient,
): Promise<DesktopSystemNotificationCandidate | null> {
  const cached = viewerUserId
    ? collectionConversation(create, viewerUserId, queryClient)
    : null
  const fallback = buildDesktopSystemNotificationCandidate(create, bump, viewerUserId, cached)
  if (!fallback || !viewerUserId) return fallback

  if (!create.serverId) {
    if (cached?.conversationKind === "dm_thread") {
      if (cached.channelName) return fallback
      const token = captureCommunityLiveSnapshotToken(queryClient)
      try {
        await queryClient.query({ ...channelMetadataOptions(queryClient, null, create.channelId), select: undefined })
        assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
        const channel = getCommunityDbRegistry(queryClient)?.collections.channels.get(create.channelId)
        if (!channel) return fallback
        return buildDesktopSystemNotificationCandidate(create, bump, viewerUserId, {
          conversationKind: "dm_thread",
          channelName: channel.name,
          parentChannelName: null,
        })
      } catch {
        return fallback
      }
    }
    const isDirectThread = cached?.conversationKind === "group_dm_thread" || Boolean(create.parentChannelId)
    if (!isDirectThread) return fallback
    if (cached?.conversationKind === "group_dm_thread" && cached.channelName && cached.parentChannelName) return fallback
    const token = captureCommunityLiveSnapshotToken(queryClient)
    try {
      await queryClient.query({ ...channelMetadataOptions(queryClient, null, create.channelId), select: undefined })
      assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
      const channel = getCommunityDbRegistry(queryClient)?.collections.channels.get(create.channelId)
      if (!channel) return fallback
      const parentId = channel.parentChannelId ?? create.parentChannelId ?? null
      let parent: ChannelRow | undefined = parentId
        ? getCommunityDbRegistry(queryClient)?.collections.channels.get(parentId)
        : undefined
      if (parent?.type === "dm") {
        return buildDesktopSystemNotificationCandidate(create, bump, viewerUserId, {
          conversationKind: "dm_thread",
          channelName: channel.name,
          parentChannelName: null,
        })
      }
      if (parentId && !parent?.name) {
        await queryClient.query({ ...channelMetadataOptions(queryClient, null, parentId), select: undefined })
        assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
        parent = getCommunityDbRegistry(queryClient)?.collections.channels.get(parentId)
      }
      if (parent?.type === "dm") {
        return buildDesktopSystemNotificationCandidate(create, bump, viewerUserId, {
          conversationKind: "dm_thread",
          channelName: channel.name,
          parentChannelName: null,
        })
      }
      return buildDesktopSystemNotificationCandidate(create, bump, viewerUserId, {
        conversationKind: "group_dm_thread",
        channelName: channel.name,
        parentChannelName: parent?.name,
      })
    } catch {
      return fallback
    }
  }

  if (
    cached?.channelName
    && (cached.conversationKind !== "thread" || cached.parentChannelName)
  ) return fallback

  const token = captureCommunityLiveSnapshotToken(queryClient)
  try {
    await queryClient.query({ ...channelMetadataOptions(queryClient, create.serverId, create.channelId), select: undefined })
    assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
    const channel = getCommunityDbRegistry(queryClient)?.collections.channels.get(create.channelId)
    if (!channel) return fallback
    let parent: ChannelRow | undefined
    if (channel.parentChannelId) parent = getCommunityDbRegistry(queryClient)?.collections.channels.get(channel.parentChannelId)
    if (channel.parentChannelId && !parent?.name) {
      await queryClient.query({ ...channelMetadataOptions(queryClient, create.serverId, channel.parentChannelId), select: undefined })
      assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
      parent = getCommunityDbRegistry(queryClient)?.collections.channels.get(channel.parentChannelId)
    }

    return buildDesktopSystemNotificationCandidate(create, bump, viewerUserId, {
      conversationKind: channel.parentChannelId ? "thread" : "channel",
      serverName: cached?.serverName,
      channelName: channel.name,
      parentChannelName: parent?.name,
    })
  } catch {
    return fallback
  }
}

export async function showDesktopSystemNotification(
  candidate: DesktopSystemNotificationCandidate,
): Promise<void> {
  if (!isDesktop()) return
  const presentation = (typeof window !== "undefined"
    ? (window as Window & { alookNativeNotificationPresentationV1?: (identity: unknown) => boolean })
        .alookNativeNotificationPresentationV1
    : undefined)
  if (presentation?.({
    viewerUserId: candidate.viewerUserId,
    targetId: candidate.target.channelId,
  }) === true) {
    return
  }
  await tauriInvoke("desktop_system_notification_show", { candidate })
}

export async function listenDesktopSystemNotificationActivations(
  ready: () => void,
): Promise<() => void> {
  const Channel = (window as TauriWindow).__TAURI__?.core?.Channel
  if (!Channel) throw new Error("native_bridge_unavailable")
  const channel = new Channel()
  channel.onmessage = ready
  const registrationId = await tauriInvoke<number>("desktop_system_notification_listen", { channel })
  return () => {
    void tauriInvoke("desktop_system_notification_unlisten", { registrationId }).catch(() => undefined)
  }
}

export async function peekDesktopSystemNotificationActivation(): Promise<DesktopSystemNotificationActivation | null> {
  const value = await tauriInvoke<unknown>("desktop_system_notification_peek_activation")
  return parseDesktopSystemNotificationActivation(value)
}

export async function ackDesktopSystemNotificationActivation(notificationId: string): Promise<void> {
  await tauriInvoke("desktop_system_notification_ack_activation", { notificationId })
}

export async function clearDesktopSystemNotificationsForViewer(viewerUserId: string): Promise<void> {
  if (!isDesktop()) return
  await tauriInvoke("desktop_system_notification_clear_viewer", { viewerUserId })
}

export async function dismissDesktopSystemNotification(notificationId: string): Promise<void> {
  traceNotificationDiagnostic("invoke.id.start", { notificationId })
  try {
    await tauriInvoke("desktop_system_notification_dismiss", { notificationId })
    traceNotificationDiagnostic("invoke.id.ok", { notificationId })
  } catch (error) {
    traceNotificationDiagnostic("invoke.id.error", { notificationId, errorType: typeof error,
      nativeError: typeof error === "string" ? error : null })
    throw error
  }
}

export async function dismissDesktopSystemNotificationConversation(
  viewerUserId: string,
  target: { kind: "server"; serverId: string; channelId: string } | { kind: "dm"; channelId: string },
): Promise<void> {
  traceNotificationDiagnostic("invoke.conversation.start", { viewerUserId, target })
  try {
    await tauriInvoke("desktop_system_notification_dismiss_conversation", { viewerUserId, target })
    traceNotificationDiagnostic("invoke.conversation.ok", { viewerUserId, target })
  } catch (error) {
    traceNotificationDiagnostic("invoke.conversation.error", { viewerUserId, target, errorType: typeof error,
      nativeError: typeof error === "string" ? error : null })
    throw error
  }
}
