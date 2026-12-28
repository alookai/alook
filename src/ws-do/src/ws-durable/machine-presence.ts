import { createDb, queries, withD1Retry } from "@alook/shared/db"
import { WS_EVENTS, validateCommunityWsEvent, type CommunityMachineStatus, type CommunityMachineUpdated } from "@alook/shared"
import { logCommunityBrowserEventRejected } from "../community-browser-event-ingress"
import { settleInBatches } from "../settle-in-batches"
import type { WsDurableContext } from "./internal"
import { notifyUserOwnedBotRuntime } from "./owned-bot-runtime"
import { notifyUserDO } from "./presence-typing"
import {
  fanOutEventsByRecipient,
  MAX_PRESENCE_BATCH_USER_IDS,
  postRoomPresenceChangePayload,
} from "./room-presence-broadcast"
import { serverRoomDoName } from "./scope-room"

export const BOT_PRESENCE_RENEW_INTERVAL_MS = 10 * 60 * 1000

function groupBotIdsByServer(
  botIds: readonly string[],
  serverIdsByBot: ReadonlyMap<string, readonly string[]>,
): Array<[string, string[]]> {
  const byServer = new Map<string, string[]>()
  for (const botId of botIds) {
    for (const serverId of serverIdsByBot.get(botId) ?? []) {
      const list = byServer.get(serverId)
      if (list) list.push(botId)
      else byServer.set(serverId, [botId])
    }
  }
  return [...byServer.entries()]
}

async function publishBotPresenceBatch(
  context: WsDurableContext,
  botIds: readonly string[],
  online: boolean,
): Promise<void> {
  const db = createDb(context.env.DB)
  const serverFanout = (async () => {
    try {
      const serverIdsByBot = await withD1Retry(
        () => queries.communityMember.listServerIdsForUsers(db, botIds),
        { route: "ws-do:machine-presence-servers" },
      )
      const serverEntries = groupBotIdsByServer(botIds, serverIdsByBot)
      if (serverEntries.length === 0) return
      await settleInBatches(serverEntries, async ([serverId, serverBotIds]) => {
        for (let start = 0; start < serverBotIds.length; start += MAX_PRESENCE_BATCH_USER_IDS) {
          const chunk = serverBotIds.slice(start, start + MAX_PRESENCE_BATCH_USER_IDS)
          if (chunk.length === 1) {
            await postRoomPresenceChangePayload(context, serverId, { userId: chunk[0]!, online })
          } else if (
            (await postRoomPresenceChangePayload(context, serverId, { userIds: chunk, online })) === "bad-request"
          ) {
            await settleInBatches(chunk, async (userId) => {
              await postRoomPresenceChangePayload(context, serverId, { userId, online })
            }, context.subrequestBatchSize)
          }
        }
      }, context.subrequestBatchSize)
    } catch (err) {
      context.log.warn("machine_presence_server_fanout_failed", {
        botCount: botIds.length,
        online,
        err: String(err),
      })
    }
  })()

  const directPeerFanout = (async () => {
    try {
      const peersByBot = await withD1Retry(
        () => queries.communityFriendship.listDirectPresencePeersForUsers(db, botIds),
        { route: "ws-do:broadcast-audience-peers" },
      )
      const deliveries = botIds.flatMap((botId) => {
        const peerIds = peersByBot.get(botId)?.allPeerIds ?? []
        return peerIds.length > 0
          ? [{
              recipients: peerIds,
              event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: botId, online } as const,
            }]
          : []
      })
      if (deliveries.length === 0) return
      await fanOutEventsByRecipient(context, deliveries)
    } catch (err) {
      context.log.warn("machine_presence_direct_fanout_failed", {
        botCount: botIds.length,
        online,
        err: String(err),
      })
    }
  })()

  await Promise.allSettled([serverFanout, directPeerFanout])
}

export async function publishMachinePresence(
  context: WsDurableContext,
  userId: string,
  payload: CommunityMachineStatus | CommunityMachineUpdated,
  machineOnlineTransition = false,
  prefetchedBots?: ReadonlyArray<{ id: string }>,
  shouldContinue?: () => boolean,
): Promise<void> {
  if (shouldContinue && !shouldContinue()) return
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
  if (shouldContinue && !shouldContinue()) return
  if (!status.online) {
    context.telemetryCache?.clearBotRuntimeForMachine(status.machineId)
    await notifyUserOwnedBotRuntime(context, userId, {
      op: "offline_machine",
      machineId: status.machineId,
    })
  }
  try {
    const bots = prefetchedBots
      ?? await queries.communityBot.listBotsForMachine(createDb(context.env.DB), status.machineId)
    if (shouldContinue && !shouldContinue()) return
    if (event.type === WS_EVENTS.MACHINE_STATUS && status.online) {
      context.telemetryCache?.clearBotRuntimeForMachine(status.machineId)
      await notifyUserOwnedBotRuntime(context, userId, {
        op: "replace_machine",
        machineId: status.machineId,
        bots: bots.map((bot) => ({
          botId: bot.id,
          online: true,
          state: "idle",
          preserveExistingClones: true,
          preserveExistingContextUsage: true,
          preserveOnlineState: true,
        })),
      })
      if (shouldContinue && !shouldContinue()) return
    }
    if (bots.length === 0) return
    await publishBotPresenceBatch(context, bots.map((bot) => bot.id), status.online)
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

    let allOk = true
    const botIds = bots.map((bot) => bot.id)
    const serverEntries = groupBotIdsByServer(
      botIds,
      await queries.communityMember.listServerIdsForUsers(db, botIds),
    )
    if (serverEntries.length === 0) return allOk

    await settleInBatches(serverEntries, async ([serverId, serverBotIds]) => {
      const roomStub = context.env.WS_DO.get(context.env.WS_DO.idFromName(serverRoomDoName(serverId)))
      for (let start = 0; start < serverBotIds.length; start += MAX_PRESENCE_BATCH_USER_IDS) {
        const chunk = serverBotIds.slice(start, start + MAX_PRESENCE_BATCH_USER_IDS)
        try {
          const payload = chunk.length === 1 ? { userId: chunk[0] } : { userIds: chunk }
          const resp = await roomStub.fetch(new Request("http://internal/room/presence-renew", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }))
          void resp.body?.cancel?.().catch?.(() => {})
          if (!resp.ok) allOk = false
        } catch (err) {
          allOk = false
          context.log.warn("bot room presence renewal failed", {
            machineId,
            botIds: chunk,
            serverId,
            err: String(err),
          })
        }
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
