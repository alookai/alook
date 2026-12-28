import { eq } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import { BOT_PRIVATE_INBOX_RESYNC_MAX_PER_BOT } from "./bot-private-inbox"
import type { ChannelRef, HostCommand } from "./cli-contract"
import { formatCanonicalRef } from "./cli-contract"
import type { Database } from "../db"
import { runBatchDynamic } from "../db/batch"
import { chunk } from "../db/queries/chunk"
import { withD1Retry } from "../db/resilience"
import { communityChannel } from "../db/community-schema"
import { mapWithConcurrency } from "../lib/concurrency"
import * as communityAgentInbox from "../db/queries/community/agent-inbox"
import * as communityBot from "../db/queries/community/bot"
import * as communityBotAuditLog from "../db/queries/community/bot-audit-log"
import type { WakeTriggerPayload } from "../db/queries/community/bot-audit-log"
import * as communityBotPrivateInbox from "../db/queries/community/bot-private-inbox"
import type { StoredBotPrivateInboxEvent } from "../db/queries/community/bot-private-inbox"
import * as communityBotWebhook from "../db/queries/community/bot-webhook"
import * as communityMessage from "../db/queries/community/message"
import * as communityNotificationEligibility from "../db/queries/community/notification-eligibility"
import * as communitySchedule from "../db/queries/community/schedule"
import { buildChannelIdAuthQuery } from "./kernel/authorize"
import { evaluateResolvedAuthRow, type RawAuthChannelRow } from "./kernel/authorize-eval"
import { resolveModelConfig } from "./bot-model"
import { makeRuntimeConfig } from "../runtime-config"
import { buildScheduleEventPrompt, utf8ByteLength } from "./schedule"
import { resolvePageCreatorBot, resolvePageInteractiveAccess } from "./doc-storage"
import { isStoredChannelType, type StoredChannelType } from "../lib/community-roles"
import { formatHandle } from "../lib/discriminator"

const BATCH_CONCURRENCY = 6
const SURFACE_BATCH_MAX_QUERIES = 25
export const STATUS_COMMIT_MAX_STATEMENTS = 50
export const PRIVATE_INBOX_PUSH_BATCH_MAX_COMMANDS = 64
export const PRIVATE_INBOX_PUSH_BATCH_MAX_BYTES = 512 * 1024

type AgentEventCommand = Extract<HostCommand, { type: "agent:event" }>
type ScheduleChange = { ownerUserId: string; eventId: string; reason: "run_updated" }
type BotWakeCtx = Awaited<ReturnType<typeof communityBot.getBotWakeContext>>
type ReadyBotCtx = Extract<BotWakeCtx, { state: "ready" }>
type SurfacePair = { key: string; channelId: string; botUserId: string }

type SurfaceResolution = {
  canRead: boolean
  channelType: StoredChannelType | null
  channelRef: ChannelRef | null
  prefetchedChannel: communityAgentInbox.PrefetchedScopeChannel | null
}

export type PushAgentEventFn = (
  machineId: string,
  command: AgentEventCommand,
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

export interface DispatchPrivateInboxOpts {
  notifyScheduleChange?: NotifyScheduleChangeFn
  notifyScheduleChangesBatch?: (changes: ReadonlyArray<ScheduleChange>) => Promise<void>
  broadcastBotAuditEvent?: BroadcastBotAuditEventFn
  broadcastBotAuditEventsBatch?: (events: ReadonlyArray<BotAuditWakeBroadcastEvent>) => Promise<void>
  pushAgentEventsBatch?: (
    machineId: string,
    commands: ReadonlyArray<AgentEventCommand>,
  ) => Promise<{ sent: number; unsupported?: boolean }>
  waitUntil?: (promise: Promise<unknown>) => void
  prefetchedEvent?: communitySchedule.StoredScheduleEvent
  prefetchedEventsById?: ReadonlyMap<string, communitySchedule.StoredScheduleEvent>
  onEventOutcome?: (
    event: StoredBotPrivateInboxEvent,
    outcome: DispatchPrivateInboxResult["outcome"],
  ) => void
}

export interface DispatchPrivateInboxResult {
  outcome: "dispatched" | "pending" | "blocked_access" | "failed" | "ignored"
  event: StoredBotPrivateInboxEvent
}

function buildAgentEventCommand(
  botCtx: ReadyBotCtx,
  launchId: string,
  prompt: string,
): AgentEventCommand {
  return {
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
    launchId,
    prompt,
  }
}

function buildWebhookOrPageAuditPayload(
  event: StoredBotPrivateInboxEvent,
  webhook: communityBotWebhook.StoredBotWebhook | null,
): WakeTriggerPayload {
  const triggerName = (
    event.sourceKind === "page"
      ? event.chatLabel?.trim() || "Alook Page"
      : webhook?.name.trim() || "Trigger"
  ).slice(0, 120)
  const provider = (
    event.sourceKind === "page" ? "alook-page" : webhook?.provider || "generic"
  ).slice(0, 64)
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
  if (imPlatform) {
    return {
      reason: "im",
      triggerId: event.sourceId,
      triggerName,
      platform: imPlatform,
      senderLabel: (event.senderLabel?.trim() || event.senderId?.trim() || "Unknown sender").slice(0, 120),
      ...(event.chatLabel?.trim() ? { chatLabel: event.chatLabel.trim().slice(0, 120) } : {}),
      summary,
    }
  }
  return { reason: "webhook", triggerId: event.sourceId, triggerName, provider, eventType, summary }
}

function buildScheduleAuditPayload(
  run: communitySchedule.StoredScheduleRun,
  channelRef: ChannelRef | null,
  seq: number | null,
): WakeTriggerPayload {
  return {
    reason: "schedule",
    scheduleId: run.eventId,
    runId: run.id,
    title: (run.titleSnapshot.trim() || "Scheduled task").slice(0, 200),
    ...(channelRef ? { channel: channelRef } : {}),
    ...(typeof seq === "number" && seq > 0 ? { seq } : {}),
  }
}

const DENIED_SURFACE: SurfaceResolution = {
  canRead: false,
  channelType: null,
  channelRef: null,
  prefetchedChannel: null,
}

function evaluateSurfaceAuthRow(
  row: RawAuthChannelRow | undefined,
  botUserId: string,
  notifLookup?: communityNotificationEligibility.NotificationSettingLookup,
): SurfaceResolution {
  const auth = evaluateResolvedAuthRow(row, botUserId, { includeCommunicationChecks: true })
  if (
    !auth.ok || !auth.resolved.canWrite || !row?.ch?.id || !isStoredChannelType(row.ch.type)
    || auth.resolved.channel.archived || auth.resolved.parentChannel?.archived
  ) {
    return DENIED_SURFACE
  }
  const resolvedCh = auth.resolved.channel
  const baseLookup = notifLookup ?? { byChannelId: new Map(), byServerId: new Map() }
  const effectiveLookup = resolvedCh.parentChannelId && resolvedCh.parentDefaultNotificationLevel
    ? {
        ...baseLookup,
        channelDefaultByChannelId: new Map([[resolvedCh.parentChannelId, resolvedCh.parentDefaultNotificationLevel]]),
      }
    : baseLookup
  const level = communityNotificationEligibility.resolveEffectiveNotificationLevel(effectiveLookup, resolvedCh)
  if (!communityNotificationEligibility.notificationLevelAllowsMentions(level)) return DENIED_SURFACE
  const ch = row.ch
  const chId = ch.id!
  const storedType: StoredChannelType = row.ch.type
  const prefetchedChannel: communityAgentInbox.PrefetchedScopeChannel = {
    id: chId,
    name: ch.name,
    type: storedType,
    serverId: ch.serverId,
    parentChannelId: ch.parentChannelId,
    parentMessageId: ch.parentMessageId,
  }
  let channelRef: ChannelRef | null = null
  if (storedType === "dm") {
    if (row.dmPeerName && row.dmPeerDisc) {
      channelRef = formatCanonicalRef({
        type: "dm",
        peerSegment: formatHandle(row.dmPeerName, row.dmPeerDisc),
      })
    }
  } else if (storedType === "group_dm") {
    channelRef = formatCanonicalRef({ type: "group_dm", groupId: chId })
  } else if (!ch.parentChannelId && !ch.parentMessageId && ch.serverId && row.srvName && row.srvDisc) {
    channelRef = formatCanonicalRef({
      type: storedType,
      serverHandle: formatHandle(row.srvName, row.srvDisc),
      name: ch.name ?? undefined,
    })
  }
  return { canRead: true, channelType: storedType, channelRef, prefetchedChannel }
}

async function fetchSurfacesBatch(
  db: Database,
  pairs: ReadonlyArray<SurfacePair>,
): Promise<Map<string, SurfaceResolution>> {
  const out = new Map<string, SurfaceResolution>()
  if (pairs.length === 0) return out
  const uniqueBotIds = [...new Set(pairs.map((p) => p.botUserId))]
  const slices = chunk([...pairs], SURFACE_BATCH_MAX_QUERIES)
  const [notifLookups, rawSlices] = await Promise.all([
    withD1Retry(
      () => communityNotificationEligibility.loadNotificationSettingLookupsForUsers(db, uniqueBotIds),
      { route: "bot-private-inbox:schedule-notif-settings-batch" },
    ),
    mapWithConcurrency(slices, 1, (slice) =>
      withD1Retry(
        () =>
          runBatchDynamic(
            db,
            slice.map((p) =>
              buildChannelIdAuthQuery(db, p.botUserId, true, eq(communityChannel.id, p.channelId)),
            ),
          ),
        { route: "bot-private-inbox:schedule-surfaces-batch" },
      ),
    ),
  ])
  const needRefFallback = new Map<
    string,
    Array<{ pair: SurfacePair; surface: SurfaceResolution }>
  >()
  for (let s = 0; s < slices.length; s++) {
    const slice = slices[s]!
    const rawResults = rawSlices[s]!
    for (let i = 0; i < slice.length; i++) {
      const pair = slice[i]!
      const rows = rawResults[i] as RawAuthChannelRow[] | undefined
      const resolved = evaluateSurfaceAuthRow(rows?.[0], pair.botUserId, notifLookups.get(pair.botUserId))
      out.set(pair.key, resolved)
      if (resolved.canRead && !resolved.channelRef) {
        const refKey = `${pair.channelId}\0${resolved.channelType === "dm" ? pair.botUserId : "*"}`
        const list = needRefFallback.get(refKey) ?? []
        list.push({ pair, surface: resolved })
        needRefFallback.set(refKey, list)
      }
    }
  }
  if (needRefFallback.size > 0) {
    await mapWithConcurrency([...needRefFallback.values()], BATCH_CONCURRENCY, async (items) => {
      const first = items[0]!
      const ref = await withD1Retry(
        () =>
          communityAgentInbox.resolveUnreadNoticeChannel(
            db,
            { channelId: first.pair.channelId, channel: first.surface.prefetchedChannel! },
            first.pair.botUserId,
          ),
        { route: "bot-private-inbox:schedule-source-channel-ref" },
      )
      for (const { pair, surface } of items) out.set(pair.key, { ...surface, channelRef: ref })
    })
  }
  return out
}

async function loadBotWakeContexts(
  db: Database,
  botIds: Iterable<string>,
): Promise<Map<string, BotWakeCtx>> {
  const unique = [...new Set(botIds)]
  if (unique.length === 0) return new Map()
  if (unique.length === 1) {
    const ctx = await withD1Retry(() => communityBot.getBotWakeContext(db, unique[0]!), {
      route: "bot-private-inbox:bot-wake-context",
    })
    return new Map([[unique[0]!, ctx]])
  }
  return withD1Retry(() => communityBot.getBotWakeContexts(db, unique), {
    route: "bot-private-inbox:bot-wake-contexts-batch",
  })
}

async function loadScheduleEvents(
  db: Database,
  events: readonly StoredBotPrivateInboxEvent[],
  opts: DispatchPrivateInboxOpts,
): Promise<Map<string, communitySchedule.StoredScheduleEvent>> {
  const out = new Map<string, communitySchedule.StoredScheduleEvent>()
  if (opts.prefetchedEvent) {
    out.set(`${opts.prefetchedEvent.ownerUserId}\0${opts.prefetchedEvent.id}`, opts.prefetchedEvent)
  }
  if (opts.prefetchedEventsById) {
    for (const ev of opts.prefetchedEventsById.values()) out.set(`${ev.ownerUserId}\0${ev.id}`, ev)
  }
  const byOwner = new Map<string, Set<string>>()
  for (const ev of events) {
    if (ev.sourceKind !== "schedule" || !ev.sourceRefId || out.has(`${ev.ownerUserId}\0${ev.sourceId}`)) {
      continue
    }
    const set = byOwner.get(ev.ownerUserId) ?? new Set<string>()
    set.add(ev.sourceId)
    byOwner.set(ev.ownerUserId, set)
  }
  if (byOwner.size === 1) {
    const [ownerUserId, ids] = [...byOwner.entries()][0]!
    const map = await withD1Retry(
      () => communitySchedule.getScheduleEventsByIds(db, ownerUserId, [...ids]),
      { route: "bot-private-inbox:schedule-events-batch" },
    )
    for (const [eventId, ev] of map) out.set(`${ownerUserId}\0${eventId}`, ev)
  } else if (byOwner.size > 1) {
    const map = await withD1Retry(
      () => communitySchedule.getScheduleEventsForOwners(db, byOwner),
      { route: "bot-private-inbox:schedule-events-batch" },
    )
    for (const [key, ev] of map) out.set(key, ev)
  }
  return out
}

async function loadWebhooks(
  db: Database,
  events: readonly StoredBotPrivateInboxEvent[],
): Promise<Map<string, communityBotWebhook.StoredBotWebhook>> {
  const out = new Map<string, communityBotWebhook.StoredBotWebhook>()
  const byOwner = new Map<string, Set<string>>()
  for (const ev of events) {
    if (ev.sourceKind === "schedule" || ev.sourceKind === "page") continue
    const set = byOwner.get(ev.ownerUserId) ?? new Set<string>()
    set.add(ev.sourceId)
    byOwner.set(ev.ownerUserId, set)
  }
  if (byOwner.size === 1) {
    const [ownerUserId, ids] = [...byOwner.entries()][0]!
    const map = await withD1Retry(
      () => communityBotWebhook.getBotWebhooksByIds(db, ownerUserId, [...ids]),
      { route: "bot-private-inbox:webhooks-batch" },
    ).catch(() => new Map<string, communityBotWebhook.StoredBotWebhook>())
    for (const wh of map.values()) out.set(`${ownerUserId}\0${wh.botUserId}\0${wh.id}`, wh)
  } else if (byOwner.size > 1) {
    return withD1Retry(
      () => communityBotWebhook.getBotWebhooksForOwners(db, byOwner),
      { route: "bot-private-inbox:webhooks-batch" },
    ).catch(() => new Map<string, communityBotWebhook.StoredBotWebhook>())
  }
  return out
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

type ReadyEntry = {
  index: number
  event: StoredBotPrivateInboxEvent
  botUserId: string
  ownerUserId: string
  machineId: string
  command: AgentEventCommand
  scheduleRun: communitySchedule.StoredScheduleRun | null
  promptText: string | null
  auditPayload: WakeTriggerPayload
}

export function chunkAgentEventEntries<T extends { command: AgentEventCommand }>(
  entries: readonly T[],
): T[][] {
  const chunks: T[][] = []
  let current: T[] = []
  let currentBytes = 32
  for (const entry of entries) {
    const entryBytes = utf8ByteLength(JSON.stringify(entry.command)) + 2
    if (
      current.length > 0 &&
      (current.length >= PRIVATE_INBOX_PUSH_BATCH_MAX_COMMANDS ||
        currentBytes + entryBytes > PRIVATE_INBOX_PUSH_BATCH_MAX_BYTES)
    ) {
      chunks.push(current)
      current = []
      currentBytes = 32
    }
    current.push(entry)
    currentBytes += entryBytes
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

export async function commitStatusGroups(
  db: Database,
  groups: ReadonlyArray<readonly BatchItem<"sqlite">[]>,
): Promise<void> {
  const batches: BatchItem<"sqlite">[][] = []
  let current: BatchItem<"sqlite">[] = []
  for (const group of groups) {
    if (current.length > 0 && current.length + group.length > STATUS_COMMIT_MAX_STATEMENTS) {
      batches.push(current)
      current = []
    }
    current.push(...group)
  }
  if (current.length > 0) batches.push(current)
  // Intentional chunk(..., 1): runs pre-packed <=50-statement batches sequentially while satisfying loop-await-db.
  for (const [batch] of chunk(batches, 1)) {
    await withD1Retry(() => runBatchDynamic(db, batch!), {
      route: "bot-private-inbox:status-commit",
    })
  }
}

async function dispatchPrivateInboxCore(
  db: Database,
  pushAgentEvent: PushAgentEventFn,
  events: readonly StoredBotPrivateInboxEvent[],
  opts: DispatchPrivateInboxOpts,
): Promise<DispatchPrivateInboxResult[]> {
  if (events.length === 0) return []

  const warnBroadcast = (meta: Record<string, unknown>) => (err: unknown) => {
    console.warn("private_inbox_wake_trigger_broadcast_failed", { ...meta, err: String(err) })
  }
  const broadcastAudits = opts.broadcastBotAuditEventsBatch
    ? (evs: ReadonlyArray<BotAuditWakeBroadcastEvent>) =>
        opts.broadcastBotAuditEventsBatch!(evs).catch(warnBroadcast({ count: evs.length }))
    : opts.broadcastBotAuditEvent
      ? (evs: ReadonlyArray<BotAuditWakeBroadcastEvent>) =>
          Promise.all(
            evs.map((ev) =>
              opts.broadcastBotAuditEvent!(ev).catch(
                warnBroadcast({ botId: ev.botId, launchId: ev.launchId }),
              ),
            ),
          )
      : null
  const notifySchedules = opts.notifyScheduleChangesBatch
    ? (chs: ReadonlyArray<ScheduleChange>) =>
        opts.notifyScheduleChangesBatch!(chs).catch(() => undefined)
    : opts.notifyScheduleChange
      ? (chs: ReadonlyArray<ScheduleChange>) =>
          Promise.all(
            chs.map((ch) =>
              opts.notifyScheduleChange!(ch.ownerUserId, ch.eventId, ch.reason).catch(() => undefined),
            ),
          )
      : null

  const botIdSet = new Set<string>()
  const scheduleRunIdSet = new Set<string>()
  for (const ev of events) {
    if (ev.sourceKind === "schedule") {
      if (!ev.sourceRefId) continue
      scheduleRunIdSet.add(ev.sourceRefId)
    }
    botIdSet.add(ev.botUserId)
  }

  const [botCtxMap, runsById, scheduleEventsByKey, webhooksByKey] = await Promise.all([
    loadBotWakeContexts(db, botIdSet),
    scheduleRunIdSet.size > 0
      ? withD1Retry(() => communitySchedule.getScheduleRunsByIds(db, [...scheduleRunIdSet]), {
          route: "bot-private-inbox:schedule-get-runs-batch",
        })
      : Promise.resolve(new Map<string, communitySchedule.StoredScheduleRun>()),
    loadScheduleEvents(db, events, opts),
    loadWebhooks(db, events),
  ])

  const pendingScheduleRuns: communitySchedule.StoredScheduleRun[] = []
  const scheduleMsgIds = new Set<string>()
  const extraBotIds = new Set<string>()
  for (const ev of events) {
    if (ev.sourceKind !== "schedule" || !ev.sourceRefId) continue
    const run = runsById.get(ev.sourceRefId)
    if (!run || run.status !== "pending") continue
    pendingScheduleRuns.push(run)
    if (!botCtxMap.has(run.botUserId)) extraBotIds.add(run.botUserId)
    scheduleMsgIds.add(run.sourceMessageId)
  }
  const [wakeMessagesById, extraBotCtxMap] = await Promise.all([
    scheduleMsgIds.size > 0
      ? withD1Retry(() => communityMessage.getWakeMessageScopesByIds(db, [...scheduleMsgIds]), {
          route: "bot-private-inbox:schedule-source-messages-batch",
        })
      : Promise.resolve(new Map()),
    loadBotWakeContexts(db, extraBotIds),
  ])
  for (const [botId, ctx] of extraBotCtxMap) botCtxMap.set(botId, ctx)

  const seenSurfaceKeys = new Set<string>()
  const surfacePairs: SurfacePair[] = []
  for (const run of pendingScheduleRuns) {
    const botCtx = botCtxMap.get(run.botUserId)
    if (!botCtx || botCtx.state !== "ready" || botCtx.ownerUserId !== run.ownerUserId) continue
    const msg = wakeMessagesById.get(run.sourceMessageId)
    if (!msg) continue
    const key = `${msg.channelId}\0${run.botUserId}`
    if (!seenSurfaceKeys.has(key)) {
      seenSurfaceKeys.add(key)
      surfacePairs.push({ key, channelId: msg.channelId, botUserId: run.botUserId })
    }
  }
  const pageEventsToCheck = events.filter((ev) => {
    if (ev.sourceKind !== "page") return false
    const botCtx = botCtxMap.get(ev.botUserId)
    return botCtx?.state === "ready" && botCtx.ownerUserId === ev.ownerUserId
  })

  const pageAccessByEventId = new Map<string, "allowed" | "revoked" | "error">()
  const [surfaceByKey] = await Promise.all([
    fetchSurfacesBatch(db, surfacePairs),
    pageEventsToCheck.length > 0
      ? mapWithConcurrency(pageEventsToCheck, BATCH_CONCURRENCY, async (ev) => {
          try {
            const allowed = await canDispatchPagePrivateInboxEvent(db, ev)
            pageAccessByEventId.set(ev.id, allowed ? "allowed" : "revoked")
          } catch (err) {
            console.warn("private_inbox_page_access_check_failed", {
              eventId: ev.id,
              err: String(err),
            })
            pageAccessByEventId.set(ev.id, "error")
          }
        })
      : Promise.resolve(),
  ])

  const nowMs = Date.now()
  const statusGroups: Array<readonly BatchItem<"sqlite">[]> = []
  const results = new Array<DispatchPrivateInboxResult>(events.length)
  const scheduleChanges = new Map<string, ScheduleChange>()
  const addScheduleChange = (ownerUserId: string, eventId: string) => {
    scheduleChanges.set(`${ownerUserId}\0${eventId}`, {
      ownerUserId,
      eventId,
      reason: "run_updated",
    })
  }
  const setInboxResult = (
    index: number,
    event: StoredBotPrivateInboxEvent,
    outcome: DispatchPrivateInboxResult["outcome"],
    patch: Parameters<typeof communityBotPrivateInbox.buildUpdatePrivateInboxEventStatusStatement>[2],
    runStatement?: BatchItem<"sqlite">,
  ) => {
    const inboxStmt = communityBotPrivateInbox.buildUpdatePrivateInboxEventStatusStatement(
      db,
      event.id,
      patch,
    )
    statusGroups.push(runStatement ? [runStatement, inboxStmt] : [inboxStmt])
    results[index] = {
      outcome,
      event: {
        ...event,
        status: patch.status,
        lastError: patch.lastError,
        ...(patch.dispatchedAtMs !== undefined ? { dispatchedAtMs: patch.dispatchedAtMs } : {}),
        ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
        ...(patch.promptText !== undefined ? { promptText: patch.promptText } : {}),
      },
    }
  }

  const readyEntries: ReadyEntry[] = []
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!
    if (event.sourceKind === "schedule") {
      const runId = event.sourceRefId
      if (!runId) {
        setInboxResult(index, event, "ignored", {
          status: "ignored",
          lastError: "schedule_run_missing",
          onlyIfStatus: "pending",
        })
        continue
      }
      const run = runsById.get(runId)
      if (!run || run.status !== "pending") {
        if (run?.status === "dispatched") {
          results[index] = { outcome: "ignored", event: { ...event, status: "dispatched" } }
        } else {
          setInboxResult(index, event, "ignored", {
            status: "ignored",
            lastError: "schedule_run_not_pending",
            onlyIfStatus: "pending",
          })
        }
        continue
      }
      const markScheduleFailure = (
        runStatus: "blocked_access" | "pending",
        inboxStatus: "failed" | "pending",
        reason: string,
      ) => {
        const runStmt = communitySchedule.buildUpdatePendingRunStatusStatement(db, run.id, {
          status: runStatus,
          lastError: reason,
          updatedAtMs: nowMs,
        })
        setInboxResult(
          index,
          event,
          runStatus,
          { status: inboxStatus, lastError: reason, onlyIfStatus: "pending" },
          runStmt,
        )
        addScheduleChange(run.ownerUserId, run.eventId)
      }

      const botCtx = botCtxMap.get(run.botUserId) ?? { state: "bot_missing" as const }
      if (botCtx.state !== "ready") {
        if (botCtx.state === "bot_unbound") markScheduleFailure("pending", "pending", "bot_unbound")
        else markScheduleFailure("blocked_access", "failed", botCtx.state)
        continue
      }
      if (botCtx.ownerUserId !== run.ownerUserId) {
        markScheduleFailure("blocked_access", "failed", "owner_mismatch")
        continue
      }
      const msg = wakeMessagesById.get(run.sourceMessageId)
      if (!msg) {
        markScheduleFailure("blocked_access", "failed", "source_message_deleted")
        continue
      }
      const surface = surfaceByKey.get(`${msg.channelId}\0${run.botUserId}`)
      if (!surface?.canRead) {
        markScheduleFailure("blocked_access", "failed", "source_message_inaccessible")
        continue
      }
      if (!surface.channelRef) {
        markScheduleFailure("blocked_access", "failed", "source_channel_unresolvable")
        continue
      }
      const parentEvent = scheduleEventsByKey.get(`${run.ownerUserId}\0${run.eventId}`) ?? null
      const prompt = buildScheduleEventPrompt({
        eventId: run.eventId,
        title: run.titleSnapshot,
        description: run.descriptionSnapshot,
        scheduledAtMs: run.scheduledAtMs,
        channelRef: surface.channelRef,
        seq: msg.seq,
        channelType: surface.channelType,
        recurrence: parentEvent?.recurrence ?? null,
        botHandle: `@${formatHandle(botCtx.name, botCtx.discriminator)}`,
      })
      readyEntries.push({
        index,
        event,
        botUserId: run.botUserId,
        ownerUserId: run.ownerUserId,
        machineId: botCtx.machineId,
        command: buildAgentEventCommand(botCtx, `schrun_${run.id}`, prompt),
        scheduleRun: run,
        promptText: prompt,
        auditPayload: buildScheduleAuditPayload(run, surface.channelRef, msg.seq),
      })
      continue
    }

    const botCtx = botCtxMap.get(event.botUserId) ?? { state: "bot_missing" as const }
    if (botCtx.state !== "ready") {
      const status = botCtx.state === "bot_unbound" ? "pending" : "failed"
      setInboxResult(index, event, status, { status, lastError: botCtx.state })
      continue
    }
    if (botCtx.ownerUserId !== event.ownerUserId) {
      setInboxResult(index, event, "failed", { status: "failed", lastError: "owner_mismatch" })
      continue
    }
    if (event.sourceKind === "page") {
      const accessState = pageAccessByEventId.get(event.id)
      if (accessState === "error") {
        setInboxResult(index, event, "pending", {
          status: "pending",
          lastError: "page_access_check_failed",
          onlyIfStatus: "pending",
        })
        continue
      }
      if (accessState !== "allowed") {
        setInboxResult(index, event, "blocked_access", {
          status: "failed",
          lastError: "page_access_revoked",
          onlyIfStatus: "pending",
        })
        continue
      }
    }
    const webhook =
      event.sourceKind === "page"
        ? null
        : (webhooksByKey.get(`${event.ownerUserId}\0${event.botUserId}\0${event.sourceId}`) ?? null)
    readyEntries.push({
      index,
      event,
      botUserId: event.botUserId,
      ownerUserId: event.ownerUserId,
      machineId: botCtx.machineId,
      command: buildAgentEventCommand(botCtx, event.id, event.promptText),
      scheduleRun: null,
      promptText: null,
      auditPayload: buildWebhookOrPageAuditPayload(event, webhook),
    })
  }

  const dispatchedEntries: ReadyEntry[] = []
  const offlineEntries: ReadyEntry[] = []
  const pushOneEntry = async (entry: ReadyEntry) => {
    try {
      const push = await pushAgentEvent(entry.machineId, entry.command)
      if (push.sent > 0) dispatchedEntries.push(entry)
      else offlineEntries.push(entry)
    } catch (err) {
      console.warn("private_inbox_push_event_failed", {
        machineId: entry.machineId,
        launchId: entry.command.launchId,
        err: String(err),
      })
      offlineEntries.push(entry)
    }
  }
  if (readyEntries.length > 0) {
    const byMachine = new Map<string, ReadyEntry[]>()
    for (const entry of readyEntries) {
      const list = byMachine.get(entry.machineId) ?? []
      list.push(entry)
      byMachine.set(entry.machineId, list)
    }
    await mapWithConcurrency(
      [...byMachine.entries()],
      BATCH_CONCURRENCY,
      async ([machineId, list]) => {
        let batchUnsupported = !opts.pushAgentEventsBatch
        for (const chunkEntries of chunkAgentEventEntries(list)) {
          if (!batchUnsupported && chunkEntries.length > 1) {
            try {
              const push = await opts.pushAgentEventsBatch!(
                machineId,
                chunkEntries.map((e) => e.command),
              )
              if (!push.unsupported) {
                if (push.sent > 0) dispatchedEntries.push(...chunkEntries)
                else offlineEntries.push(...chunkEntries)
                continue
              }
              batchUnsupported = true
            } catch (err) {
              console.warn("private_inbox_push_batch_failed", {
                machineId,
                count: chunkEntries.length,
                err: String(err),
              })
              offlineEntries.push(...chunkEntries)
              continue
            }
          }
          for (const entry of chunkEntries) await pushOneEntry(entry)
        }
      },
    )
  }

  const commitAtMs = Date.now()
  const recordPushOutcome = (entry: ReadyEntry, delivered: boolean) => {
    const run = entry.scheduleRun
    const runStmt = run
      ? communitySchedule.buildUpdatePendingRunStatusStatement(db, run.id, {
          status: delivered ? "dispatched" : "pending",
          lastError: delivered ? null : "machine_offline",
          updatedAtMs: commitAtMs,
        })
      : undefined
    if (run) addScheduleChange(run.ownerUserId, run.eventId)
    setInboxResult(
      entry.index,
      entry.event,
      delivered ? "dispatched" : "pending",
      delivered
        ? {
            status: "dispatched",
            lastError: null,
            dispatchedAtMs: commitAtMs,
            ...(run
              ? { summary: run.titleSnapshot, promptText: entry.promptText ?? entry.event.promptText }
              : {}),
          }
        : { status: "pending", lastError: "machine_offline", onlyIfStatus: "pending" },
      runStmt,
    )
  }
  for (const entry of dispatchedEntries) recordPushOutcome(entry, true)
  for (const entry of offlineEntries) recordPushOutcome(entry, false)

  const auditBroadcastEvents: BotAuditWakeBroadcastEvent[] = []
  await Promise.all([
    commitStatusGroups(db, statusGroups),
    dispatchedEntries.length > 0
      ? (async () => {
          try {
            const auditInputs = dispatchedEntries.map((entry) => ({
              botId: entry.botUserId,
              launchId: entry.command.launchId,
              payload: entry.auditPayload,
            }))
            const insertedRows =
              auditInputs.length === 1
                ? [await communityBotAuditLog.insertBotAuditWakeTrigger(db, auditInputs[0]!)]
                : await communityBotAuditLog.insertBotAuditWakeTriggersBatch(db, auditInputs)
            for (let i = 0; i < dispatchedEntries.length; i++) {
              const entry = dispatchedEntries[i]!
              const inserted = insertedRows[i]
              if (!inserted) continue
              auditBroadcastEvents.push({
                botId: entry.botUserId,
                ownerUserId: entry.ownerUserId,
                id: inserted.id,
                kind: "wake_trigger",
                payload: entry.auditPayload,
                createdAt: inserted.createdAt,
                launchId: entry.command.launchId,
              })
            }
          } catch (err) {
            console.warn("private_inbox_wake_trigger_audit_failed", {
              count: dispatchedEntries.length,
              err: String(err),
            })
          }
        })()
      : Promise.resolve(),
  ])

  const scheduleChangeList = [...scheduleChanges.values()]
  const notifyPromise = Promise.all([
    auditBroadcastEvents.length > 0 && broadcastAudits
      ? broadcastAudits(auditBroadcastEvents)
      : Promise.resolve(),
    scheduleChangeList.length > 0 && notifySchedules
      ? notifySchedules(scheduleChangeList)
      : Promise.resolve(),
  ])
  if (opts.waitUntil) opts.waitUntil(notifyPromise)
  else await notifyPromise

  return results
}

export async function dispatchBotPrivateInboxEvent(
  db: Database,
  pushAgentEvent: PushAgentEventFn,
  event: StoredBotPrivateInboxEvent,
  opts: DispatchPrivateInboxOpts = {},
): Promise<DispatchPrivateInboxResult> {
  const [result] = await dispatchPrivateInboxCore(db, pushAgentEvent, [event], opts)
  return result!
}

export async function dispatchBotPrivateInboxEventsBatch(
  db: Database,
  pushAgentEvent: PushAgentEventFn,
  events: readonly StoredBotPrivateInboxEvent[],
  opts: DispatchPrivateInboxOpts = {},
): Promise<{ attempted: number; dispatched: number; blocked: number; dispatchedBotIds: string[] }> {
  if (events.length === 0) return { attempted: 0, dispatched: 0, blocked: 0, dispatchedBotIds: [] }
  const results = await dispatchPrivateInboxCore(db, pushAgentEvent, events, opts)
  let attempted = 0
  let dispatched = 0
  let blocked = 0
  const dispatchedBotIds = new Set<string>()
  for (const r of results) {
    opts.onEventOutcome?.(r.event, r.outcome)
    if (r.outcome !== "ignored") attempted += 1
    if (r.outcome === "dispatched") {
      dispatched += 1
      dispatchedBotIds.add(r.event.botUserId)
    } else if (r.outcome === "blocked_access") {
      blocked += 1
    }
  }
  return { attempted, dispatched, blocked, dispatchedBotIds: [...dispatchedBotIds] }
}

export async function resyncBotPrivateInboxForBots(
  db: Database,
  pushAgentEvent: PushAgentEventFn,
  ownerUserId: string,
  botIds: readonly string[],
  opts: DispatchPrivateInboxOpts & { limitPerBot?: number } = {},
): Promise<{ attempted: number; dispatched: number; blocked: number; dispatchedBotIds: string[] }> {
  if (botIds.length === 0) return { attempted: 0, dispatched: 0, blocked: 0, dispatchedBotIds: [] }
  const limit = opts.limitPerBot ?? BOT_PRIVATE_INBOX_RESYNC_MAX_PER_BOT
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

  const existingScheduleRefIds = new Set(
    [...initialPendingByBot.values()]
      .flat()
      .filter((item) => item.sourceKind === "schedule" && item.sourceRefId)
      .map((item) => item.sourceRefId!),
  )
  const runsToBackfill = [...pendingRunsByBot.values()]
    .flat()
    .filter((run) => !existingScheduleRefIds.has(run.id))
  const backfilledBotIds = [...new Set(runsToBackfill.map((run) => run.botUserId))]
  if (runsToBackfill.length > 0) {
    await withD1Retry(
      () => communityBotPrivateInbox.backfillSchedulePrivateInboxEventsBatch(db, runsToBackfill),
      { route: "bot-private-inbox:backfill-schedule-runs-batch" },
    )
  }

  const refreshedPendingByBot =
    backfilledBotIds.length > 0
      ? await withD1Retry(
          () =>
            communityBotPrivateInbox.listPendingPrivateInboxEventsForBots(
              db,
              backfilledBotIds,
              limit,
            ),
          { route: "bot-private-inbox:list-pending-resync-refreshed" },
        )
      : null

  const eventsToDispatch = uniqueBotIds.flatMap((botId) =>
    (refreshedPendingByBot?.get(botId) ?? initialPendingByBot.get(botId) ?? []).filter(
      (item) => item.ownerUserId === ownerUserId,
    ),
  )
  return dispatchBotPrivateInboxEventsBatch(db, pushAgentEvent, eventsToDispatch, opts)
}
