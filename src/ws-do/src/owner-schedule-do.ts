import { DurableObject } from "cloudflare:workers"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
import { assertNever, createLogger, WS_EVENTS, type HostCommand } from "@alook/shared"
import {
  dispatchBotPrivateInboxEventsBatch,
  resyncBotPrivateInboxForBots,
  type BotAuditWakeBroadcastEvent,
  type DispatchPrivateInboxResult,
} from "@alook/shared/bot-private-inbox-dispatch"
import { notifyUserDOBatch } from "./ws-durable/user-broadcast-batch"
import { recordWsDoAnalyticsEvent } from "./ws-durable/analytics"

const log = createLogger({ service: "owner-schedule-do" })

const OWNER_USER_ID_KEY = "ownerUserId"
const ALARM_EVENT_BATCH_LIMIT = 25
const RESYNC_RUN_BATCH_LIMIT = 50

type ScheduleChangeReason = "created" | "updated" | "deleted" | "run_updated"
type ScheduleChange = { ownerUserId: string; eventId: string; reason: ScheduleChangeReason }
type AlarmOutcome = "dispatched" | "skipped" | "blocked_access" | "pending" | "error"

function toAnalyticsOutcome(outcome: AlarmOutcome): "ok" | "cancelled" | "error" {
  switch (outcome) {
    case "dispatched":
      return "ok"
    case "skipped":
    case "pending":
      return "cancelled"
    case "blocked_access":
    case "error":
      return "error"
    default:
      return assertNever(outcome, "schedule.alarm_fire")
  }
}

function toAlarmOutcome(outcome: DispatchPrivateInboxResult["outcome"]): AlarmOutcome {
  switch (outcome) {
    case "dispatched":
    case "blocked_access":
    case "pending":
      return outcome
    case "failed":
    case "ignored":
      return "skipped"
    default:
      return assertNever(outcome, "schedule.dispatch_outcome")
  }
}

export class OwnerScheduleDurableObject extends DurableObject<Env> {
  private readonly inFlightRuns = new Set<string>()

  private async syncAlarmFromD1(ownerUserId: string, nowMs: number): Promise<number | null> {
    const db = createDb(this.env.DB)
    const nextAlarmMs = await withD1Retry(
      () => queries.communitySchedule.getEarliestNextRunMs(db, ownerUserId),
      { route: "owner-schedule:earliest-next-run" },
    )
    if (nextAlarmMs !== null) {
      await Promise.all([
        this.ctx.storage.put(OWNER_USER_ID_KEY, ownerUserId),
        this.ctx.storage.setAlarm(Math.max(nextAlarmMs, nowMs)),
      ])
      return nextAlarmMs
    }
    await Promise.all([
      this.ctx.storage.deleteAlarm(),
      this.ctx.storage.deleteAll(),
    ])
    return null
  }

  private async broadcastByOwner<T>(
    items: ReadonlyArray<T>,
    toTarget: (item: T) => { ownerUserId: string; frame: unknown },
  ): Promise<void> {
    const byOwner = new Map<string, unknown[]>()
    for (const item of items) {
      const { ownerUserId, frame } = toTarget(item)
      const list = byOwner.get(ownerUserId)
      if (list) list.push(frame)
      else byOwner.set(ownerUserId, [frame])
    }
    const broadcastCtx = { env: this.env, log }
    await Promise.all(
      [...byOwner.entries()].map(([ownerUserId, frames]) =>
        notifyUserDOBatch(broadcastCtx, ownerUserId, frames),
      ),
    )
  }

  private notifyOwnerChangedBatch(changes: ReadonlyArray<ScheduleChange>): Promise<void> {
    const seen = new Set<string>()
    const deduped = changes.filter((ch) => {
      const key = `${ch.ownerUserId}\0${ch.eventId}\0${ch.reason}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    return this.broadcastByOwner(deduped, (ch) => ({
      ownerUserId: ch.ownerUserId,
      frame: { type: WS_EVENTS.SCHEDULE_CHANGED, eventId: ch.eventId, reason: ch.reason },
    }))
  }

  private broadcastBotAuditEventsBatch(
    events: ReadonlyArray<BotAuditWakeBroadcastEvent>,
  ): Promise<void> {
    return this.broadcastByOwner(events, (event) => ({
      ownerUserId: event.ownerUserId,
      frame: {
        type: WS_EVENTS.BOT_AUDIT_EVENT,
        botId: event.botId,
        id: event.id,
        kind: event.kind,
        payload: event.payload,
        sessionId: null,
        launchId: event.launchId,
        createdAt: event.createdAt,
      },
    }))
  }

  private async pushMachineInternal(
    machineId: string,
    destination: "/push" | "/push-batch",
    bodyText: string,
    doNamesCache?: Map<string, Promise<string[]>>,
  ): Promise<{ sent: number; unsupported?: boolean }> {
    const db = createDb(this.env.DB)
    let doNamesPromise = doNamesCache?.get(machineId)
    if (!doNamesPromise) {
      doNamesPromise = withD1Retry(
        () => queries.communityMachine.getActiveDoNamesForMachine(db, machineId),
        { route: "owner-schedule:machine-do-names" },
      )
      if (doNamesCache) {
        const tracked = doNamesPromise
        doNamesCache.set(machineId, tracked)
        tracked.catch(() => {
          if (doNamesCache.get(machineId) === tracked) {
            doNamesCache.delete(machineId)
          }
        })
      }
    }
    let doNames: string[]
    try {
      doNames = await doNamesPromise
    } catch (err) {
      log.warn("schedule_machine_do_names_failed", { machineId, err: String(err) })
      return { sent: 0 }
    }
    if (doNames.length === 0) return { sent: 0 }

    let sawUnsupported = false
    const counts = await Promise.all(
      doNames.map(async (doName) => {
        const stub = this.env.WS_DO.get(this.env.WS_DO.idFromName("community-machine:" + doName))
        try {
          const res = await stub.fetch(
            new Request(`http://internal${destination}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: bodyText,
            }),
          )
          if (!res.ok) {
            void res.body?.cancel()
            if (
              destination === "/push-batch" &&
              (res.status === 426 || res.status === 404 || res.status === 405)
            ) {
              sawUnsupported = true
            }
            return 0
          }
          const receipt = (await res.json()) as { sent?: unknown }
          if (
            typeof receipt.sent === "number" &&
            Number.isSafeInteger(receipt.sent) &&
            receipt.sent >= 0
          ) {
            return receipt.sent
          }
          return 0
        } catch (err) {
          log.warn("schedule_machine_push_failed", { machineId, doName, err: String(err) })
          return 0
        }
      }),
    )
    let sent = 0
    for (const count of counts) sent += count
    return sent === 0 && sawUnsupported ? { sent: 0, unsupported: true } : { sent }
  }

  private pushAgentEventToMachine(
    machineId: string,
    command: Extract<HostCommand, { type: "agent:event" }>,
    doNamesCache?: Map<string, Promise<string[]>>,
  ): Promise<{ sent: number }> {
    return this.pushMachineInternal(machineId, "/push", JSON.stringify(command), doNamesCache)
  }

  private enqueueScheduleInboxEvent(
    db: ReturnType<typeof createDb>,
    ownerUserId: string,
    run: queries.communitySchedule.StoredScheduleRun,
  ) {
    return withD1Retry(
      () =>
        queries.communityBotPrivateInbox.enqueuePrivateInboxEvent(db, {
          ownerUserId,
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
      { route: "owner-schedule:enqueue-private-inbox" },
    )
  }

  private buildDispatchCallbacks(doNamesCache: Map<string, Promise<string[]>>) {
    return {
      pushAgentEventsBatch: (
        machineId: string,
        commands: ReadonlyArray<Extract<HostCommand, { type: "agent:event" }>>,
      ) =>
        this.pushMachineInternal(
          machineId,
          "/push-batch",
          JSON.stringify({ commands }),
          doNamesCache,
        ),
      notifyScheduleChangesBatch: (
        changes: ReadonlyArray<{ ownerUserId: string; eventId: string; reason: "run_updated" | "updated" }>,
      ) => this.notifyOwnerChangedBatch(changes),
      broadcastBotAuditEventsBatch: (auditEvents: ReadonlyArray<BotAuditWakeBroadcastEvent>) =>
        this.broadcastBotAuditEventsBatch(auditEvents),
    }
  }

  private recordAlarmOutcome(
    ownerUserId: string,
    scheduledAtMs: number,
    nowMs: number,
    outcome: AlarmOutcome,
    errorCode?: string,
  ): void {
    const analyticsOutcome = toAnalyticsOutcome(outcome)
    recordWsDoAnalyticsEvent(this.env, {
      kind: "operation",
      name: "schedule.alarm_fire",
      actorId: ownerUserId,
      surface: "schedule",
      target: outcome,
      outcome: analyticsOutcome,
      ...(analyticsOutcome === "error" ? { errorCode: errorCode ?? outcome } : {}),
      durationMs: Math.max(0, nowMs - scheduledAtMs),
    })
  }

  async alarm(): Promise<void> {
    const ownerUserId = await this.ctx.storage.get<string>(OWNER_USER_ID_KEY)
    if (!ownerUserId) {
      await this.ctx.storage.deleteAll()
      return
    }

    const db = createDb(this.env.DB)
    const nowMs = Date.now()
    const dueEvents = await withD1Retry(
      () =>
        queries.communitySchedule.listDueEventsForOwner(
          db,
          ownerUserId,
          nowMs,
          ALARM_EVENT_BATCH_LIMIT,
        ),
      { route: "owner-schedule:list-due" },
    )

    const claimed =
      dueEvents.length > 0
        ? await queries.communitySchedule.claimDueEventOccurrences(db, dueEvents, nowMs, {
            withRetry: (op, route) => withD1Retry(op, { route }),
          })
        : []
    const runsToDispatch = claimed.filter((item) => item.run.status === "pending")

    await this.syncAlarmFromD1(ownerUserId, nowMs)
    if (runsToDispatch.length === 0) return

    const eligible: queries.communitySchedule.ClaimedScheduleOccurrence[] = []
    for (const item of runsToDispatch) {
      if (this.inFlightRuns.has(item.run.id)) {
        this.recordAlarmOutcome(ownerUserId, item.run.scheduledAtMs, nowMs, "skipped")
        continue
      }
      this.inFlightRuns.add(item.run.id)
      eligible.push(item)
    }
    if (eligible.length === 0) return

    const doNamesCache = new Map<string, Promise<string[]>>()
    const pendingItems: queries.communitySchedule.ClaimedScheduleOccurrence[] = []
    try {
      const settled = await Promise.allSettled(
        eligible.map(async (item) => ({
          item,
          event:
            item.inboxEvent ??
            (await this.enqueueScheduleInboxEvent(db, ownerUserId, item.run)).event,
        })),
      )
      const inboxEvents: queries.communityBotPrivateInbox.StoredBotPrivateInboxEvent[] = []
      const prefetchedEventsById = new Map<string, queries.communitySchedule.StoredScheduleEvent>()
      for (let i = 0; i < settled.length; i++) {
        const outcome = settled[i]!
        if (outcome.status === "rejected") {
          const failed = eligible[i]!
          log.warn("schedule_run_enqueue_failed", {
            runId: failed.run.id,
            eventId: failed.run.eventId,
            err: String(outcome.reason),
          })
          this.recordAlarmOutcome(ownerUserId, failed.run.scheduledAtMs, nowMs, "error")
          continue
        }
        const { item, event } = outcome.value
        if (event.status !== "pending") {
          this.recordAlarmOutcome(ownerUserId, item.run.scheduledAtMs, nowMs, "skipped")
          continue
        }
        pendingItems.push(item)
        inboxEvents.push(event)
        prefetchedEventsById.set(item.event.id, item.event)
      }
      if (inboxEvents.length === 0) return
      const scheduledAtByEventId = new Map<string, number>(
        pendingItems.map((item, idx) => [inboxEvents[idx]!.id, item.run.scheduledAtMs]),
      )
      const batchResult = await dispatchBotPrivateInboxEventsBatch(
        db,
        (machineId, command) => this.pushAgentEventToMachine(machineId, command, doNamesCache),
        inboxEvents,
        {
          ...this.buildDispatchCallbacks(doNamesCache),
          prefetchedEventsById,
          onEventOutcome: (ev, outcome) => {
            const scheduledAtMs = scheduledAtByEventId.get(ev.id)
            if (scheduledAtMs !== undefined) {
              scheduledAtByEventId.delete(ev.id)
              const alarmOutcome = toAlarmOutcome(outcome)
              const errorCode =
                alarmOutcome === "blocked_access"
                && (
                  ev.lastError === "source_message_deleted"
                  || ev.lastError === "source_message_inaccessible"
                  || ev.lastError === "source_channel_unresolvable"
                )
                  ? ev.lastError
                  : undefined
              this.recordAlarmOutcome(ownerUserId, scheduledAtMs, nowMs, alarmOutcome, errorCode)
            }
          },
        },
      )
      if ((batchResult.disabledScheduleCount ?? 0) > 0) {
        await this.syncAlarmFromD1(ownerUserId, Date.now())
      }
      for (const scheduledAtMs of scheduledAtByEventId.values()) {
        this.recordAlarmOutcome(ownerUserId, scheduledAtMs, nowMs, "error")
      }
    } catch (err) {
      log.warn("schedule_run_batch_dispatch_failed", {
        ownerUserId,
        count: eligible.length,
        err: String(err),
      })
      for (const item of pendingItems) {
        this.recordAlarmOutcome(ownerUserId, item.run.scheduledAtMs, nowMs, "error")
      }
    } finally {
      for (const item of eligible) this.inFlightRuns.delete(item.run.id)
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === "/sync-alarm" && request.method === "POST") {
      return this.handleSyncAlarm(request)
    }
    if (url.pathname === "/resync-bots" && request.method === "POST") {
      return this.handleResyncBots(request)
    }
    return Response.json({ error: "not found" }, { status: 404 })
  }

  private async hasOwnerMismatch(
    request: Request,
    bodyOwnerUserId: string | undefined,
  ): Promise<boolean> {
    const expectedOwnerUserId =
      request.headers.get("X-Alook-Schedule-Owner")?.trim() ||
      (await this.ctx.storage.get<string>(OWNER_USER_ID_KEY))
    return Boolean(expectedOwnerUserId && bodyOwnerUserId !== expectedOwnerUserId)
  }

  private async handleSyncAlarm(request: Request): Promise<Response> {
    let body: {
      ownerUserId?: string
      eventId?: string
      eventIds?: string[]
      reason?: ScheduleChangeReason
    }
    try {
      body = (await request.json()) as typeof body
    } catch {
      return Response.json({ error: "invalid json" }, { status: 400 })
    }
    if (!body.ownerUserId) {
      return Response.json({ error: "missing ownerUserId" }, { status: 400 })
    }
    if (await this.hasOwnerMismatch(request, body.ownerUserId)) {
      return Response.json({ error: "owner mismatch" }, { status: 403 })
    }

    const nextAlarmMs = await this.syncAlarmFromD1(body.ownerUserId, Date.now())
    if (body.reason) {
      const batchEventIds = Array.isArray(body.eventIds)
        ? body.eventIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : []
      const eventIds = batchEventIds.length > 0 ? batchEventIds : body.eventId ? [body.eventId] : []
      if (eventIds.length > 0) {
        await this.notifyOwnerChangedBatch(
          eventIds.map((eventId) => ({
            ownerUserId: body.ownerUserId!,
            eventId,
            reason: body.reason!,
          })),
        )
      }
    }
    return Response.json({ nextAlarmMs })
  }

  private async handleResyncBots(request: Request): Promise<Response> {
    let body: { ownerUserId?: string; botIds?: string[] }
    try {
      body = (await request.json()) as typeof body
    } catch {
      return Response.json({ error: "invalid json" }, { status: 400 })
    }
    const ownerUserId = body.ownerUserId
    if (await this.hasOwnerMismatch(request, ownerUserId)) {
      return Response.json({ error: "owner mismatch" }, { status: 403 })
    }
    const botIds = Array.isArray(body.botIds)
      ? body.botIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : []
    if (!ownerUserId || botIds.length === 0) {
      return Response.json({ attempted: 0, dispatched: 0, blocked: 0 })
    }

    const db = createDb(this.env.DB)
    await this.syncAlarmFromD1(ownerUserId, Date.now())
    const doNamesCache = new Map<string, Promise<string[]>>()
    const result = await resyncBotPrivateInboxForBots(
      db,
      (machineId, command) => this.pushAgentEventToMachine(machineId, command, doNamesCache),
      ownerUserId,
      botIds,
      {
        limitPerBot: RESYNC_RUN_BATCH_LIMIT,
        ...this.buildDispatchCallbacks(doNamesCache),
      },
    )
    if ((result.disabledScheduleCount ?? 0) > 0) {
      await this.syncAlarmFromD1(ownerUserId, Date.now())
    }

    return Response.json({
      attempted: result.attempted,
      dispatched: result.dispatched,
      blocked: result.blocked,
    })
  }
}
