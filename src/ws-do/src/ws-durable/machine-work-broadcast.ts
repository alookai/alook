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

const WORK_MESSAGE_PREVIEW_BUDGETS = [32_000, 12_000, 4_000, 512] as const

function buildWorkMessageCreateEvent(
  channelId: string,
  message: BroadcastableWorkMessage,
  opts: {
    attachments: CommunityMessageCreate["message"]["attachments"]
    clientNonce: string | null
    parsedEmbeds?: unknown[]
    primaryEmbed?: WorkTurnEmbed
  },
): CommunityMessageCreate | null {
  if (!message.authorProfile) return null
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
  return encoded.ok ? msgEvent : null
}

export function buildAssistantWorkMessageEvent(
  channelId: string,
  message: BroadcastableWorkMessage,
  attachments?: CommunityMessageCreate["message"]["attachments"],
): CommunityMessageCreate | null {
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
  return buildWorkMessageCreateEvent(channelId, message, {
    attachments: attachments ?? [],
    clientNonce: null,
    parsedEmbeds,
    primaryEmbed,
  })
}

export function buildUserWorkMessageEvent(
  channelId: string,
  message: BroadcastableWorkMessage,
  attachments?: WorkAttachmentRef[],
  clientNonce?: string | null,
): CommunityMessageCreate | null {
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
  return buildWorkMessageCreateEvent(channelId, message, {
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

export function buildQueuedWorkSendPayload(
  popped: NonNullable<Awaited<ReturnType<typeof queries.communityWorkThread.popAndStartQueuedWorkTurn>>>,
  turnId: string,
) {
  const ownerProfile = popped.message.authorProfile?.resourceProfile
  const ownerName = ownerProfile?.name?.trim()
  const ownerDisc = ownerProfile?.discriminator?.trim()
  const queuedOwnerHandle = ownerName && ownerDisc ? `${ownerName}#${ownerDisc}` : undefined
  return {
    type: "work:send" as const,
    channelId: popped.thread.channelId,
    turnId,
    cwd: popped.thread.cwd,
    runtime: popped.thread.runtime,
    model: popped.thread.model,
    effort: popped.thread.effort,
    externalSessionId: popped.thread.externalSessionId,
    prompt: popped.prompt.content,
    ...(popped.prompt.attachments?.length ? { attachments: popped.prompt.attachments } : {}),
    ...(queuedOwnerHandle
      ? { ownerHandle: queuedOwnerHandle, sender: { role: "owner" as const, handle: queuedOwnerHandle } }
      : {}),
  }
}

const WORK_UPLINK_TYPES = new Set([
  "work:session",
  "work:stream",
  "work:waiting_input",
  "work:reconcile",
  "work:turn_done",
  "work:check_cwd_result",
  "work:list_dirs_result",
])

export function isWorkUplinkType(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") return false
  return WORK_UPLINK_TYPES.has((parsed as { type?: string }).type ?? "")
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
    createdAt?: string
    allowEnroll?: boolean
  },
): Promise<void> {
  try {
    const mentionedSet = new Set<string>()
    const [enrolled, allNotifyIds] = await Promise.all([
      params.scanText.includes("@")
      && typeof queries.communityWorkThread?.enrollAndExtractOwnerBotMentions === "function"
        ? queries.communityWorkThread.enrollAndExtractOwnerBotMentions(db, {
            channelId: params.channelId,
            ownerUserId: params.ownerUserId,
            messageId: params.messageId,
            messageSeq: params.seq,
            ...(params.createdAt ? { messageCreatedAt: params.createdAt } : {}),
            content: params.scanText,
            ...(params.allowEnroll === false ? { allowEnroll: false } : {}),
          })
        : Promise.resolve(null),
      typeof queries.communityWorkThread?.listWorkThreadAllNotifyBotIds === "function"
        ? queries.communityWorkThread.listWorkThreadAllNotifyBotIds(db, params.channelId, params.ownerUserId)
        : Promise.resolve([] as string[]),
    ])
    if (enrolled) {
      for (const id of enrolled.mentionedBotUserIds) mentionedSet.add(id)
    }
    const targetBotIds = new Set<string>([...mentionedSet, ...allNotifyIds])
    if (targetBotIds.size === 0) return
    if (typeof queries.communityBot?.findWakeCandidates !== "function") return
    const candidates = await queries.communityBot.findWakeCandidates(db, {
      recipients: [...targetBotIds],
      channelId: params.channelId,
      newSeq: params.seq,
    })
    let eligible = candidates.filter(
      (c) =>
        targetBotIds.has(c.botUserId)
        && (c.machineId === identity.machineId || c.allowRemoteMachines !== false),
    )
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

    const localCommands = byMachine.get(identity.machineId)
    let localTypingPromise: Promise<unknown> | null = null
    if (localCommands && localSockets) {
      let attempted = 0
      for (const socket of localSockets) {
        if (socket.readyState !== WebSocket.OPEN) continue
        for (const command of localCommands) {
          try {
            socket.send(JSON.stringify(command))
            attempted += 1
          } catch {}
        }
      }
      if (attempted > 0) localTypingPromise = broadcastWakeTyping(context, localCommands)
    }

    const remoteEntries = [...byMachine.entries()].filter(([machineId]) => machineId !== identity.machineId)
    const pendingDispatches: Promise<unknown>[] = localTypingPromise ? [localTypingPromise] : []
    if (remoteEntries.length > 0) {
      let doNamesByMachine = new Map<string, string[]>()
      if (remoteEntries.length === 1 && typeof queries.communityMachine?.getActiveDoNamesForMachine === "function") {
        const onlyId = remoteEntries[0]![0]
        doNamesByMachine.set(onlyId, await queries.communityMachine.getActiveDoNamesForMachine(db, onlyId))
      } else if (typeof queries.communityMachine?.getActiveDoNamesForMachines === "function") {
        doNamesByMachine = await queries.communityMachine.getActiveDoNamesForMachines(
          db,
          remoteEntries.map(([id]) => id),
        )
      }
      for (const [targetMachineId, commands] of remoteEntries) {
        const bodyText = JSON.stringify({ commands })
        for (const doName of doNamesByMachine.get(targetMachineId) ?? []) {
          pendingDispatches.push(
            context.env.WS_DO.get(context.env.WS_DO.idFromName("community-machine:" + doName)).fetch(
              new Request("http://internal/forward-agent-wake-batch", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: bodyText,
              }),
            ),
          )
        }
      }
    }
    if (pendingDispatches.length > 0) await Promise.allSettled(pendingDispatches)
  } catch (err) {
    context.log.warn("work_thread_bot_wake_failed", {
      channelId: params.channelId,
      messageId: params.messageId,
      err: String(err),
    })
  }
}
