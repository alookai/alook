import { BOT_PRIVATE_INBOX_RESYNC_MAX_PER_BOT } from "./bot-private-inbox"
import { BOT_WEBHOOK_PROVIDER_META, type BotWebhookProvider } from "./bot-webhook"
import {
  buildPrivateEventMessageContent,
  PRIVATE_EVENT_EMBED_KIND,
  PRIVATE_EVENT_MESSAGE_TYPE,
  type PrivateEventEmbed,
} from "./community-private-event"
import { WS_EVENTS, type CommunityMessageCreate } from "./community-ws-events"
import type { HostCommand } from "./community-cli-contract"
import type { Database } from "./db/index"
import { withD1Retry } from "./db/resilience"
import * as communityAgentInbox from "./db/queries/community/agent-inbox"
import * as communityBot from "./db/queries/community/bot"
import * as communityBotAuditLog from "./db/queries/community/bot-audit-log"
import type { WakeTriggerPayload } from "./db/queries/community/bot-audit-log"
import * as communityBotPrivateInbox from "./db/queries/community/bot-private-inbox"
import type { StoredBotPrivateInboxEvent } from "./db/queries/community/bot-private-inbox"
import * as communityBotWebhook from "./db/queries/community/bot-webhook"
import * as communityChannel from "./db/queries/community/channel"
import * as communityDm from "./db/queries/community/dm"
import * as communityFriendship from "./db/queries/community/friendship"
import * as communityMessage from "./db/queries/community/message"
import * as communitySchedule from "./db/queries/community/schedule"
import * as communityUserProfile from "./db/queries/community/user-profile"
import { resolveModelConfig } from "./community/bot-model"
import { makeRuntimeConfig } from "./runtime-config"
import { buildScheduleEventPrompt } from "./schedule"
import { visibilityIsDmParticipant } from "./utils/community-roles"
import { formatHandle } from "./lib/discriminator"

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

export type BroadcastDmPrivateEventFn = (
  ownerUserId: string,
  event: CommunityMessageCreate,
) => Promise<void>

export interface DispatchPrivateInboxOpts {
  notifyScheduleChange?: NotifyScheduleChangeFn
  broadcastBotAuditEvent?: BroadcastBotAuditEventFn
  broadcastDmPrivateEvent?: BroadcastDmPrivateEventFn
}

function buildPrivateEventFromWakePayload(payload: WakeTriggerPayload): PrivateEventEmbed | null {
  if (payload.reason === "webhook") {
    const providerLabel =
      payload.provider &&
      payload.provider !== "generic" &&
      Object.hasOwn(BOT_WEBHOOK_PROVIDER_META, payload.provider)
        ? BOT_WEBHOOK_PROVIDER_META[payload.provider as BotWebhookProvider].label
        : null
    const triggerName = payload.triggerName.trim() || "Trigger"
    const showProvider = Boolean(
      providerLabel && providerLabel.toLowerCase() !== triggerName.toLowerCase(),
    )
    const source = (providerLabel ?? triggerName).slice(0, 120)
    const rawSummary = payload.summary.trim() || payload.eventType.trim() || triggerName
    const summary = (
      showProvider && rawSummary.toLowerCase() !== triggerName.toLowerCase()
        ? `${triggerName} — ${rawSummary}`
        : rawSummary
    ).slice(0, 240)
    const eventKind = payload.eventType.trim().toLowerCase().startsWith("calendar")
      ? "calendar"
      : "webhook"
    return {
      kind: PRIVATE_EVENT_EMBED_KIND,
      eventKind,
      source,
      summary,
      ...(payload.provider ? { provider: payload.provider.slice(0, 64) } : {}),
    }
  }
  if (payload.reason === "im") {
    const platformLabel = Object.hasOwn(BOT_WEBHOOK_PROVIDER_META, payload.platform)
      ? BOT_WEBHOOK_PROVIDER_META[payload.platform as BotWebhookProvider].label
      : payload.triggerName.trim() || "IM"
    const sender = payload.senderLabel.trim() || "Unknown sender"
    const header = payload.chatLabel?.trim()
      ? `${payload.chatLabel.trim()} · ${sender}`
      : sender
    const body = payload.summary.trim()
    const summary = (body ? `${header} — ${body}` : header).slice(0, 240)
    return {
      kind: PRIVATE_EVENT_EMBED_KIND,
      eventKind: "im",
      source: platformLabel.slice(0, 120),
      summary,
      provider: payload.platform,
    }
  }
  if (payload.reason === "schedule") {
    const summary = (payload.title.trim() || "Scheduled task").slice(0, 240)
    return {
      kind: PRIVATE_EVENT_EMBED_KIND,
      eventKind: "schedule",
      source: "Schedule",
      summary,
    }
  }
  return null
}

async function recordPrivateEventInOwnerDm(
  db: Database,
  broadcastDmPrivateEvent: BroadcastDmPrivateEventFn | undefined,
  input: {
    botId: string
    ownerUserId: string
    launchId: string
    payload: WakeTriggerPayload
  },
): Promise<void> {
  if (!input.ownerUserId || !input.botId || input.ownerUserId === input.botId) return
  const embed = buildPrivateEventFromWakePayload(input.payload)
  if (!embed) return
  try {
    const dm = await withD1Retry(
      () => communityDm.createOrGetDM(db, { userId1: input.ownerUserId, userId2: input.botId }),
      { route: "bot-private-inbox:owner-dm" },
    )
    const content = buildPrivateEventMessageContent(embed)
    const inserted = await withD1Retry(
      () =>
        communityMessage.createMessage(db, {
          authorId: input.botId,
          authorKind: "bot",
          channelId: dm.id,
          type: PRIVATE_EVENT_MESSAGE_TYPE,
          content,
          embeds: JSON.stringify([embed]),
          clientNonce: `private-event:${input.launchId}`,
          silent: true,
        }),
      { route: "bot-private-inbox:owner-dm-message" },
    )
    if (!broadcastDmPrivateEvent) return
    const [botProfile] = await withD1Retry(
      () => communityUserProfile.getResourceProfiles(db, [input.botId]),
      { route: "bot-private-inbox:owner-dm-profile" },
    )
    if (!botProfile) return
    const wsEvent: CommunityMessageCreate = {
      type: WS_EVENTS.MESSAGE_CREATE,
      channelId: dm.id,
      message: {
        id: inserted.id,
        channelId: dm.id,
        seq: inserted.seq,
        authorId: input.botId,
        createdAt: inserted.createdAt,
        type: "system",
        systemKind: "private_event",
        content: inserted.content,
        replyToId: null,
        clientNonce: null,
        attachments: [],
        authorName: botProfile.name,
        authorAvatar: botProfile.avatar,
        authorAvatarVersion: botProfile.avatarVersion,
        embeds: [embed],
      },
      profiles: [botProfile],
    }
    try {
      await broadcastDmPrivateEvent(input.ownerUserId, wsEvent)
    } catch (err) {
      console.warn("private_inbox_dm_event_broadcast_failed", {
        botId: input.botId,
        ownerUserId: input.ownerUserId,
        launchId: input.launchId,
        err: String(err),
      })
    }
  } catch (err) {
    console.warn("private_inbox_dm_event_record_failed", {
      botId: input.botId,
      ownerUserId: input.ownerUserId,
      launchId: input.launchId,
      err: String(err),
    })
  }
}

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
    const dm = await withD1Retry(
      () => communityDm.getDM(db, channelId),
      { route: "bot-private-inbox:dm-surface" },
    )
    if (!dm) return false
    const peer = await withD1Retry(
      () => communityDm.getDMPeer(db, channelId, botUserId),
      { route: "bot-private-inbox:dm-peer" },
    )
    if (!peer) return false
    const blocked = await withD1Retry(
      () => communityFriendship.isBlocked(db, botUserId, peer.otherUserId),
      { route: "bot-private-inbox:dm-block" },
    )
    return !blocked
  }
  const channel = await withD1Retry(
    () => communityChannel.getChannelForMember(db, channelId, botUserId),
    { route: "bot-private-inbox:channel-member" },
  )
  return channel !== null
}

export async function dispatchBotPrivateInboxEvent(
  db: Database,
  pushAgentEvent: PushAgentEventFn,
  event: StoredBotPrivateInboxEvent,
  opts: DispatchPrivateInboxOpts = {},
): Promise<DispatchPrivateInboxResult> {
  if (event.sourceKind === "schedule") {
    return dispatchSchedulePrivateInboxEvent(db, pushAgentEvent, event, opts)
  }

  const botCtx = await withD1Retry(
    () => communityBot.getBotWakeContext(db, event.botUserId),
    { route: "bot-private-inbox:bot-wake-context" },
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
    const updated =
      (await withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "dispatched",
            lastError: null,
            dispatchedAtMs: nowMs,
          }),
        { route: "bot-private-inbox:update-dispatched" },
      )) ?? { ...event, status: "dispatched", lastError: null, dispatchedAtMs: nowMs }

    let webhook: Awaited<ReturnType<typeof communityBotWebhook.getBotWebhookById>> = null
    try {
      webhook = await withD1Retry(
        () =>
          communityBotWebhook.getBotWebhookById(
            db,
            event.ownerUserId,
            event.botUserId,
            event.sourceId,
          ),
        { route: "bot-private-inbox:webhook-meta" },
      )
    } catch {
      webhook = null
    }
    const triggerName = (webhook?.name.trim() || "Trigger").slice(0, 120)
    const provider = (webhook?.provider || "generic").slice(0, 64)
    const eventType = (event.eventType.trim() || "event").slice(0, 120)
    const summary = (event.summary.trim() || eventType || "Trigger event").slice(0, 240)
    const imPlatform =
      webhook !== null &&
      webhook.category === "im" &&
      (webhook.provider === "telegram" ||
        webhook.provider === "feishu" ||
        webhook.provider === "slack" ||
        webhook.provider === "wechat")
        ? webhook.provider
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
    await recordPrivateEventInOwnerDm(db, opts.broadcastDmPrivateEvent, {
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
    const updated =
      (await withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "ignored",
            lastError: "schedule_run_not_pending",
          }),
        { route: "bot-private-inbox:schedule-run-not-pending" },
      )) ?? { ...event, status: "ignored", lastError: "schedule_run_not_pending" }
    return { outcome: "ignored", event: updated }
  }

  const nowMs = Date.now()
  const markBlocked = async (reason: string): Promise<DispatchPrivateInboxResult> => {
    await withD1Retry(
      () =>
        communitySchedule.updatePendingRunStatus(db, runId, {
          status: "blocked_access",
          lastError: reason,
          updatedAtMs: nowMs,
        }),
      { route: "bot-private-inbox:schedule-mark-blocked" },
    )
    const updated =
      (await withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "failed",
            lastError: reason,
          }),
        { route: "bot-private-inbox:schedule-inbox-blocked" },
      )) ?? { ...event, status: "failed", lastError: reason }
    await notifyScheduleChange?.(current.ownerUserId, current.eventId, "run_updated")
    return { outcome: "blocked_access", event: updated }
  }

  const markPendingError = async (reason: string): Promise<DispatchPrivateInboxResult> => {
    await withD1Retry(
      () =>
        communitySchedule.updatePendingRunStatus(db, runId, {
          status: "pending",
          lastError: reason,
          updatedAtMs: nowMs,
        }),
      { route: "bot-private-inbox:schedule-mark-pending" },
    )
    const updated =
      (await withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "pending",
            lastError: reason,
          }),
        { route: "bot-private-inbox:schedule-inbox-pending" },
      )) ?? { ...event, status: "pending", lastError: reason }
    await notifyScheduleChange?.(current.ownerUserId, current.eventId, "run_updated")
    return { outcome: "pending", event: updated }
  }

  const botCtx = await withD1Retry(
    () => communityBot.getBotWakeContext(db, current.botUserId),
    { route: "bot-private-inbox:schedule-bot-wake-context" },
  )
  if (botCtx.state !== "ready") {
    if (botCtx.state === "bot_unbound") return markPendingError("bot_unbound")
    return markBlocked(botCtx.state)
  }
  if (botCtx.ownerUserId !== current.ownerUserId) {
    return markBlocked("owner_mismatch")
  }

  const msg = await withD1Retry(
    () => communityMessage.getWakeMessageScopeById(db, current.sourceMessageId),
    { route: "bot-private-inbox:schedule-source-message" },
  )
  if (!msg) return markBlocked("source_message_deleted")

  const channelType = await withD1Retry(
    () => communityChannel.getChannelType(db, msg.channelId),
    { route: "bot-private-inbox:schedule-source-channel-type" },
  )
  const canRead = await canBotAccessMessageSurface(db, msg.channelId, current.botUserId, channelType)
  if (!canRead) return markBlocked("source_message_inaccessible")

  const channelRef = await withD1Retry(
    () =>
      communityAgentInbox.resolveUnreadNoticeChannel(
        db,
        { channelId: msg.channelId },
        current.botUserId,
      ),
    { route: "bot-private-inbox:schedule-source-channel-ref" },
  )
  if (!channelRef) return markBlocked("source_channel_unresolvable")

  const parentEvent = await withD1Retry(
    () => communitySchedule.getScheduleEventById(db, current.ownerUserId, current.eventId),
    { route: "bot-private-inbox:schedule-event" },
  )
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
    await withD1Retry(
      () =>
        communitySchedule.updatePendingRunStatus(db, runId, {
          status: "dispatched",
          lastError: null,
          updatedAtMs: dispatchedAtMs,
        }),
      { route: "bot-private-inbox:schedule-mark-dispatched" },
    )
    const updated =
      (await withD1Retry(
        () =>
          communityBotPrivateInbox.updatePrivateInboxEventStatus(db, event.id, {
            status: "dispatched",
            lastError: null,
            dispatchedAtMs,
            summary: current.titleSnapshot,
            promptText: prompt,
          }),
        { route: "bot-private-inbox:schedule-inbox-dispatched" },
      )) ?? {
        ...event,
        status: "dispatched",
        lastError: null,
        dispatchedAtMs,
        summary: current.titleSnapshot,
        promptText: prompt,
      }
    const scheduleAuditPayload: WakeTriggerPayload = {
      reason: "schedule",
      scheduleId: current.eventId,
      runId: current.id,
      title: (current.titleSnapshot.trim() || "Scheduled task").slice(0, 200),
      ...(channelRef ? { channel: channelRef } : {}),
      ...(typeof msg.seq === "number" && msg.seq > 0 ? { seq: msg.seq } : {}),
    }
    await recordPrivateInboxWakeAudit(db, opts.broadcastBotAuditEvent, {
      botId: current.botUserId,
      ownerUserId: current.ownerUserId,
      launchId: `schrun_${current.id}`,
      payload: scheduleAuditPayload,
    })
    await recordPrivateEventInOwnerDm(db, opts.broadcastDmPrivateEvent, {
      botId: current.botUserId,
      ownerUserId: current.ownerUserId,
      launchId: `schrun_${current.id}`,
      payload: scheduleAuditPayload,
    })
    await notifyScheduleChange?.(current.ownerUserId, current.eventId, "run_updated")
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
): Promise<{ attempted: number; dispatched: number; blocked: number }> {
  if (botIds.length === 0) return { attempted: 0, dispatched: 0, blocked: 0 }
  const limit = opts.limitPerBot ?? BOT_PRIVATE_INBOX_RESYNC_MAX_PER_BOT
  let attempted = 0
  let dispatched = 0
  let blocked = 0
  for (const botId of botIds) {
    const pendingRuns = await withD1Retry(
      () => communitySchedule.listPendingRunsForBot(db, ownerUserId, botId, limit),
      { route: "bot-private-inbox:list-pending-schedule-runs" },
    )
    for (const run of pendingRuns) {
      await withD1Retry(
        () =>
          communityBotPrivateInbox.enqueuePrivateInboxEvent(db, {
            ownerUserId: run.ownerUserId,
            botUserId: run.botUserId,
            sourceKind: "schedule",
            sourceId: run.eventId,
            sourceRefId: run.id,
            dedupeKey: String(run.scheduledAtMs),
            eventType: "schedule.triggered",
            summary: run.titleSnapshot,
            promptText: "",
            status: "pending",
            nowMs: run.createdAtMs,
          }),
        { route: "bot-private-inbox:backfill-schedule-run" },
      )
    }
    const pending = await withD1Retry(
      () => communityBotPrivateInbox.listPendingPrivateInboxEventsForBot(db, botId, limit),
      { route: "bot-private-inbox:list-pending-resync" },
    )
    for (const item of pending) {
      if (item.ownerUserId !== ownerUserId) continue
      const result = await dispatchBotPrivateInboxEvent(db, pushAgentEvent, item, opts)
      if (result.outcome !== "ignored") attempted += 1
      if (result.outcome === "dispatched") dispatched += 1
      if (result.outcome === "blocked_access") blocked += 1
    }
  }
  return { attempted, dispatched, blocked }
}
