import { BOT_PRIVATE_INBOX_RESYNC_MAX_PER_BOT } from "./bot-private-inbox"
import { mapWithConcurrency } from "../lib/concurrency"
import type { HostCommand } from "./cli-contract"
import type { Database } from "../db"
import { withD1Retry } from "../db/resilience"
import * as communityAgentInbox from "../db/queries/community/agent-inbox"
import * as communityBot from "../db/queries/community/bot"
import * as communityBotAuditLog from "../db/queries/community/bot-audit-log"
import type { WakeTriggerPayload } from "../db/queries/community/bot-audit-log"
import * as communityBotPrivateInbox from "../db/queries/community/bot-private-inbox"
import type { StoredBotPrivateInboxEvent } from "../db/queries/community/bot-private-inbox"
import * as communityBotWebhook from "../db/queries/community/bot-webhook"
import * as communityChannel from "../db/queries/community/channel"
import { resolveAndAuthorize } from "./kernel/authorize"
import * as communityDm from "../db/queries/community/dm"
import * as communityFriendship from "../db/queries/community/friendship"
import * as communityMessage from "../db/queries/community/message"
import * as communitySchedule from "../db/queries/community/schedule"
import { resolveModelConfig } from "./bot-model"
import { makeRuntimeConfig } from "../runtime-config"
import { buildScheduleEventPrompt } from "./schedule"
import { resolvePageCreatorBot, resolvePageInteractiveAccess } from "./doc-storage"
import { visibilityIsDmParticipant } from "../lib/community-roles"
import { formatHandle } from "../lib/discriminator"

export type PushAgentEventFn = (
  machineId: string,
  command: Extract<HostCommand, { type: "agent:event" }>,
) => Promise<{ sent: number }>

export type NotifyScheduleChangeFn = (
  ownerUserId: string,
  eventId: string,
  reason: "run_updated",
) => Promise<void>

export interface BotAuditWakeBroadcastEvent {
  botId: string
  ownerUserId: string
  id: string
  kind: "wake_trigger"
  payload: WakeTriggerPayload
  createdAt: string
  launchId: string
}

export type BroadcastBotAuditEventFn = (event: BotAuditWakeBroadcastEvent) => Promise<void>

const RESYNC_BOT_CONCURRENCY = 6

export interface DispatchPrivateInboxOpts {
  notifyScheduleChange?: NotifyScheduleChangeFn
  broadcastBotAuditEvent?: BroadcastBotAuditEventFn
  dispatchCache?: PrivateInboxDispatchCache
  prefetchedEvent?: communitySchedule.StoredScheduleEvent
}

export interface PrivateInboxDispatchCache {
  botWakeContextByBotId: Map<string, Promise<Awaited<ReturnType<typeof communityBot.getBotWakeContext>>>>
  scheduleEventByKey: Map<string, Promise<Awaited<ReturnType<typeof communitySchedule.getScheduleEventById>>>>
  webhookByKey: Map<string, Promise<Awaited<ReturnType<typeof communityBotWebhook.getBotWebhookById>>>>
}

export function createPrivateInboxDispatchCache(): PrivateInboxDispatchCache {
  return {
    botWakeContextByBotId: new Map(),
    scheduleEventByKey: new Map(),
    webhookByKey: new Map(),
  }
}

function memoized<T>(map: Map<string, Promise<T>> | undefined, key: string, load: () => Promise<T>): Promise<T> {
  if (!map) return load()
  let promise = map.get(key)
  if (!promise) {
    promise = load()
    map.set(key, promise)
    void promise.catch(() => {
      if (map.get(key) === promise) map.delete(key)
    })
  }
  return promise
}

const getCachedBotWakeContext = (db: Database, botUserId: string, route: string, cache?: PrivateInboxDispatchCache) =>
  memoized(cache?.botWakeContextByBotId, botUserId, () => withD1Retry(() => communityBot.getBotWakeContext(db, botUserId), { route }))

const getCachedScheduleEvent = (db: Database, ownerUserId: string, eventId: string, cache?: PrivateInboxDispatchCache) =>
  memoized(cache?.scheduleEventByKey, `${ownerUserId}\0${eventId}`, () =>
    withD1Retry(() => communitySchedule.getScheduleEventById(db, ownerUserId, eventId), { route: "bot-private-inbox:schedule-event" }))

const getCachedBotWebhook = (db: Database, ownerUserId: string, botUserId: string, sourceId: string, cache?: PrivateInboxDispatchCache) =>
  memoized(cache?.webhookByKey, `${ownerUserId}\0${botUserId}\0${sourceId}`, () =>
    withD1Retry(() => communityBotWebhook.getBotWebhookById(db, ownerUserId, botUserId, sourceId), { route: "bot-private-inbox:webhook-meta" }).catch(() => null))

async function recordPrivateInboxWakeAudit(
  db: Database,
  broadcastBotAuditEvent: BroadcastBotAuditEventFn | undefined,
  input: {
    botId: string
    ownerUserId: string
    launchId: string
    payload: WakeTriggerPayload
  },
): Promise<void> {
  try {
    const inserted = await communityBotAuditLog.insertBotAuditWakeTrigger(db, {
      botId: input.botId,
      launchId: input.launchId,
      payload: input.payload,
    })
    if (!inserted || !broadcastBotAuditEvent) return
    try {
      await broadcastBotAuditEvent({
        botId: input.botId,
        ownerUserId: input.ownerUserId,
        id: inserted.id,
        kind: "wake_trigger",
        payload: input.payload,
        createdAt: inserted.createdAt,
        launchId: input.launchId,
      })
    } catch (err) {
      console.warn("private_inbox_wake_trigger_broadcast_failed", {
        botId: input.botId,
        launchId: input.launchId,
        err: String(err),
      })
    }
  } catch (err) {
    console.warn("private_inbox_wake_trigger_audit_failed", {
      botId: input.botId,
      launchId: input.launchId,
      err: String(err),
    })
  }
}

export interface DispatchPrivateInboxResult {
  outcome: "dispatched" | "pending" | "blocked_access" | "failed" | "ignored"
  event: StoredBotPrivateInboxEvent
}

async function canBotAccessMessageSurface(
  db: Database,
  channelId: string,
  botUserId: string,
  channelType: string | null,
): Promise<boolean> {
  if (!channelType) return false
  if (visibilityIsDmParticipant(channelType)) {
    const [dm, peer] = await Promise.all([
      withD1Retry(() => communityDm.getDM(db, channelId), {
        route: "bot-private-inbox:dm-surface",
      }),
      withD1Retry(() => communityDm.getDMPeer(db, channelId, botUserId), {
        route: "bot-private-inbox:dm-peer",
      }),
    ])
    if (!dm || !peer) return false
    const blocked = await withD1Retry(
      () => communityFriendship.isBlocked(db, botUserId, peer.otherUserId),
      { route: "bot-private-inbox:dm-block" },
    )
    return !blocked
  }
  const auth = await withD1Retry(
    () => resolveAndAuthorize(db, { kind: "channel_id", channelId, accountId: botUserId }),
    { route: "bot-private-inbox:channel-member" },
  )
  return auth.ok
}

async function canDispatchPagePrivateInboxEvent(
  db: Database,
  event: StoredBotPrivateInboxEvent,
): Promise<boolean> {
  if (!event.senderId) return false
  const isOwner = event.senderId === event.ownerUserId
  const access = await withD1Retry(
    () =>
      resolvePageInteractiveAccess(
        db,
        event.sourceId,
        { kind: "human", userId: event.senderId! },
        isOwner ? undefined : (event.sourceRefId ?? undefined),
      ),
    { route: "bot-private-inbox:page-access" },
  )
  if (!access || access.page.ownerUserId !== event.ownerUserId) return false
  const creatorBot = await withD1Retry(
    () => resolvePageCreatorBot(db, access, event.senderId!),
    { route: "bot-private-inbox:page-creator-bot" },
  )
  return creatorBot !== null && creatorBot.id === event.botUserId
}

export async function dispatchBotPrivateInboxEvent(
  db: Database,
  pushAgentEvent: PushAgentEventFn,
  event: StoredBotPrivateInboxEvent,
  opts: DispatchPrivateInboxOpts = {},
): Promise<DispatchPrivateInboxResult> {
  return dispatchBotPrivateInboxEventInternal(db, pushAgentEvent, event, opts, opts.dispatchCache)
}

async function dispatchBotPrivateInboxEventInternal(
  db: Database,
  pushAgentEvent: PushAgentEventFn,
  event: StoredBotPrivateInboxEvent,
  opts: DispatchPrivateInboxOpts = {},
  cache?: PrivateInboxDispatchCache,
): Promise<DispatchPrivateInboxResult> {
  if (event.sourceKind === "schedule") {
    return dispatchSchedulePrivateInboxEvent(db, pushAgentEvent, event, opts, cache)
  }

  const botCtx = await getCachedBotWakeContext(
    db,
    event.botUserId,
    "bot-private-inbox:bot-wake-context",
    cache,
  )

  if (botCtx.state !== "ready") {
    const status = botCtx.state === "bot_unbound" ? "pending" : "failed"
    const updated =
      (await withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status,
            lastError: botCtx.state,
          }),
        { route: "bot-private-inbox:update-unavailable" },
      )) ?? { ...event, status, lastError: botCtx.state }
    return { outcome: status, event: updated }
  }

  if (botCtx.ownerUserId !== event.ownerUserId) {
    const updated =
      (await withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "failed",
            lastError: "owner_mismatch",
          }),
        { route: "bot-private-inbox:update-owner-mismatch" },
      )) ?? { ...event, status: "failed", lastError: "owner_mismatch" }
    return { outcome: "failed", event: updated }
  }

  if (event.sourceKind === "page" && !(await canDispatchPagePrivateInboxEvent(db, event))) {
    const updated =
      (await withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "failed",
            lastError: "page_access_revoked",
            onlyIfStatus: "pending",
          }),
        { route: "bot-private-inbox:page-access-revoked" },
      )) ?? { ...event, status: "failed", lastError: "page_access_revoked" }
    return { outcome: "blocked_access", event: updated }
  }

  const push = await pushAgentEvent(botCtx.machineId, {
    type: "agent:event",
    agentId: botCtx.botUserId,
    config: makeRuntimeConfig({
      runtime: botCtx.runtime,
      model: resolveModelConfig(botCtx.modelName),
      reasoningEffort: botCtx.reasoningEffort ?? undefined,
      runtimeConfigRevision: botCtx.runtimeConfigRevision,
      agentName: botCtx.name,
      agentHandle: `@${formatHandle(botCtx.name, botCtx.discriminator)}`,
    }),
    launchId: event.id,
    prompt: event.promptText,
  })

  if (push.sent > 0) {
    const nowMs = Date.now()
    const [updatedRow, webhook] = await Promise.all([
      withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "dispatched",
            lastError: null,
            dispatchedAtMs: nowMs,
          }),
        { route: "bot-private-inbox:update-dispatched" },
      ),
      event.sourceKind === "page"
        ? Promise.resolve(null)
        : getCachedBotWebhook(db, event.ownerUserId, event.botUserId, event.sourceId, cache),
    ])
    const updated = updatedRow ?? {
      ...event,
      status: "dispatched",
      lastError: null,
      dispatchedAtMs: nowMs,
    }
    const triggerName = (
      event.sourceKind === "page"
        ? event.chatLabel?.trim() || "Alook Page"
        : webhook?.name.trim() || "Trigger"
    ).slice(0, 120)
    const provider = (event.sourceKind === "page" ? "alook-page" : webhook?.provider || "generic").slice(0, 64)
    const eventType = (event.eventType.trim() || "event").slice(0, 120)
    const summary = (event.summary.trim() || eventType || "Trigger event").slice(0, 240)
    const imPlatform =
      webhook !== null &&
      webhook.category === "im" &&
      (webhook.provider === "telegram" ||
        webhook.provider === "feishu" ||
        webhook.provider === "lark" ||
        webhook.provider === "slack" ||
        webhook.provider === "wechat")
        ? webhook.provider === "feishu" && webhook.config.region === "global"
          ? "lark"
          : webhook.provider
        : null
    const auditPayload: WakeTriggerPayload = imPlatform
      ? {
          reason: "im",
          triggerId: event.sourceId,
          triggerName,
          platform: imPlatform,
          senderLabel: (event.senderLabel?.trim() || event.senderId?.trim() || "Unknown sender").slice(0, 120),
          ...(event.chatLabel?.trim() ? { chatLabel: event.chatLabel.trim().slice(0, 120) } : {}),
          summary,
        }
      : {
          reason: "webhook",
          triggerId: event.sourceId,
          triggerName,
          provider,
          eventType,
          summary,
        }
    await recordPrivateInboxWakeAudit(db, opts.broadcastBotAuditEvent, {
      botId: event.botUserId,
      ownerUserId: event.ownerUserId,
      launchId: event.id,
      payload: auditPayload,
    })
    return { outcome: "dispatched", event: updated }
  }

  const updated =
    (await withD1Retry(
      () =>
        communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
          status: "pending",
          lastError: "machine_offline",
        }),
      { route: "bot-private-inbox:update-offline" },
    )) ?? { ...event, status: "pending", lastError: "machine_offline" }
  return { outcome: "pending", event: updated }
}

async function dispatchSchedulePrivateInboxEvent(
  db: Database,
  pushAgentEvent: PushAgentEventFn,
  event: StoredBotPrivateInboxEvent,
  opts: DispatchPrivateInboxOpts = {},
  cache?: PrivateInboxDispatchCache,
): Promise<DispatchPrivateInboxResult> {
  const notifyScheduleChange = opts.notifyScheduleChange
  const runId = event.sourceRefId
  if (!runId) {
    const updated =
      (await withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "ignored",
            lastError: "schedule_run_missing",
            onlyIfStatus: "pending",
          }),
        { route: "bot-private-inbox:schedule-run-missing" },
      )) ?? { ...event, status: "ignored", lastError: "schedule_run_missing" }
    return { outcome: "ignored", event: updated }
  }

  const current = await withD1Retry(
    () => communitySchedule.getScheduleRunById(db, runId),
    { route: "bot-private-inbox:schedule-get-run" },
  )
  if (!current || current.status !== "pending") {
    if (current?.status === "dispatched") {
      return { outcome: "ignored", event: { ...event, status: "dispatched" } }
    }
    const updated =
      (await withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "ignored",
            lastError: "schedule_run_not_pending",
            onlyIfStatus: "pending",
          }),
        { route: "bot-private-inbox:schedule-run-not-pending" },
      )) ?? { ...event, status: "ignored", lastError: "schedule_run_not_pending" }
    return { outcome: "ignored", event: updated }
  }

  const nowMs = Date.now()
  const markRunOutcome = async (
    runStatus: "blocked_access" | "pending",
    inboxStatus: "failed" | "pending",
    reason: string,
  ): Promise<DispatchPrivateInboxResult> => {
    const tag = runStatus === "blocked_access" ? "blocked" : "pending"
    const [, updatedRow] = await Promise.all([
      withD1Retry(() => communitySchedule.updatePendingRunStatus(db, runId, { status: runStatus, lastError: reason, updatedAtMs: nowMs }), { route: `bot-private-inbox:schedule-mark-${tag}` }),
      withD1Retry(() => communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, { status: inboxStatus, lastError: reason, onlyIfStatus: "pending" }), { route: `bot-private-inbox:schedule-inbox-${tag}` }),
    ])
    await notifyScheduleChange?.(current.ownerUserId, current.eventId, "run_updated")
    return { outcome: runStatus, event: updatedRow ?? { ...event, status: inboxStatus, lastError: reason } }
  }
  const markBlocked = (reason: string) => markRunOutcome("blocked_access", "failed", reason)
  const markPendingError = (reason: string) => markRunOutcome("pending", "pending", reason)

  const [botCtx, msg, parentEvent] = await Promise.all([
    getCachedBotWakeContext(
      db,
      current.botUserId,
      "bot-private-inbox:schedule-bot-wake-context",
      cache,
    ),
    withD1Retry(
      () => communityMessage.getWakeMessageScopeById(db, current.sourceMessageId),
      { route: "bot-private-inbox:schedule-source-message" },
    ),
    opts.prefetchedEvent
    && opts.prefetchedEvent.id === current.eventId
    && opts.prefetchedEvent.ownerUserId === current.ownerUserId
      ? Promise.resolve({ event: opts.prefetchedEvent, latestRun: null })
      : getCachedScheduleEvent(db, current.ownerUserId, current.eventId, cache),
  ])
  if (botCtx.state !== "ready") {
    if (botCtx.state === "bot_unbound") return markPendingError("bot_unbound")
    return markBlocked(botCtx.state)
  }
  if (botCtx.ownerUserId !== current.ownerUserId) {
    return markBlocked("owner_mismatch")
  }
  if (!msg) return markBlocked("source_message_deleted")

  const [channelType, channelRef] = await Promise.all([
    withD1Retry(
      () => communityChannel.getChannelType(db, msg.channelId),
      { route: "bot-private-inbox:schedule-source-channel-type" },
    ),
    withD1Retry(
      () =>
        communityAgentInbox.resolveUnreadNoticeChannel(
          db,
          { channelId: msg.channelId },
          current.botUserId,
        ),
      { route: "bot-private-inbox:schedule-source-channel-ref" },
    ),
  ])
  const canRead = await canBotAccessMessageSurface(db, msg.channelId, current.botUserId, channelType)
  if (!canRead) return markBlocked("source_message_inaccessible")
  if (!channelRef) return markBlocked("source_channel_unresolvable")

  const botHandle = `@${formatHandle(botCtx.name, botCtx.discriminator)}`

  const prompt = buildScheduleEventPrompt({
    eventId: current.eventId,
    title: current.titleSnapshot,
    description: current.descriptionSnapshot,
    scheduledAtMs: current.scheduledAtMs,
    channelRef,
    seq: msg.seq,
    channelType,
    recurrence: parentEvent?.event.recurrence ?? null,
    botHandle,
  })

  const push = await pushAgentEvent(botCtx.machineId, {
    type: "agent:event",
    agentId: botCtx.botUserId,
    config: makeRuntimeConfig({
      runtime: botCtx.runtime,
      model: resolveModelConfig(botCtx.modelName),
      reasoningEffort: botCtx.reasoningEffort ?? undefined,
      runtimeConfigRevision: botCtx.runtimeConfigRevision,
      agentName: botCtx.name,
      agentHandle: botHandle,
    }),
    launchId: `schrun_${current.id}`,
    prompt,
  })

  if (push.sent > 0) {
    const dispatchedAtMs = Date.now()
    const [, updatedRow] = await Promise.all([
      withD1Retry(
        () =>
          communitySchedule.updatePendingRunStatus(db, runId, {
            status: "dispatched",
            lastError: null,
            updatedAtMs: dispatchedAtMs,
          }),
        { route: "bot-private-inbox:schedule-mark-dispatched" },
      ),
      withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "dispatched",
            lastError: null,
            dispatchedAtMs,
            summary: current.titleSnapshot,
            promptText: prompt,
          }),
        { route: "bot-private-inbox:schedule-inbox-dispatched" },
      ),
    ])
    const updated = updatedRow ?? {
      ...event,
      status: "dispatched",
      lastError: null,
      dispatchedAtMs,
      summary: current.titleSnapshot,
      promptText: prompt,
    }
    await Promise.all([
      recordPrivateInboxWakeAudit(db, opts.broadcastBotAuditEvent, {
        botId: current.botUserId,
        ownerUserId: current.ownerUserId,
        launchId: `schrun_${current.id}`,
        payload: {
          reason: "schedule",
          scheduleId: current.eventId,
          runId: current.id,
          title: (current.titleSnapshot.trim() || "Scheduled task").slice(0, 200),
          ...(channelRef ? { channel: channelRef } : {}),
          ...(typeof msg.seq === "number" && msg.seq > 0 ? { seq: msg.seq } : {}),
        },
      }),
      notifyScheduleChange?.(current.ownerUserId, current.eventId, "run_updated"),
    ])
    return { outcome: "dispatched", event: updated }
  }

  return markPendingError("machine_offline")
}

export async function resyncBotPrivateInboxForBots(
  db: Database,
  pushAgentEvent: PushAgentEventFn,
  ownerUserId: string,
  botIds: readonly string[],
  opts: DispatchPrivateInboxOpts & {
    limitPerBot?: number
  } = {},
): Promise<{ attempted: number; dispatched: number; blocked: number; dispatchedBotIds: string[] }> {
  if (botIds.length === 0) return { attempted: 0, dispatched: 0, blocked: 0, dispatchedBotIds: [] }
  const limit = opts.limitPerBot ?? BOT_PRIVATE_INBOX_RESYNC_MAX_PER_BOT
  let attempted = 0
  let dispatched = 0
  let blocked = 0
  const dispatchedBotIds = new Set<string>()
  const uniqueBotIds = [...new Set(botIds)]

  const [pendingRunsByBot, initialPendingByBot] = await Promise.all([
    withD1Retry(
      () => communitySchedule.listPendingRunsForBots(db, ownerUserId, uniqueBotIds, limit),
      { route: "bot-private-inbox:list-pending-schedule-runs-batch" },
    ),
    withD1Retry(
      () => communityBotPrivateInbox.listPendingPrivateInboxEventsForBots(db, uniqueBotIds, limit),
      { route: "bot-private-inbox:list-pending-resync-batch" },
    ),
  ])

  const existingScheduleRefIds = new Set<string>()
  for (const items of initialPendingByBot.values()) {
    for (const item of items) {
      if (item.sourceKind === "schedule" && item.sourceRefId) {
        existingScheduleRefIds.add(item.sourceRefId)
      }
    }
  }

  const backfilledBotIds: string[] = []
  const runsToBackfill: Array<{
    ownerUserId: string
    botUserId: string
    eventId: string
    id: string
    scheduledAtMs: number
    titleSnapshot: string
    createdAtMs: number
  }> = []
  for (const botId of uniqueBotIds) {
    const pendingRuns = pendingRunsByBot.get(botId) ?? []
    let addedForBot = false
    for (const run of pendingRuns) {
      if (existingScheduleRefIds.has(run.id)) continue
      runsToBackfill.push(run)
      addedForBot = true
    }
    if (addedForBot) backfilledBotIds.push(botId)
  }

  if (runsToBackfill.length > 0) {
    await withD1Retry(
      () => communityBotPrivateInbox.backfillSchedulePrivateInboxEventsBatch(db, runsToBackfill),
      { route: "bot-private-inbox:backfill-schedule-runs-batch" },
    )
  }

  const refreshedPendingByBot = backfilledBotIds.length > 0
    ? await withD1Retry(
        () => communityBotPrivateInbox.listPendingPrivateInboxEventsForBots(db, backfilledBotIds, limit),
        { route: "bot-private-inbox:list-pending-resync-refreshed" },
      )
    : null

  const cache = createPrivateInboxDispatchCache()
  await mapWithConcurrency(uniqueBotIds, RESYNC_BOT_CONCURRENCY, async (botId) => {
    const pending = refreshedPendingByBot?.get(botId) ?? initialPendingByBot.get(botId) ?? []
    for (const item of pending) {
      if (item.ownerUserId !== ownerUserId) continue
      const result = await dispatchBotPrivateInboxEventInternal(
        db,
        pushAgentEvent,
        item,
        opts,
        cache,
      )
      if (result.outcome !== "ignored") attempted += 1
      if (result.outcome === "dispatched") {
        dispatched += 1
        dispatchedBotIds.add(botId)
      }
      if (result.outcome === "blocked_access") blocked += 1
    }
  })
  return { attempted, dispatched, blocked, dispatchedBotIds: [...dispatchedBotIds] }
}
