import { createLogger, formatHandle, WS_EVENTS, type UnreadNotice } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { recordAnalyticsEvent } from "./analytics"
import { broadcastDeliveriesSafe } from "./fanout"
import type { ApiMessageSendDeps } from "./message-send-bot-helpers"
import { wakeBotWithPrompt } from "./owner-approval"

const log = createLogger({ service: "api-task-reply-auto-unblock" })

type TaskAutoUnblockHint = NonNullable<UnreadNotice["taskAutoUnblocked"]>

type TaskAutoUnblockResult = {
  wakeHintsByBotId: ReadonlyMap<string, TaskAutoUnblockHint>
  dispatchSideEffects: (directWokenBotIds?: ReadonlySet<string>) => Promise<void>
}

function buildNotice(msgRef: string | null, replierHandle: string, remainingHandles: readonly string[]): string {
  const state = remainingHandles.length === 0
    ? `running (blocked: false, blockedBy: []). You do not need to manually clear ${replierHandle} from blockedBy.`
    : `blocked, still waiting on ${remainingHandles.join(", ")} (blocked: true). `
      + `You do not need to manually remove ${replierHandle} from blockedBy.`
  return `[System notice] Task mark auto-unblocked for ${msgRef ?? "the marked task message"}: `
    + `${replierHandle} replied in Task Detail and was automatically removed from blockedBy.\n`
    + `Current mark state: ${state}`
}

export async function autoUnblockTaskMarksOnHumanReply(
  deps: ApiMessageSendDeps,
  input: {
    userId: string
    replyChannelId: string
    replyChannel?: { id: string; type: string | null; parentChannelId: string | null; parentMessageId: string | null }
    taskMessageId: string
  },
): Promise<TaskAutoUnblockResult | undefined> {
  const { db, env } = deps
  const startedAt = Date.now()
  const emitMetric = (
    extra:
      | { outcome: "ok"; target: "unblocked" | "partial"; value: number }
      | { outcome: "error"; errorCode: "auto_unblock_failed" },
  ) =>
    recordAnalyticsEvent(env, {
      kind: "operation",
      name: "task.reply_auto_unblock",
      surface: "task_detail",
      durationMs: Math.max(0, Date.now() - startedAt),
      ...extra,
    })
  try {
    const { replier, taskMessage, blockedMarks } = await withD1Retry(
      () => queries.communityBotTask.getTaskAutoUnblockContext(db, {
        ownerUserId: input.userId, taskMessageId: input.taskMessageId,
      }),
      { route: "community/messages/send:task-auto-unblock-context" },
    )
    const isBound = Boolean(
      taskMessage && (
        taskMessage.channelId === input.replyChannelId || (
          input.replyChannel?.type === "thread"
          && input.replyChannel.parentChannelId === taskMessage.channelId
          && input.replyChannel.parentMessageId === taskMessage.id
        )
      ),
    )
    if (!replier || replier.isBot || !taskMessage || taskMessage.deletedAt !== null || !blockedMarks.length || !isBound)
      return undefined

    const parseIds = queries.communityMessageMark.parseBlockedByIds
    const candidates = blockedMarks.flatMap((mark) => {
      if (mark.channelId !== taskMessage.channelId || !mark.blockedBy) return []
      const prevIds = parseIds(mark.blockedBy)
      if (!prevIds.includes(input.userId)) return []
      const remainingBlockedBy = prevIds.filter((id) => id !== input.userId)
      const nextBlocked = remainingBlockedBy.length > 0
      return [{ mark, prevRawBlockedBy: mark.blockedBy, remainingBlockedBy, nextBlocked }]
    })
    if (candidates.length === 0) return undefined

    const now = new Date().toISOString()
    const casResults = await withD1Retry(
      () => queries.communityBotTask.batchUpdateBotMarksBlockedByCas(
        db,
        candidates.map((c) => ({
          markId: c.mark.id, botId: c.mark.botId, messageId: taskMessage.id,
          prevRawBlockedBy: c.prevRawBlockedBy, nextBlocked: c.nextBlocked,
          nextBlockedBy: c.remainingBlockedBy, updatedAt: now,
        })),
      ),
      { route: "community/messages/send:task-auto-unblock-update" },
    )

    const recordTaskEvents = !taskMessage.authorIsVisibleBot
    const eventsToAppend: queries.communityBotTask.AppendBotTaskEventInput[] = []
    const changed = candidates.flatMap((c, i) => {
      const updated = casResults[i]
      if (!updated) return []
      const updatedAt = updated.updatedAt ?? now
      if (recordTaskEvents) {
        eventsToAppend.push({
          ownerUserId: input.userId, botId: c.mark.botId, channelId: taskMessage.channelId,
          messageId: taskMessage.id, kind: c.nextBlocked ? "blocked" : "resumed",
          note: c.mark.note?.trim() || null, blockedBy: c.nextBlocked ? c.remainingBlockedBy : null,
          createdAt: updatedAt,
        })
      }
      const broadcastState: "running" | "blocked" | "done" = recordTaskEvents
        ? (c.nextBlocked ? "blocked" : "running")
        : "done"
      return [{ botId: c.mark.botId, remainingBlockedBy: c.remainingBlockedBy, broadcastState, updatedAt }]
    })
    if (changed.length === 0) return undefined

    if (eventsToAppend.length > 0) {
      await withD1Retry(
        () => queries.communityBotTask.appendBotTaskEventsBatch(db, eventsToAppend),
        { route: "community/messages/send:task-auto-unblock-events" },
      )
    }

    emitMetric({
      outcome: "ok",
      target: changed.every((e) => e.remainingBlockedBy.length === 0) ? "unblocked" : "partial",
      value: changed.length,
    })

    const inParentChannel = taskMessage.channelId !== input.replyChannelId
    const wakeHintsByBotId = new Map<string, TaskAutoUnblockHint>(
      taskMessage.seq > 0
        ? changed.map((e) => [e.botId, {
            taskSeq: taskMessage.seq,
            remainingBlocked: e.remainingBlockedBy.length > 0,
            ...(inParentChannel ? { inParentChannel: true } : {}),
          }])
        : [],
    )
    const replierHandle = `@${formatHandle(replier.name, replier.discriminator)}`

    return {
      wakeHintsByBotId,
      dispatchSideEffects: async (directWokenBotIds) => {
        const deliveries = changed.map((e) => ({
          userId: input.userId,
          event: {
            type: WS_EVENTS.BOT_TASK_UPDATE, botId: e.botId, channelId: taskMessage.channelId,
            messageId: taskMessage.id, state: e.broadcastState, updatedAt: e.updatedAt,
          } as const,
        }))
        const noticeTargets = changed.filter((e) => !directWokenBotIds?.has(e.botId))
        if (noticeTargets.length === 0) {
          await broadcastDeliveriesSafe(deps, deliveries)
          return
        }
        const remainingIds = [...new Set(noticeTargets.flatMap((e) => e.remainingBlockedBy))]
        const [users, channelRefsByKey, wakeContextByBotId] = await Promise.all([
          remainingIds.length > 0 && queries.user?.getUsersByIdsInternal
            ? withD1Retry(() => queries.user.getUsersByIdsInternal(db, remainingIds), {
                route: "community/messages/send:task-auto-unblock-handles",
              })
            : Promise.resolve([]),
          queries.communityAgentInbox.resolveUnreadNoticeChannelsBatch(
            db,
            noticeTargets.map((e) => ({ channelId: taskMessage.channelId, botUserId: e.botId })),
          ),
          queries.communityBot.getBotWakeContexts(db, noticeTargets.map((e) => e.botId)),
        ])
        const handleById = new Map(
          users
            .filter((u) => u.deletedAt == null && u.discriminator)
            .map((u) => [u.id, `@${formatHandle(u.name, u.discriminator)}`]),
        )
        const noticeKey = queries.communityAgentInbox.unreadNoticeChannelKey
        const noticePushes = noticeTargets.flatMap((e) => {
          const wakeCtx = wakeContextByBotId.get(e.botId)
          if (!wakeCtx || wakeCtx.state !== "ready") return []
          const channelRef = channelRefsByKey.get(noticeKey(taskMessage.channelId, e.botId))
          const msgRef = channelRef && taskMessage.seq > 0 ? `${channelRef}#${taskMessage.seq}` : null
          const handles = e.remainingBlockedBy.map((id) => handleById.get(id)).filter(Boolean) as string[]
          const prompt = buildNotice(msgRef, replierHandle, handles)
          return [wakeBotWithPrompt(env, db, e.botId, prompt, wakeCtx, "next_turn")]
        })
        await Promise.allSettled([broadcastDeliveriesSafe(deps, deliveries), ...noticePushes])
      },
    }
  } catch (err) {
    log.warn("task_reply_auto_unblock_failed", {
      taskMessageId: input.taskMessageId,
      replyChannelId: input.replyChannelId,
      err: err instanceof Error ? err.message : String(err),
    })
    emitMetric({ outcome: "error", errorCode: "auto_unblock_failed" })
    return undefined
  }
}
