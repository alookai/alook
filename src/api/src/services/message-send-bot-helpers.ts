import { buildDecisionCardEmbed, createLogger, DECISION_CARD_MESSAGE_TYPE, formatDecisionCardSummary, formatHandle, parseNameAndTag, toDecisionCardAgentPayload, WS_EVENTS, type AgentWakeCommand, type DecisionCardAgentPayload, type DecisionCardAssignee, type DecisionCardInput, type WorkAttachmentRef } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { broadcastToUserSafe, type ApiFanoutDeps } from "./fanout"
import type { ApiMessageTarget } from "./message-create"
import { generateApiId } from "./member-dto"
import {
  buildLocalMachineWakeCommands,
  type ApiDispatchDeps,
  type ApiLocalWakeContext,
} from "./message-dispatcher"
import { readCommunityResourceProfiles } from "./message-payload"
import type { ApiRateLimitEnv } from "./rate-limit"
import { dispatchWorkCommand } from "./work-thread"

const log = createLogger({ service: "api-community-message-send" })

export interface ApiMessageSendEnv extends ApiRateLimitEnv {
  COMMUNITY_MEDIA?: R2Bucket
}

export interface ApiMessageSendDeps extends ApiDispatchDeps {
  env: ApiDispatchDeps["env"] & ApiMessageSendEnv
}

function normalizeDocEtag(etag: string): string {
  return etag.trim().replace(/^W\//, "").replace(/^"+|"+$/g, "")
}

async function headDocMetadataFromR2(
  env: Pick<ApiMessageSendEnv, "COMMUNITY_MEDIA">,
  pageId: string,
): Promise<{ etag: string; excerpt?: string; title?: string } | null> {
  if (!env.COMMUNITY_MEDIA) return null
  const head = await env.COMMUNITY_MEDIA.head(`docs/${pageId}/content.md`)
  if (!head) return null
  const meta = head.customMetadata ?? {}
  return {
    etag: normalizeDocEtag(head.etag || head.httpEtag || ""),
    ...(meta.excerpt ? { excerpt: meta.excerpt } : {}),
    ...(meta.title ? { title: meta.title } : {}),
  }
}

export async function preparePagePublication(
  db: Database,
  botId: string,
  pageId: string,
  env?: Pick<ApiMessageSendEnv, "COMMUNITY_MEDIA">,
) {
  const page = await queries.communityPage.getHouseholdResource(db, pageId, botId)
  if (!page) return { ok: false as const, status: 404, error: "Page not found" }
  const docMeta = page.type === "docs" && env ? await headDocMetadataFromR2(env, page.id) : null
  const embed = {
    kind: "alook_page" as const,
    id: page.id,
    type: page.type,
    title: page.title,
    ...(docMeta?.excerpt ? { excerpt: docMeta.excerpt } : {}),
  }
  return {
    ok: true as const,
    embeds: JSON.stringify([embed]),
    statements: (messageId: string) => [
      queries.communityPage.pageBindingStatement(db, { id: page.id, messageId, authorId: botId }),
    ],
  }
}

export type ApiPreparedBotDecisionCard =
  | {
      ok: true
      content: string
      embeds: string
      type: typeof DECISION_CARD_MESSAGE_TYPE
      explicitMentionedUserIds: string[]
      questionPayload: DecisionCardAgentPayload
    }
  | { ok: false; status: 400; error: string }

function parseMentionHandle(
  raw: string,
): { name: string; discriminator: string; key: string } | null {
  const trimmed = raw.trim()
  const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed
  const parsed = parseNameAndTag(withoutAt)
  if (!parsed) return null
  return {
    name: parsed.name,
    discriminator: parsed.discriminator,
    key: `${parsed.name.toLowerCase()}#${parsed.discriminator}`,
  }
}

export async function prepareBotDecisionCard(
  db: Database,
  target: ApiMessageTarget,
  question: DecisionCardInput,
): Promise<ApiPreparedBotDecisionCard> {
  if (target.kind === "forum") {
    return {
      ok: false,
      status: 400,
      error: "decision cards cannot open a forum post; send inside the post thread instead",
    }
  }
  if (target.kind === "work_thread") {
    return {
      ok: false,
      status: 400,
      error: "decision cards are not supported in work threads",
    }
  }

  let assignees: DecisionCardAssignee[] = []
  let explicitMentionedUserIds: string[] = []

  if (target.kind === "dm") {
    const profiles = await withD1Retry(
      () => readCommunityResourceProfiles(db, [target.otherUserId], { kind: "dm", viewerId: "" }),
      { route: "decision-card:dm-peer" },
    )
    const peer = profiles[0]
    const handle =
      peer?.name && peer.discriminator
        ? formatHandle(peer.name, peer.discriminator)
        : target.otherUserId
    assignees = [{ userId: target.otherUserId, handle }]
  } else if (question.mentions && question.mentions.length > 0) {
    const parsedMentions: Array<{ raw: string; name: string; discriminator: string; key: string }> =
      []
    for (const rawMention of question.mentions) {
      const parsed = parseMentionHandle(rawMention)
      if (!parsed) {
        return {
          ok: false,
          status: 400,
          error: `mention "${rawMention}" must be a handle like "@alice#0001"`,
        }
      }
      parsedMentions.push({ raw: rawMention, ...parsed })
    }

    const isGroupScoped =
      target.kind === "group_dm" || (target.kind === "thread" && target.serverId === null)
    const groupAnchorId = target.kind === "thread" ? target.parentChannelId : target.channelId
    const candidates = await withD1Retry(
      () =>
        isGroupScoped
          ? queries.communityGroupDm.findGroupDmMembersByHandles(db, groupAnchorId, parsedMentions)
          : queries.communityMember.findServerMembersByHandles(
              db,
              target.serverId!,
              parsedMentions,
            ),
      { route: "decision-card:find-members-by-handles" },
    )
    const visibleUserIds = await withD1Retry(
      () =>
        queries.communityChannel.filterChannelVisibleUserIds(
          db,
          target.channelId,
          candidates.map((candidate) => candidate.userId),
        ),
      { route: "decision-card:filter-channel-visible" },
    )

    const byHandle = new Map<string, DecisionCardAssignee>()
    for (const member of candidates) {
      if (!visibleUserIds.has(member.userId)) continue
      const handle = formatHandle(member.userName, member.discriminator)
      const key = handle.toLowerCase()
      if (!byHandle.has(key)) byHandle.set(key, { userId: member.userId, handle })
    }

    const seen = new Set<string>()
    for (const mention of parsedMentions) {
      const match = byHandle.get(mention.key)
      if (!match) {
        return {
          ok: false,
          status: 400,
          error: `mention "${mention.raw}" is not a member of this channel`,
        }
      }
      if (!seen.has(match.userId)) {
        seen.add(match.userId)
        assignees.push(match)
      }
    }
    explicitMentionedUserIds = assignees.map((assignee) => assignee.userId)
  }

  const embed = buildDecisionCardEmbed(question, assignees)
  return {
    ok: true,
    content: formatDecisionCardSummary(embed),
    embeds: JSON.stringify([embed]),
    type: DECISION_CARD_MESSAGE_TYPE,
    explicitMentionedUserIds,
    questionPayload: toDecisionCardAgentPayload(embed),
  }
}

export async function resolveBotLocalWakes(
  db: Database,
  botUserId: string,
  messageId: string,
  localMachineId?: string,
  verifiedBotBinding?: { machineId: string; isActive: boolean },
  authorKind: "bot" | "human" = "bot",
  prefetched?: {
    candidateBotIds: readonly string[]
    context: Omit<ApiLocalWakeContext, "candidateBotIds">
  },
): Promise<AgentWakeCommand[] | undefined> {
  if (!localMachineId) return undefined
  try {
    if (prefetched) {
      if (prefetched.candidateBotIds.length === 0) return undefined
      const wakes = await buildLocalMachineWakeCommands(db, messageId, localMachineId, {
        ...prefetched.context,
        candidateBotIds: prefetched.candidateBotIds,
      })
      return wakes.length > 0 ? wakes : undefined
    }
    if (authorKind === "human") {
      const owned = await queries.communityMachine.getMachineByIdForUser(db, botUserId, localMachineId)
      if (!owned) return undefined
    } else {
      const binding = verifiedBotBinding ?? (await queries.communityBot.getBotBinding(db, botUserId))
      if (!binding || !binding.isActive || binding.machineId !== localMachineId) return undefined
    }
    const wakes = await buildLocalMachineWakeCommands(db, messageId, localMachineId)
    return wakes.length > 0 ? wakes : undefined
  } catch (err) {
    log.warn("bot_local_wakes_failed", { messageId, err: String(err) })
    return undefined
  }
}

export function toWorkAttachmentRefs(
  attachments: ReadonlyArray<{ id: string; filename: string; contentType?: string | null; size?: number | null }> | undefined,
): WorkAttachmentRef[] {
  return (attachments ?? []).map((att) => ({
    id: att.id,
    filename: att.filename,
    contentType: att.contentType ?? "application/octet-stream",
    size: att.size ?? 0,
  }))
}

export function formatWorkActorHandle(
  actor: { name?: string | null; discriminator?: string | null } | null | undefined,
): string | undefined {
  return actor?.name ? formatHandle(actor.name, actor.discriminator ?? "0000") : undefined
}

export function broadcastWorkThreadUpdated(
  deps: ApiFanoutDeps,
  ownerUserId: string,
  channelId: string,
  thread: Parameters<typeof queries.communityWorkThread.toWorkThreadSummary>[0],
): Promise<void> {
  return broadcastToUserSafe(deps, ownerUserId, {
    type: WS_EVENTS.WORK_THREAD_UPDATED,
    channelId,
    thread: queries.communityWorkThread.toWorkThreadSummary(thread),
  })
}

export async function autoWakeWorkThreadForBotMessage(
  deps: ApiMessageSendDeps,
  input: {
    channelId: string
    messageId?: string
    botUserId: string
    authorResourceProfile?: { name: string; discriminator: string }
    content: string
    attachments?: ReadonlyArray<{ id: string; filename: string; contentType?: string | null; size?: number | null }>
  },
): Promise<void> {
  const { db, env } = deps
  const { channelId, botUserId, content } = input
  const maxBotHops = queries.communityWorkThread.MAX_CONSECUTIVE_BOT_WORK_TURNS ?? 3
  try {
    const workThread = await queries.communityWorkThread.getWorkThreadByChannelId(db, channelId)
    if (!workThread || !workThread.machineId || (workThread.status === "waiting_input" && workThread.activeTurnId)) {
      return
    }
    const consecutiveBotTurns = await queries.communityWorkThread.countConsecutiveBotWorkTurnsSinceLastHuman(
      db,
      channelId,
      input.messageId ? { excludeMessageId: input.messageId } : undefined,
    )
    if (consecutiveBotTurns >= maxBotHops) return

    const ownerUserId = workThread.ownerUserId
    const [botUser, ownerUser, machine] = await Promise.all([
      input.authorResourceProfile
        ? Promise.resolve(input.authorResourceProfile)
        : queries.user.getUserSelf(db, botUserId),
      queries.user.getUserSelf(db, ownerUserId),
      queries.communityMachine.getMachineByIdForUser(db, ownerUserId, workThread.machineId),
    ])
    if (!machine || machine.status !== "online") return

    const rawBotHandle = formatWorkActorHandle(botUser) ?? botUserId
    const botHandle = rawBotHandle.replace(/[\r\n]+/g, " ").trim() || botUserId
    const botAttachments = toWorkAttachmentRefs(input.attachments)
    const sendBotSteer = async (activeTurnId: string) => {
      const mentionHandle = botHandle.startsWith("@") ? botHandle : `@${botHandle}`
      await dispatchWorkCommand(env, machine.id, {
        type: "work:steer",
        channelId,
        turnId: activeTurnId,
        steerId: generateApiId(),
        prompt: `[Bot ${mentionHandle} — NOT the owner]\n${content}`,
        ...(botAttachments.length > 0 ? { attachments: botAttachments } : {}),
      })
    }

    if (workThread.status === "running" && workThread.activeTurnId) {
      await sendBotSteer(workThread.activeTurnId)
      return
    }

    const turnId = generateApiId()
    const claimed = await queries.communityWorkThread.startWorkTurn(db, { channelId, ownerUserId, turnId })
    if (!claimed || !("thread" in claimed)) {
      const latest = await queries.communityWorkThread.getWorkThreadByChannelId(db, channelId)
      if (latest?.status === "running" && latest.activeTurnId) {
        await sendBotSteer(latest.activeTurnId)
      }
      return
    }

    const updated = claimed.thread
    const ownerHandle = formatWorkActorHandle(ownerUser)
    const [, dispatched] = await Promise.all([
      broadcastWorkThreadUpdated(deps, ownerUserId, channelId, updated),
      dispatchWorkCommand(env, machine.id, {
        type: "work:send",
        channelId,
        turnId,
        cwd: updated.cwd,
        runtime: updated.runtime,
        model: updated.model,
        effort: updated.effort,
        externalSessionId: updated.externalSessionId,
        prompt: content,
        ...(botAttachments.length > 0 ? { attachments: botAttachments } : {}),
        sender: { role: "bot", handle: botHandle, ...(botUser?.name ? { displayName: botUser.name } : {}) },
        ...(ownerHandle ? { ownerHandle } : {}),
      }),
    ])
    if (!dispatched.ok || dispatched.data.sent === 0) {
      const failed = await queries.communityWorkThread.failWorkTurn(db, {
        channelId,
        ownerUserId,
        turnId,
        error: dispatched.ok ? "Target machine is offline" : dispatched.error,
      })
      if (failed) await broadcastWorkThreadUpdated(deps, ownerUserId, channelId, failed)
    }
  } catch (err) {
    log.warn("work_thread_bot_auto_wake_failed", { channelId, botUserId, err: String(err) })
  }
}
