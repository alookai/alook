import {
  createLogger,
  formatHandle,
  makeRuntimeConfig,
  resolveModelConfig,
  WS_EVENTS,
  type BotTaskEventKind,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import {
  deriveBotTaskMutation,
  resolveUserHandleMap,
} from "../routes/messages/mark-blocked-by"
import { recordAnalyticsEvent } from "./analytics"
import { pushBotEventToMachine } from "./bot-push"
import {
  broadcastDeliveriesSafe,
  broadcastToUserSafe,
  type ApiFanoutDeps,
} from "./fanout"
import { generateApiId } from "./member-dto"
import type { ApiMessageSendDeps } from "./message-send-bot-helpers"

const log = createLogger({ service: "api-task-reply-auto-unblock" })

export type PersistAndBroadcastBotTaskUpdateInput = {
  ownerUserId: string
  botId: string
  channelId: string
  messageId: string
  kind: BotTaskEventKind | null
  state: "running" | "blocked" | "done"
  note: string | null
  blockedBy?: readonly string[] | null
  at: string
}

export async function persistAndBroadcastBotTaskUpdate(
  db: Database,
  fanoutDeps: ApiFanoutDeps,
  input: PersistAndBroadcastBotTaskUpdateInput,
): Promise<void> {
  if (input.kind && typeof queries.communityBotTask?.appendBotTaskEvent === "function") {
    await withD1Retry(
      () => queries.communityBotTask.appendBotTaskEvent(db, {
        ownerUserId: input.ownerUserId,
        botId: input.botId,
        channelId: input.channelId,
        messageId: input.messageId,
        kind: input.kind!,
        note: input.note,
        ...(input.blockedBy !== undefined ? { blockedBy: input.blockedBy } : {}),
        createdAt: input.at,
      }),
      { route: "community/messages/properties:bot-task-event" },
    )
  }
  // Intentional privacy & fanout boundary: only notify the mutating bot's owner.
  // Collaborating peer owners never receive push WS events for another user's bot
  // (preventing Hide-My-Bots inference on live WS frames); peers see updates on focus/refetch.
  void broadcastToUserSafe(fanoutDeps, input.ownerUserId, {
    type: WS_EVENTS.BOT_TASK_UPDATE,
    botId: input.botId,
    channelId: input.channelId,
    messageId: input.messageId,
    state: input.state,
    updatedAt: input.at,
  })
}

type ReplyChannelRelation = {
  id: string
  type: string | null
  parentChannelId: string | null
  parentMessageId: string | null
}

function isReplyBoundToTaskMessage(
  replyChannelId: string,
  replyChannel: ReplyChannelRelation | undefined,
  taskMessage: { id: string; channelId: string },
): boolean {
  return taskMessage.channelId === replyChannelId || Boolean(
    replyChannel?.type === "thread"
    && replyChannel.parentChannelId === taskMessage.channelId
    && replyChannel.parentMessageId === taskMessage.id,
  )
}

function buildAutoUnblockBotNotice(
  msgRef: string | null,
  replierHandle: string,
  remainingHandles: readonly string[],
): string {
  const targetLabel = msgRef ?? "the marked task message"
  const stateLine = remainingHandles.length === 0
    ? `Current mark state: running (blocked: false, blockedBy: []). `
      + `You do not need to manually clear ${replierHandle} from blockedBy.`
    : `Current mark state: blocked, still waiting on ${remainingHandles.join(", ")} (blocked: true). `
      + `You do not need to manually remove ${replierHandle} from blockedBy.`
  return [
    `[System notice] Task mark auto-unblocked for ${targetLabel}: `
      + `${replierHandle} replied in Task Detail and was automatically removed from blockedBy.`,
    stateLine,
  ].join("\n")
}

export async function autoUnblockTaskMarksOnHumanReply(
  deps: ApiMessageSendDeps,
  input: {
    userId: string
    replyChannelId: string
    replyChannel?: ReplyChannelRelation
    taskMessageId: string
  },
): Promise<(() => Promise<void>) | undefined> {
  const { db, env } = deps
  const startedAt = Date.now()
  try {
    const { replier, taskMessage, blockedMarks } = await withD1Retry(
      () => queries.communityBotTask.getTaskAutoUnblockContext(db, {
        ownerUserId: input.userId,
        taskMessageId: input.taskMessageId,
      }),
      { route: "community/messages/send:task-auto-unblock-context" },
    )
    if (
      !replier || replier.isBot || !taskMessage || taskMessage.deletedAt !== null
      || blockedMarks.length === 0
      || !isReplyBoundToTaskMessage(input.replyChannelId, input.replyChannel, taskMessage)
    ) {
      return undefined
    }

    const parseIds = queries.communityMessageMark.parseBlockedByIds
    const candidates = blockedMarks.flatMap((mark) => {
      if (mark.channelId !== taskMessage.channelId || !mark.blockedBy) return []
      const prevBlockedBy = parseIds(mark.blockedBy)
      if (!prevBlockedBy.includes(input.userId)) return []
      const remainingBlockedBy = prevBlockedBy.filter((id) => id !== input.userId)
      return [{
        mark,
        prevRawBlockedBy: mark.blockedBy,
        prevBlockedBy,
        remainingBlockedBy,
        nextBlocked: remainingBlockedBy.length > 0,
      }]
    })
    if (candidates.length === 0) return undefined

    const now = new Date().toISOString()
    const casResults = await withD1Retry(
      () => queries.communityBotTask.batchUpdateBotMarksBlockedByCas(
        db,
        candidates.map((c) => ({
          markId: c.mark.id,
          botId: c.mark.botId,
          messageId: taskMessage.id,
          prevRawBlockedBy: c.prevRawBlockedBy,
          nextBlocked: c.nextBlocked,
          nextBlockedBy: c.remainingBlockedBy,
          updatedAt: now,
        })),
      ),
      { route: "community/messages/send:task-auto-unblock-update" },
    )

    const isHumanOrHiddenAuthor = !taskMessage.authorIsVisibleBot
    const changed: Array<{
      botId: string
      remainingBlockedBy: string[]
      broadcastState: "running" | "blocked" | "done"
      updatedAt: string
    }> = []
    const eventsToAppend: queries.communityBotTask.AppendBotTaskEventInput[] = []

    for (let i = 0; i < candidates.length; i += 1) {
      const updated = casResults[i]
      if (!updated) continue
      const c = candidates[i]!
      const updatedAt = updated.updatedAt ?? now
      const taskMutation = deriveBotTaskMutation(
        { blocked: true, blockedBy: c.prevBlockedBy, hold: false, holdBy: [], note: c.mark.note },
        c.nextBlocked,
        false,
        false,
        undefined,
        c.remainingBlockedBy,
      )
      if (isHumanOrHiddenAuthor && taskMutation.kind) {
        eventsToAppend.push({
          ownerUserId: input.userId,
          botId: c.mark.botId,
          channelId: taskMessage.channelId,
          messageId: taskMessage.id,
          kind: taskMutation.kind,
          note: taskMutation.note,
          blockedBy: taskMutation.blockedBy,
          createdAt: updatedAt,
        })
      }
      changed.push({
        botId: c.mark.botId,
        remainingBlockedBy: c.remainingBlockedBy,
        broadcastState: isHumanOrHiddenAuthor ? taskMutation.state : "done",
        updatedAt,
      })
    }

    if (changed.length === 0) return undefined

    if (eventsToAppend.length > 0) {
      await withD1Retry(
        () => queries.communityBotTask.appendBotTaskEventsBatch(db, eventsToAppend),
        { route: "community/messages/send:task-auto-unblock-events" },
      )
    }

    const allCleared = changed.every((entry) => entry.remainingBlockedBy.length === 0)
    recordAnalyticsEvent(env, {
      kind: "operation",
      name: "task.reply_auto_unblock",
      surface: "task_detail",
      target: allCleared ? "unblocked" : "partial",
      outcome: "ok",
      durationMs: Math.max(0, Date.now() - startedAt),
      value: changed.length,
    })

    const replierHandle = `@${formatHandle(replier.name, replier.discriminator)}`
    const remainingIds = [...new Set(changed.flatMap((entry) => entry.remainingBlockedBy))]
    const botIds = changed.map((entry) => entry.botId)

    return async () => {
      const [handleById, channelRefsByKey, wakeContextByBotId] = await Promise.all([
        remainingIds.length > 0
          ? resolveUserHandleMap(db, remainingIds)
          : Promise.resolve(new Map<string, string>()),
        queries.communityAgentInbox.resolveUnreadNoticeChannelsBatch(
          db,
          changed.map((entry) => ({ channelId: taskMessage.channelId, botUserId: entry.botId })),
        ),
        queries.communityBot.getBotWakeContexts(db, botIds),
      ])

      const deliveries = changed.map((entry) => ({
        userId: input.userId,
        event: {
          type: WS_EVENTS.BOT_TASK_UPDATE,
          botId: entry.botId,
          channelId: taskMessage.channelId,
          messageId: taskMessage.id,
          state: entry.broadcastState,
          updatedAt: entry.updatedAt,
        } as const,
      }))

      const noticeChannelKey = queries.communityAgentInbox.unreadNoticeChannelKey
      const noticePushes = changed.flatMap((entry) => {
        const wakeCtx = wakeContextByBotId.get(entry.botId)
        if (!wakeCtx || wakeCtx.state !== "ready") return []
        const channelRef = channelRefsByKey.get(noticeChannelKey(taskMessage.channelId, entry.botId))
        const msgRef = channelRef && taskMessage.seq > 0 ? `${channelRef}#${taskMessage.seq}` : null
        const remainingHandles = entry.remainingBlockedBy
          .map((id) => handleById.get(id))
          .filter((h): h is string => Boolean(h))
        return [
          pushBotEventToMachine(env, wakeCtx.machineId, {
            type: "agent:event",
            agentId: entry.botId,
            config: makeRuntimeConfig({
              runtime: wakeCtx.runtime,
              model: resolveModelConfig(wakeCtx.modelName),
              reasoningEffort: wakeCtx.reasoningEffort ?? undefined,
              runtimeConfigRevision: wakeCtx.runtimeConfigRevision,
              agentName: wakeCtx.name,
              agentHandle: `@${formatHandle(wakeCtx.name, wakeCtx.discriminator)}`,
            }),
            launchId: generateApiId(),
            prompt: buildAutoUnblockBotNotice(msgRef, replierHandle, remainingHandles),
          }),
        ]
      })

      await Promise.allSettled([broadcastDeliveriesSafe(deps, deliveries), ...noticePushes])
    }
  } catch (err) {
    log.warn("task_reply_auto_unblock_failed", {
      taskMessageId: input.taskMessageId,
      replyChannelId: input.replyChannelId,
      err: err instanceof Error ? err.message : String(err),
    })
    recordAnalyticsEvent(env, {
      kind: "operation",
      name: "task.reply_auto_unblock",
      surface: "task_detail",
      outcome: "error",
      errorCode: "auto_unblock_failed",
      durationMs: Math.max(0, Date.now() - startedAt),
    })
    return undefined
  }
}
