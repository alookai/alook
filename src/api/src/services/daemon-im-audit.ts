import { resyncBotPrivateInboxForBots, type BotAuditWakeBroadcastEvent } from "@alook/shared/bot-private-inbox-dispatch"
import { WS_EVENTS } from "@alook/shared"
import type { Database } from "@alook/shared/db"
import { pushBotEventToMachine } from "./bot-push"
import { wsDoFetch, type ApiWsDoEnv } from "./ws-do-client"

export async function syncOwnerScheduleAlarm(
  env: ApiWsDoEnv,
  ownerUserId: string,
  change?: {
    eventId: string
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
          ...(change ? { eventId: change.eventId, reason: change.reason } : {}),
        }),
      },
      { label: ownerUserId, type: "owner-schedule" },
    )
    void res.body?.cancel()?.catch(() => undefined)
  } catch {
    // Best-effort alarm and WS sync; D1 already holds authoritative state.
  }
}

export async function broadcastBotAuditEvent(
  env: ApiWsDoEnv,
  event: BotAuditWakeBroadcastEvent,
): Promise<void> {
  const res = await wsDoFetch(
    env,
    "/internal/broadcast-bot-audit-event",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(event),
    },
    { label: event.ownerUserId, type: WS_EVENTS.BOT_AUDIT_EVENT },
  )
  void res.body?.cancel()?.catch(() => undefined)
  if (!res.ok) {
    throw new Error(`audit broadcast failed: ${res.status}`)
  }
}

export async function resyncSystemPrivateInboxForBots(
  db: Database,
  env: ApiWsDoEnv,
  ownerUserId: string,
  botIds: readonly string[],
): Promise<{ attempted: number; dispatched: number; blocked: number; dispatchedBotIds: string[] }> {
  return resyncBotPrivateInboxForBots(
    db,
    (machineId, command) => pushBotEventToMachine(env, machineId, command),
    ownerUserId,
    botIds,
    {
      notifyScheduleChange: (ownerId, eventId, reason) =>
        syncOwnerScheduleAlarm(env, ownerId, { eventId, reason }),
      broadcastBotAuditEvent: (event) => broadcastBotAuditEvent(env, event),
    },
  )
}
