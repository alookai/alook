import {
  WORK_SERVER,
  WS_EVENTS,
  clampWorkTurnEmbed,
  encodeCommunityBrowserEvent,
  formatRef,
  truncateUtf8,
  type CommunityMessageCreate,
  type HostCommand,
  type WorkAttachmentRef,
  type WorkThreadSummary,
  type WorkTurnBlock,
  type WorkTurnEmbed,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { buildUnreadWakeCommandFromResolved } from "@alook/shared/wake-dispatch"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import { broadcastWakeTyping } from "./machine-control"
import { notifyUserDO } from "./presence-typing"
import { notifyUserDOBatch } from "./user-broadcast-batch"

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

export function buildWorkThreadUpdatedEvent(
  row: Parameters<typeof queries.communityWorkThread.toWorkThreadSummary>[0],
  overrides?: Partial<WorkThreadSummary>,
) {
  const summary = queries.communityWorkThread.toWorkThreadSummary(row)
  return {
    type: WS_EVENTS.WORK_THREAD_UPDATED,
    channelId: row.channelId,
    thread: overrides ? { ...summary, ...overrides } : summary,
  }
}

export async function broadcastWorkThreadUpdated(
  context: WsDurableContext,
  userId: string,
  row: Parameters<typeof queries.communityWorkThread.toWorkThreadSummary>[0],
  overrides?: Partial<WorkThreadSummary>,
): Promise<void> {
  await notifyUserDO(context, userId, buildWorkThreadUpdatedEvent(row, overrides))
}

export function buildWorkUnreadBumpEvent(
  userId: string,
  channelId: string,
  opts?: { passive?: boolean },
) {
  return {
    type: WS_EVENTS.UNREAD_BUMP,
    userId,
    channelId,
    ...(opts?.passive ? { passive: true } : {}),
  }
}

export async function emitWorkUnreadBump(
  context: WsDurableContext,
  userId: string,
  channelId: string,
  opts?: { passive?: boolean },
): Promise<void> {
  await notifyUserDO(context, userId, buildWorkUnreadBumpEvent(userId, channelId, opts))
}

export async function flushUserEventBatches(
  context: WsDurableContext,
  eventsByUser: ReadonlyMap<string, readonly unknown[]>,
): Promise<void> {
  if (eventsByUser.size === 0) return
  await Promise.all(
    [...eventsByUser.entries()].map(([ownerUserId, events]) =>
      notifyUserDOBatch(context, ownerUserId, events),
    ),
  )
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

export async function loadAssistantWorkAttachments(
  db: Database,
  channelId: string,
  messageId: string,
  attachmentIds: readonly string[] | undefined,
): Promise<CommunityMessageCreate["message"]["attachments"] | undefined> {
  if (!attachmentIds || attachmentIds.length === 0) return undefined
  const rows = await queries.communityAttachment.listMessageAttachments(db, messageId)
  if (rows.length === 0) return undefined
  return rows.map((row) => ({
    id: row.id,
    name: row.filename,
    url: `/api/community/channels/${channelId}/attachments/${row.id}`,
    thumbnailUrl: row.thumbnailR2Key
      ? `/api/community/channels/${channelId}/attachments/${row.id}/thumbnail`
      : null,
    contentType: row.contentType ?? "application/octet-stream",
    sizeBytes: row.size ?? 0,
    width: row.width ?? null,
    height: row.height ?? null,
  }))
}

export function extractTrailingWorkTextForMentions(
  blocks: readonly WorkTurnBlock[] | undefined,
  fallbackText: string,
): string {
  if (!blocks || blocks.length === 0) return fallbackText
  const trailing: string[] = []
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]!
    if (block.kind !== "text") break
    trailing.push(block.text)
  }
  return trailing.reverse().join("\n")
}

export async function notifyWorkMentions(
  context: WsDurableContext,
  db: Database,
  identity: CommunityMachineIdentity,
  localSockets: ReadonlySet<WebSocket> | null,
  params: {
    channelId: string
    ownerUserId: string
    messageId: string
    seq: number
    authorId: string
    scanText: string
  },
): Promise<void> {
  try {
    const mentionedSet = new Set<string>()
    if (
      params.scanText.includes("@")
      && typeof queries.communityWorkThread?.enrollAndExtractOwnerBotMentions === "function"
    ) {
      const enrolled = await queries.communityWorkThread.enrollAndExtractOwnerBotMentions(db, {
        channelId: params.channelId,
        ownerUserId: params.ownerUserId,
        messageId: params.messageId,
        content: params.scanText,
      })
      for (const id of enrolled.mentionedBotUserIds) mentionedSet.add(id)
    }
    const allNotifyIds =
      typeof queries.communityWorkThread?.listWorkThreadAllNotifyBotIds === "function"
        ? await queries.communityWorkThread.listWorkThreadAllNotifyBotIds(db, params.channelId, params.ownerUserId)
        : []
    const targetBotIds = new Set<string>([...mentionedSet, ...allNotifyIds])
    if (targetBotIds.size === 0) return
    if (typeof queries.communityBot?.findWakeCandidates !== "function") return
    const candidates = await queries.communityBot.findWakeCandidates(db, {
      recipients: [...targetBotIds],
      channelId: params.channelId,
      newSeq: params.seq,
    })
    let eligible = candidates.filter((c) => targetBotIds.has(c.botUserId))
    if (eligible.length === 0) return
    if (typeof queries.communityNotificationEligibility?.loadNotificationSettingLookupsForUsers === "function") {
      const lookups = await queries.communityNotificationEligibility.loadNotificationSettingLookupsForUsers(
        db,
        eligible.map((c) => c.botUserId),
      )
      if (lookups instanceof Map) {
        eligible = eligible.filter((c) => lookups.get(c.botUserId)?.byChannelId.get(params.channelId) !== "nothing")
        if (eligible.length === 0) return
      }
    }

    const channelRef = formatRef({ server: WORK_SERVER, channel: params.channelId })
    const byMachine = new Map<string, HostCommand[]>()
    for (const candidate of eligible) {
      const built = await buildUnreadWakeCommandFromResolved({
        botUserId: candidate.botUserId,
        name: candidate.name,
        discriminator: candidate.discriminator,
        ownerUserId: candidate.ownerUserId ?? null,
        machineId: candidate.machineId,
        runtime: candidate.runtime,
        modelName: candidate.modelName ?? null,
        reasoningEffort: candidate.reasoningEffort ?? null,
        runtimeConfigRevision: candidate.runtimeConfigRevision ?? 0,
        messageId: params.messageId,
        channelId: params.channelId,
        channel: channelRef,
        seq: params.seq,
        authorId: params.authorId,
        isMention: mentionedSet.has(candidate.botUserId),
      })
      const list = byMachine.get(built.machineId) ?? []
      list.push(built.command)
      byMachine.set(built.machineId, list)
    }

    for (const [targetMachineId, commands] of byMachine) {
      if (targetMachineId === identity.machineId) {
        if (!localSockets) continue
        let attempted = 0
        for (const socket of localSockets) {
          if (socket.readyState !== WebSocket.OPEN) continue
          for (const command of commands) {
            try {
              socket.send(JSON.stringify(command))
              attempted += 1
            } catch {}
          }
        }
        if (attempted > 0) await broadcastWakeTyping(context, commands)
        continue
      }
      if (typeof queries.communityMachine?.getActiveDoNamesForMachine !== "function") continue
      const doNames = await queries.communityMachine.getActiveDoNamesForMachine(db, targetMachineId)
      const bodyText = JSON.stringify({ commands })
      await Promise.allSettled(
        doNames.map((doName) =>
          context.env.WS_DO.get(context.env.WS_DO.idFromName("community-machine:" + doName)).fetch(
            new Request("http://internal/forward-agent-wake-batch", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: bodyText,
            }),
          ),
        ),
      )
    }
  } catch (err) {
    context.log.warn("work_thread_bot_wake_failed", {
      channelId: params.channelId,
      messageId: params.messageId,
      err: String(err),
    })
  }
}
