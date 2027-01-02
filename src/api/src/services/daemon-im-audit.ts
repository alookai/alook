import { resyncBotPrivateInboxForBots, type BotAuditWakeBroadcastEvent } from "@alook/shared/bot-private-inbox-dispatch"
import { WS_EVENTS } from "@alook/shared"
import { mapWithConcurrency } from "@alook/shared/concurrency"
import type { Database } from "@alook/shared/db"
import { pushBotEventsBatchToMachine, pushBotEventToMachine } from "./bot-push"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

const MAX_AUDIT_BROADCAST_BATCH = 100
const SCHEDULE_ALARM_SYNC_CONCURRENCY = 4

type ApiScheduleChangeReason = "created" | "updated" | "deleted" | "run_updated"
type ApiScheduleAlarmChange = {
  ownerUserId: string
  eventId: string
  reason: ApiScheduleChangeReason
}

export async function syncOwnerScheduleAlarm(
  env: ApiWsDoEnv,
  ownerUserId: string,
  change?: {
    eventId: string
    eventIds?: readonly string[]
    reason: "created" | "updated" | "deleted" | "run_updated"
  },
): Promise<void> {
  try {
    const res = await wsDoFetch(
      env,
      `/owner-schedule/${encodeURIComponent(ownerUserId)}/sync-alarm`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ownerUserId,
          ...(change
            ? {
                eventId: change.eventId,
                ...(change.eventIds && change.eventIds.length > 1 ? { eventIds: change.eventIds } : {}),
                reason: change.reason,
              }
            : {}),
        }),
      },
      { label: ownerUserId, type: "owner-schedule" },
    )
    void res.body?.cancel()?.catch(() => undefined)
  } catch {
    // Best-effort alarm and WS sync; D1 already holds authoritative state.
  }
}

async function postAuditBroadcast(
  env: ApiWsDoEnv,
  path: string,
  payload: unknown,
  ownerUserId: string,
): Promise<Response> {
  const res = await wsDoFetch(
    env,
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
    { label: ownerUserId, type: WS_EVENTS.BOT_AUDIT_EVENT },
  )
  void res.body?.cancel()?.catch(() => undefined)
  return res
}

export async function broadcastBotAuditEvent(
  env: ApiWsDoEnv,
  event: BotAuditWakeBroadcastEvent,
): Promise<void> {
  const res = await postAuditBroadcast(
    env,
    "/internal/broadcast-bot-audit-event",
    event,
    event.ownerUserId,
  )
  if (!res.ok) throw new Error(`audit broadcast failed: ${res.status}`)
}

async function broadcastBotAuditEventsBatch(
  env: ApiWsDoEnv,
  events: ReadonlyArray<BotAuditWakeBroadcastEvent>,
): Promise<void> {
  if (events.length === 0) return
  if (events.length === 1) return broadcastBotAuditEvent(env, events[0]!)
  const errors: string[] = []
  for (let start = 0; start < events.length; start += MAX_AUDIT_BROADCAST_BATCH) {
    const slice = events.slice(start, start + MAX_AUDIT_BROADCAST_BATCH)
    try {
      const res = await postAuditBroadcast(
        env,
        "/internal/broadcast-bot-audit-events",
        { events: slice },
        slice[0]!.ownerUserId,
      )
      if (!res.ok) errors.push(`status ${res.status}`)
    } catch (err) {
      errors.push(String(err))
    }
  }
  if (errors.length > 0) throw new Error(`audit batch broadcast failed: ${errors.join("; ")}`)
}

export async function syncOwnerScheduleAlarmsBatch(
  env: ApiWsDoEnv,
  changes: ReadonlyArray<ApiScheduleAlarmChange>,
): Promise<void> {
  if (changes.length === 0) return
  const byOwnerReason = new Map<
    string,
    { ownerUserId: string; reason: ApiScheduleChangeReason; ids: Set<string> }
  >()
  for (const ch of changes) {
    const key = `${ch.ownerUserId}\0${ch.reason}`
    const existing = byOwnerReason.get(key)
    if (existing) {
      existing.ids.add(ch.eventId)
    } else {
      byOwnerReason.set(key, {
        ownerUserId: ch.ownerUserId,
        reason: ch.reason,
        ids: new Set([ch.eventId]),
      })
    }
  }
  await mapWithConcurrency(
    [...byOwnerReason.values()],
    SCHEDULE_ALARM_SYNC_CONCURRENCY,
    ({ ownerUserId, reason, ids }) => {
      const eventIds = [...ids]
      return syncOwnerScheduleAlarm(env, ownerUserId, {
        eventId: eventIds[0]!,
        eventIds,
        reason,
      })
    },
  )
}

export async function deferDisabledScheduleAlarms(
  env: ApiWsDoEnv,
  disabledSchedules: ReadonlyArray<{ ownerUserId: string; eventId: string }> | undefined,
  execCtx?: { waitUntil: (promise: Promise<unknown>) => void } | null,
): Promise<void> {
  if (!disabledSchedules || disabledSchedules.length === 0) return
  const work = syncOwnerScheduleAlarmsBatch(
    env,
    disabledSchedules.map((s) => ({
      ownerUserId: s.ownerUserId,
      eventId: s.eventId,
      reason: "updated" as const,
    })),
  )
  if (execCtx) execCtx.waitUntil(work)
  else await work
}

export async function resyncSystemPrivateInboxForBots(
  db: Database,
  env: ApiWsDoEnv,
  ownerUserId: string,
  botIds: readonly string[],
  opts?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<{ attempted: number; dispatched: number; blocked: number; dispatchedBotIds: string[] }> {
  return resyncBotPrivateInboxForBots(
    db,
    (machineId, command) => pushBotEventToMachine(env, machineId, command),
    ownerUserId,
    botIds,
    {
      pushAgentEventsBatch: (machineId, commands) =>
        pushBotEventsBatchToMachine(env, machineId, commands),
      notifyScheduleChangesBatch: (changes) => syncOwnerScheduleAlarmsBatch(env, changes),
      broadcastBotAuditEventsBatch: (events) => broadcastBotAuditEventsBatch(env, events),
      ...(opts?.waitUntil ? { waitUntil: opts.waitUntil } : {}),
    },
  )
}
