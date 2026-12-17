import { createDb, queries } from "@alook/shared/db"
import { WS_EVENTS, validateCommunityWsEvent, type CommunityMachineStatus, type CommunityMachineUpdated } from "@alook/shared"
import { logCommunityBrowserEventRejected } from "../community-browser-event-ingress"
import { settleInBatches } from "../settle-in-batches"
import type { WsDurableContext } from "./internal"
import { broadcastPresence, notifyUserDO } from "./presence-typing"
import { clearOwnedBotActivityInUserDo } from "./owned-bot-clones"
import { serverRoomDoName } from "./scope-room"

export const BOT_PRESENCE_RENEW_INTERVAL_MS = 10 * 60 * 1000

export async function publishMachinePresence(
  context: WsDurableContext, userId: string,
  payload: CommunityMachineStatus | CommunityMachineUpdated,
  machineOnlineTransition = false,
): Promise<void> {
  // Presence effects require the same admitted event as private owner delivery.
  const normalized = validateCommunityWsEvent(payload)
  if (!normalized.ok) {
    logCommunityBrowserEventRejected(context.log, "ws-do-producer", normalized)
    return
  }
  const event = normalized.event
  await notifyUserDO(context, userId, event)
  const status = event.type === WS_EVENTS.MACHINE_STATUS
    ? { machineId: event.machineId, online: event.status === "online" }
    : event.type === WS_EVENTS.MACHINE_UPDATED && machineOnlineTransition
      ? { machineId: event.machine.id, online: event.machine.status === "online" }
      : null
  if (!status) return
  try {
    const bots = await queries.communityBot.listBotsForMachine(createDb(context.env.DB), status.machineId)
    await Promise.allSettled(bots.map((bot) => broadcastPresence(context, bot.id, status.online)))
    if (!status.online) {
      context.telemetryCache?.clearClonesForMachine(status.machineId)
      context.telemetryCache?.clearActivityForMachine(status.machineId)
      await Promise.allSettled([
        ...bots.map((bot) => notifyUserDO(context, userId, {
          type: WS_EVENTS.BOT_CLONES_UPDATE,
          botId: bot.id,
          clones: [],
        })),
        clearOwnedBotActivityInUserDo(context, userId, bots.map((bot) => bot.id)),
      ])
    }
  } catch (err) {
    context.log.error("machine presence fan-out failed", { err: String(err), userId })
  }
}

export async function renewMachineBotsPresence(
  context: WsDurableContext,
  machineId: string,
): Promise<boolean> {
  try {
    const db = createDb(context.env.DB)
    const bots = await queries.communityBot.listBotsForMachine(db, machineId)
    if (bots.length === 0) return true

    const botIdsByServer = new Map<string, string[]>()
    let allOk = true
    const serverIdsByBot = await queries.communityMember.listServerIdsForUsers(
      db,
      bots.map((bot) => bot.id),
    )
    for (const bot of bots) {
      const serverIds = serverIdsByBot.get(bot.id) ?? []
      for (const serverId of serverIds) {
        const list = botIdsByServer.get(serverId)
        if (list) list.push(bot.id)
        else botIdsByServer.set(serverId, [bot.id])
      }
    }

    const serverEntries = [...botIdsByServer.entries()]
    if (serverEntries.length === 0) return allOk

    await settleInBatches(serverEntries, async ([serverId, botIds]) => {
      try {
        const roomDoId = context.env.WS_DO.idFromName(serverRoomDoName(serverId))
        const roomStub = context.env.WS_DO.get(roomDoId)
        const payload = botIds.length === 1 ? { userId: botIds[0] } : { userIds: botIds }
        const resp = await roomStub.fetch(new Request("http://internal/room/presence-renew", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }))
        if (!resp.ok) allOk = false
      } catch (err) {
        allOk = false
        context.log.warn("bot room presence renewal failed", {
          machineId,
          botIds,
          serverId,
          err: String(err),
        })
      }
    }, context.subrequestBatchSize)

    return allOk
  } catch (err) {
    context.log.warn("machine bot presence renewal failed", {
      machineId,
      err: String(err),
    })
    return false
  }
}
