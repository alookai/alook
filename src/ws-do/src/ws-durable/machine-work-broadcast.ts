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
const WORK_MESSAGE_PREVIEW_BUDGETS = [32_000, 12_000, 4_000, 512] as const

async function broadcastWorkMessageCreate(
  context: WsDurableContext,
  userId: string,
  channelId: string,
  message: BroadcastableWorkMessage,
  opts: {
    attachments: CommunityMessageCreate["message"]["attachments"]
    clientNonce: string | null
    parsedEmbeds?: unknown[]
    primaryEmbed?: WorkTurnEmbed
  },
): Promise<void> {
  if (!message.authorProfile) return
  const profile = message.authorProfile.resourceProfile
  const buildEvent = (content: string, embeds?: unknown[]): CommunityMessageCreate => ({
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
      clientNonce: opts.clientNonce,
      attachments: opts.attachments,
      ...(embeds ? { embeds } : {}),
    },
    profiles: [profile],
  })
  let msgEvent = buildEvent(message.content, opts.parsedEmbeds)
  let encoded = encodeCommunityBrowserEvent(msgEvent)
  if (!encoded.ok && opts.primaryEmbed) {
    msgEvent = buildEvent(message.content, [clampWorkTurnEmbed(opts.primaryEmbed, 8_192)])
    encoded = encodeCommunityBrowserEvent(msgEvent)
  }
  if (!encoded.ok) {
    const preservedEmbeds = opts.primaryEmbed
      ? [clampWorkTurnEmbed({ ...opts.primaryEmbed, blocks: [] }, 1_024)]
      : undefined
    for (const byteBudget of WORK_MESSAGE_PREVIEW_BUDGETS) {
      msgEvent = buildEvent(truncateUtf8(message.content, byteBudget), preservedEmbeds)
      encoded = encodeCommunityBrowserEvent(msgEvent)
      if (encoded.ok) break
    }
  }
  if (encoded.ok) {
    await notifyUserDO(context, userId, msgEvent, encoded.body)
  }
}

export async function broadcastAssistantWorkMessage(
  context: WsDurableContext,
  userId: string,
  channelId: string,
  message: BroadcastableWorkMessage,
  attachments?: CommunityMessageCreate["message"]["attachments"],
): Promise<void> {
  let parsedEmbeds: unknown[] | undefined
  if (message.embeds) {
    try {
      const raw = JSON.parse(message.embeds) as unknown
      if (Array.isArray(raw)) parsedEmbeds = raw
    } catch { /* ignore malformed */ }
  }
  const primaryEmbed = parsedEmbeds?.[0] && typeof parsedEmbeds[0] === "object"
    ? (parsedEmbeds[0] as WorkTurnEmbed)
    : undefined
  await broadcastWorkMessageCreate(context, userId, channelId, message, {
    attachments: attachments ?? [],
    clientNonce: null,
    parsedEmbeds,
    primaryEmbed,
  })
}

export async function broadcastUserWorkMessage(
  context: WsDurableContext,
  userId: string,
  channelId: string,
  message: BroadcastableWorkMessage,
  attachments?: WorkAttachmentRef[],
  clientNonce?: string | null,
): Promise<void> {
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
  await broadcastWorkMessageCreate(context, userId, channelId, message, {
    attachments: formattedAttachments,
    clientNonce: clientNonce ?? null,
  })
}
