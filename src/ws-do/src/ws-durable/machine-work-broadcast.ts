import {
  WS_EVENTS,
  clampWorkTurnEmbed,
  encodeCommunityBrowserEvent,
  truncateUtf8,
  type CommunityMessageCreate,
  type WorkAttachmentRef,
  type WorkThreadSummary,
  type WorkTurnEmbed,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import type { WsDurableContext } from "./internal"
import { notifyUserDO } from "./presence-typing"

export type BroadcastableWorkMessage = {
  id: string
  seq: number
  authorId: string
  createdAt: string
  content: string
  embeds?: string | null
  clientNonce?: string | null
  authorProfile?: {
    resourceProfile: {
      id: string
      name: string
      discriminator: string
      avatar: string | null
      avatarVersion: number
    }
  } | null
}

export async function broadcastWorkThreadUpdated(
  context: WsDurableContext,
  userId: string,
  row: Parameters<typeof queries.communityWorkThread.toWorkThreadSummary>[0],
  overrides?: Partial<WorkThreadSummary>,
): Promise<void> {
  const summary = queries.communityWorkThread.toWorkThreadSummary(row)
  await notifyUserDO(context, userId, {
    type: WS_EVENTS.WORK_THREAD_UPDATED,
    channelId: row.channelId,
    thread: overrides ? { ...summary, ...overrides } : summary,
  })
}

export async function emitWorkUnreadBump(
  context: WsDurableContext,
  userId: string,
  channelId: string,
  opts?: { passive?: boolean },
): Promise<void> {
  await notifyUserDO(context, userId, {
    type: WS_EVENTS.UNREAD_BUMP,
    userId,
    channelId,
    ...(opts?.passive ? { passive: true } : {}),
  })
}
export async function broadcastAssistantWorkMessage(
  context: WsDurableContext,
  userId: string,
  channelId: string,
  message: BroadcastableWorkMessage,
  attachments?: CommunityMessageCreate["message"]["attachments"],
): Promise<void> {
  if (!message.authorProfile) return
  const profile = message.authorProfile.resourceProfile
  let parsedEmbeds: unknown[] | undefined
  if (message.embeds) {
    try {
      const raw = JSON.parse(message.embeds) as unknown
      if (Array.isArray(raw)) parsedEmbeds = raw
    } catch { /* ignore malformed */ }
  }
  const buildMessageCreate = (content: string, embeds?: unknown[]): CommunityMessageCreate => ({
    type: WS_EVENTS.MESSAGE_CREATE,
    channelId,
    message: {
      id: message.id,
      channelId,
      seq: message.seq,
      authorId: message.authorId,
      authorName: profile.name,
      authorAvatar: profile.avatar,
      authorAvatarVersion: profile.avatarVersion,
      createdAt: message.createdAt,
      type: "chat",
      content,
      replyToId: null,
      clientNonce: null,
      attachments: attachments ?? [],
      ...(embeds ? { embeds } : {}),
    },
    profiles: [profile],
  })
  const primaryEmbed = parsedEmbeds?.[0] && typeof parsedEmbeds[0] === "object"
    ? (parsedEmbeds[0] as WorkTurnEmbed)
    : undefined
  const slimEmbed = primaryEmbed ? clampWorkTurnEmbed(primaryEmbed, 8_192) : undefined
  const minimalEmbed: WorkTurnEmbed | undefined = primaryEmbed
    ? clampWorkTurnEmbed({ ...primaryEmbed, blocks: [] }, 1_024)
    : undefined
  let msgEvent = buildMessageCreate(message.content, parsedEmbeds)
  if (!encodeCommunityBrowserEvent(msgEvent).ok && slimEmbed) {
    msgEvent = buildMessageCreate(message.content, [slimEmbed])
  }
  if (!encodeCommunityBrowserEvent(msgEvent).ok) {
    const preservedEmbeds = minimalEmbed ? [minimalEmbed] : undefined
    for (const byteBudget of [32_000, 12_000, 4_000, 512]) {
      const preview = truncateUtf8(message.content, byteBudget)
      msgEvent = buildMessageCreate(preview, preservedEmbeds)
      if (encodeCommunityBrowserEvent(msgEvent).ok) break
    }
  }
  if (encodeCommunityBrowserEvent(msgEvent).ok) {
    await notifyUserDO(context, userId, msgEvent)
  }
}

export async function broadcastUserWorkMessage(
  context: WsDurableContext,
  userId: string,
  channelId: string,
  message: BroadcastableWorkMessage,
  attachments?: WorkAttachmentRef[],
  clientNonce?: string | null,
): Promise<void> {
  if (!message.authorProfile) return
  const profile = message.authorProfile.resourceProfile
  const formattedAttachments = attachments?.map((att) => ({
    id: att.id,
    name: att.filename,
    url: `/api/community/channels/${channelId}/attachments/${att.id}`,
    thumbnailUrl: null,
    contentType: att.contentType,
    sizeBytes: att.size,
    width: null,
    height: null,
  })) ?? []
  const buildUserEvent = (content: string): CommunityMessageCreate => ({
    type: WS_EVENTS.MESSAGE_CREATE,
    channelId,
    message: {
      id: message.id,
      channelId,
      seq: message.seq,
      authorId: message.authorId,
      authorName: profile.name,
      authorAvatar: profile.avatar,
      authorAvatarVersion: profile.avatarVersion,
      createdAt: message.createdAt,
      type: "chat",
      content,
      replyToId: null,
      clientNonce: clientNonce ?? null,
      attachments: formattedAttachments,
    },
    profiles: [profile],
  })
  let userMsgEvent = buildUserEvent(message.content)
  if (!encodeCommunityBrowserEvent(userMsgEvent).ok) {
    for (const byteBudget of [32_000, 12_000, 4_000, 512]) {
      userMsgEvent = buildUserEvent(truncateUtf8(message.content, byteBudget))
      if (encodeCommunityBrowserEvent(userMsgEvent).ok) break
    }
  }
  if (encodeCommunityBrowserEvent(userMsgEvent).ok) {
    await notifyUserDO(context, userId, userMsgEvent)
  }
}
