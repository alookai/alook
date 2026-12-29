import { createDb, queries, withD1Retry } from "@alook/shared/db"
import {
  isBotActivityActive,
  WS_EVENTS,
  validateCommunityWsEvent,
  type CommunityMachineStatus,
  type CommunityMachineUpdated,
} from "@alook/shared"
import { logCommunityBrowserEventRejected } from "../community-browser-event-ingress"
import { settleInBatches } from "../settle-in-batches"
import {
  clearPendingStaleClearState,
  enqueueMachineRuntimeTask,
  persistMachinePendingSync,
  resolvePendingStaleClearMode,
  setPendingStatusUpdate,
  type WsDurableContext,
} from "./internal"
import { notifyUserOwnedBotRuntime } from "./owned-bot-runtime"
import { notifyUserDO } from "./presence-typing"
import {
  fanOutEventsByRecipientDetailed,
  MAX_PRESENCE_BATCH_USER_IDS,
  postRoomPresenceChangePayload,
} from "./room-presence-broadcast"
import { serverRoomDoName } from "./scope-room"
import { broadcastBotStatusUpdates } from "./ws-actor-egress"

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
  botsLifecycleSeq?: number,
): Promise<boolean> {
  const db = createDb(context.env.DB)
  const serverFanout = (async (): Promise<boolean> => {
    try {
      const serverIdsByBot = await withD1Retry(
        () => queries.communityMember.listServerIdsForUsers(db, botIds),
        { route: "ws-do:machine-presence-servers" },
      )
      const liveBotIds = filterBotIdsAtLifecycleSeq(context, botIds, botsLifecycleSeq)
      if (liveBotIds.length === 0) return true
      const serverEntries = groupBotIdsByServer(liveBotIds, serverIdsByBot)
      if (serverEntries.length === 0) return true
      let ok = true
      await settleInBatches(serverEntries, async ([serverId, serverBotIds]) => {
        for (let start = 0; start < serverBotIds.length; start += MAX_PRESENCE_BATCH_USER_IDS) {
          const chunk = serverBotIds.slice(start, start + MAX_PRESENCE_BATCH_USER_IDS)
          if (chunk.length === 1) {
            if ((await postRoomPresenceChangePayload(context, serverId, { userId: chunk[0]!, online })) !== "ok") {
              ok = false
            }
          } else {
            const batchResult = await postRoomPresenceChangePayload(context, serverId, { userIds: chunk, online })
            if (batchResult === "bad-request") {
              await settleInBatches(chunk, async (userId) => {
                if ((await postRoomPresenceChangePayload(context, serverId, { userId, online })) !== "ok") {
                  ok = false
                }
              }, context.subrequestBatchSize)
            } else if (batchResult !== "ok") {
              ok = false
            }
          }
        }
      }, context.subrequestBatchSize)
      return ok
    } catch (err) {
      context.log.warn("machine_presence_server_fanout_failed", {
        botCount: botIds.length,
        online,
        err: String(err),
      })
      return false
    }
  })()

  const directPeerFanout = (async (): Promise<boolean> => {
    try {
      const peersByBot = await withD1Retry(
        () => queries.communityFriendship.listDirectPresencePeersForUsers(db, botIds),
        { route: "ws-do:broadcast-audience-peers" },
      )
      const liveBotIds = filterBotIdsAtLifecycleSeq(context, botIds, botsLifecycleSeq)
      if (liveBotIds.length === 0) return true
      const deliveries = liveBotIds.flatMap((botId) => {
        const peerIds = peersByBot.get(botId)?.allPeerIds ?? []
        return peerIds.length > 0
          ? [{
              recipients: peerIds,
              event: { type: WS_EVENTS.PRESENCE_UPDATE, userId: botId, online } as const,
            }]
          : []
      })
      if (deliveries.length === 0) return true
      const { allOk } = await fanOutEventsByRecipientDetailed(context, deliveries)
      return allOk
    } catch (err) {
      context.log.warn("machine_presence_direct_fanout_failed", {
        botCount: botIds.length,
        online,
        err: String(err),
      })
      return false
    }
  })()

  const [serverOk, directOk] = await Promise.all([serverFanout, directPeerFanout])
  return serverOk && directOk
}

async function syncIdleMachineOwnedBotRuntime(
  context: WsDurableContext,
  userId: string,
  machineId: string,
  bots: ReadonlyArray<{ id: string }>,
  shouldContinue?: () => boolean,
): Promise<boolean> {
  const sync = context.machineRuntimeSync
  const startGen = sync?.pendingSyncMutationGen ?? 0
  const synced = await notifyUserOwnedBotRuntime(context, userId, {
    op: "replace_machine",
    machineId,
    bots: bots.map((bot) => {
      const hasNewerActivity = Boolean(
        sync && (sync.latestActivitySeqByBotId.get(bot.id) ?? 0) > sync.latestReadySeq,
      )
      const clearMode = hasNewerActivity ? null : resolvePendingStaleClearMode(sync, bot.id)
      return {
        botId: bot.id,
        online: true,
        state: "idle",
        preserveExistingClones:
          clearMode === "full" ? false : clearMode === "idle_only" ? "idle_only" : true,
        preserveExistingContextUsage: clearMode !== "full",
        preserveOnlineState: clearMode === null,
      }
    }),
  })
  if (sync && shouldContinue?.() !== false) {
    if (synced && sync.pendingSyncMutationGen !== startGen) {
      return false
    }
    sync.pendingOwnedBotRuntimeSync = !synced
    if (synced) clearPendingStaleClearState(sync)
    await persistMachinePendingSync(context)
  }
  return synced
}

export async function flushPendingClearedStatuses(
  context: WsDurableContext,
  ownerUserId: string,
  opts: {
    shouldContinue: () => boolean
    dropBotIds?: ReadonlySet<string>
    deferBotIds?: ReadonlySet<string>
    extraUpdates?: ReadonlyArray<{ botUserId: string; statusEmoji: string | null; statusText: string | null }>
    fallbackBotIds?: readonly string[]
  },
): Promise<boolean> {
  const sync = context.machineRuntimeSync
  const extraUpdates = opts.extraUpdates ?? []
  const extraIds = new Set(extraUpdates.map((entry) => entry.botUserId))
  const pendingToBroadcast: Array<{
    botUserId: string
    statusEmoji: string | null
    statusText: string | null
  }> = []
  const pendingStatusIds = new Set<string>()
  let droppedAny = false
  if (sync) {
    for (const [botId, status] of [...sync.pendingStatusUpdates.entries()]) {
      if (opts.deferBotIds?.has(botId)) continue
      const isActive = isBotActivityActive(status.statusEmoji, status.statusText)
      const dropForReady = opts.dropBotIds !== undefined && (
        opts.dropBotIds.has(botId) ? !isActive : isActive
      )
      if (dropForReady) {
        sync.pendingStatusUpdates.delete(botId)
        droppedAny = true
      } else if (!extraIds.has(botId)) {
        pendingStatusIds.add(botId)
        pendingToBroadcast.push({
          botUserId: botId,
          statusEmoji: status.statusEmoji,
          statusText: status.statusText,
        })
      }
    }
    for (const botId of [...sync.pendingClearedStatusBotIds]) {
      if (opts.deferBotIds?.has(botId)) continue
      if (opts.dropBotIds?.has(botId)) {
        sync.pendingClearedStatusBotIds.delete(botId)
        droppedAny = true
      } else if (!extraIds.has(botId) && !pendingStatusIds.has(botId)) {
        pendingToBroadcast.push({
          botUserId: botId,
          statusEmoji: null,
          statusText: null,
        })
      }
    }
  } else if (opts.fallbackBotIds) {
    for (const botId of opts.fallbackBotIds) {
      if (!extraIds.has(botId)) {
        pendingToBroadcast.push({ botUserId: botId, statusEmoji: null, statusText: null })
      }
    }
  }
  const statusUpdates = [...extraUpdates, ...pendingToBroadcast]
  const nowMs = Date.now()
  for (const { botUserId, statusEmoji, statusText } of extraUpdates) {
    context.telemetryCache?.updateBotProfileStatus(botUserId, statusEmoji, statusText, nowMs)
  }
  for (const { botUserId } of pendingToBroadcast) {
    if (!pendingStatusIds.has(botUserId)) {
      context.telemetryCache?.invalidateAgent(botUserId)
    }
  }
  const lifecycleGens = context.telemetryCache
    ? new Map(
        statusUpdates.map(({ botUserId }) => [
          botUserId,
          context.telemetryCache!.getAgentLifecycleGeneration(botUserId),
        ]),
      )
    : null
  let ok = true
  if (statusUpdates.length > 0 && opts.shouldContinue()) {
    try {
      ok = await broadcastBotStatusUpdates(
        context,
        statusUpdates.map(({ botUserId, statusEmoji, statusText }) => ({
          botUserId,
          status: { statusEmoji, statusText },
          ownerUserId,
        })),
      )
    } catch {
      ok = false
    }
  }
  if (sync && opts.shouldContinue()) {
    let changed = droppedAny
    if (ok) {
      for (const { botUserId } of statusUpdates) {
        if (sync.pendingClearedStatusBotIds.delete(botUserId)) changed = true
        if (sync.pendingStatusUpdates.delete(botUserId)) changed = true
      }
    } else {
      const isLifecycleChanged = (botUserId: string): boolean => {
        const snapGen = lifecycleGens?.get(botUserId)
        return snapGen !== undefined
          && context.telemetryCache?.getAgentLifecycleGeneration(botUserId) !== snapGen
      }
      for (const { botUserId } of statusUpdates) {
        if (!isLifecycleChanged(botUserId)) continue
        if (sync.pendingClearedStatusBotIds.delete(botUserId)) changed = true
        if (sync.pendingStatusUpdates.delete(botUserId)) changed = true
      }
      for (const { botUserId, statusEmoji, statusText } of extraUpdates) {
        if (isLifecycleChanged(botUserId)) continue
        setPendingStatusUpdate(sync, botUserId, { statusEmoji, statusText })
        changed = true
      }
    }
    if (changed) await persistMachinePendingSync(context)
  }
  return ok
}

export async function flushPendingMachineOnlineSync(
  context: WsDurableContext,
  userId: string,
  machineId: string,
  lastSeenAt: string,
  shouldContinue: () => boolean,
  forceOnlineBroadcast = false,
  opts?: { serializeClearedStatusFlush?: boolean },
): Promise<boolean> {
  const sync = context.machineRuntimeSync
  const hasPendingStatuses = Boolean(
    sync && (sync.pendingClearedStatusBotIds.size > 0 || sync.pendingStatusUpdates.size > 0),
  )
  if (sync && hasPendingStatuses && shouldContinue()) {
    const flushCleared = async () => {
      if (
        shouldContinue()
        && (sync.pendingClearedStatusBotIds.size > 0 || sync.pendingStatusUpdates.size > 0)
      ) {
        await flushPendingClearedStatuses(context, userId, { shouldContinue })
      }
    }
    if (opts?.serializeClearedStatusFlush) {
      await enqueueMachineRuntimeTask(sync, "frameQueue", flushCleared)
    } else {
      await flushCleared()
    }
  }
  if (forceOnlineBroadcast || sync?.pendingOnlinePresenceBroadcast) {
    const published = await publishMachinePresence(
      context,
      userId,
      {
        type: WS_EVENTS.MACHINE_STATUS,
        machineId,
        status: "online",
        lastSeenAt,
      },
      false,
      undefined,
      shouldContinue,
    )
    if (sync && shouldContinue()) {
      sync.pendingOnlinePresenceBroadcast = !published
      await persistMachinePendingSync(context)
    }
    return published
  }
  if (sync?.pendingOwnedBotRuntimeSync && shouldContinue()) {
    try {
      const botsLifecycleSeq = context.telemetryCache?.getLifecycleSeq()
      const rawBots = await queries.communityBot.listBotsForMachine(createDb(context.env.DB), machineId)
      const bots = filterBotsAtLifecycleSeq(context, rawBots, botsLifecycleSeq)
      if (shouldContinue()) {
        await syncIdleMachineOwnedBotRuntime(context, userId, machineId, bots, shouldContinue)
      }
    } catch (err) {
      context.log.error("machine owned bot runtime sync failed", { err: String(err), userId, machineId })
    }
  }
  return false
}

export function filterBotsAtLifecycleSeq<T extends { id: string }>(
  context: WsDurableContext,
  bots: readonly T[],
  lifecycleSeq: number | undefined,
): T[] {
  if (lifecycleSeq === undefined) return [...bots]
  return bots.filter(
    (bot) => (context.telemetryCache?.getAgentLifecycleGeneration(bot.id) ?? 0) <= lifecycleSeq,
  )
}

function filterBotIdsAtLifecycleSeq(
  context: WsDurableContext,
  botIds: readonly string[],
  lifecycleSeq: number | undefined,
): string[] {
  if (lifecycleSeq === undefined) return [...botIds]
  return botIds.filter(
    (botId) => (context.telemetryCache?.getAgentLifecycleGeneration(botId) ?? 0) <= lifecycleSeq,
  )
}

export async function publishMachinePresence(
  context: WsDurableContext,
  userId: string,
  payload: CommunityMachineStatus | CommunityMachineUpdated,
  machineOnlineTransition = false,
  prefetchedBots?: ReadonlyArray<{ id: string }>,
  shouldContinue?: () => boolean,
): Promise<boolean> {
  if (shouldContinue && !shouldContinue()) return false
  const botsLifecycleSeq = context.telemetryCache?.getLifecycleSeq()
  // Presence effects require the same admitted event as private owner delivery.
  const normalized = validateCommunityWsEvent(payload)
  if (!normalized.ok) {
    logCommunityBrowserEventRejected(context.log, "ws-do-producer", normalized)
    return false
  }
  const event = normalized.event
  const ownerNotified = await notifyUserDO(context, userId, event)
  const status = event.type === WS_EVENTS.MACHINE_STATUS
    ? { machineId: event.machineId, online: event.status === "online" }
    : event.type === WS_EVENTS.MACHINE_UPDATED && machineOnlineTransition
      ? { machineId: event.machine.id, online: event.machine.status === "online" }
      : null
  if (!status) return ownerNotified
  if (shouldContinue && !shouldContinue()) return false
  let runtimeOk = true
  if (!status.online) {
    context.telemetryCache?.clearBotRuntimeForMachine(status.machineId)
    runtimeOk = await notifyUserOwnedBotRuntime(context, userId, {
      op: "offline_machine",
      machineId: status.machineId,
    })
  }
  try {
    const rawBots = prefetchedBots
      ?? await queries.communityBot.listBotsForMachine(createDb(context.env.DB), status.machineId)
    const bots = filterBotsAtLifecycleSeq(context, rawBots, botsLifecycleSeq)
    if (shouldContinue && !shouldContinue()) return false
    if (event.type === WS_EVENTS.MACHINE_STATUS && status.online) {
      context.telemetryCache?.clearBotRuntimeForMachine(status.machineId)
      runtimeOk = await syncIdleMachineOwnedBotRuntime(context, userId, status.machineId, bots, shouldContinue)
      if (shouldContinue && !shouldContinue()) return false
    }
    const liveBots = filterBotsAtLifecycleSeq(context, bots, botsLifecycleSeq)
    if (liveBots.length === 0) return ownerNotified && runtimeOk
    const batchOk = await publishBotPresenceBatch(
      context,
      liveBots.map((bot) => bot.id),
      status.online,
      botsLifecycleSeq,
    )
    return ownerNotified && runtimeOk && batchOk
  } catch (err) {
    if (
      event.type === WS_EVENTS.MACHINE_STATUS
      && status.online
      && context.machineRuntimeSync
      && shouldContinue?.() !== false
    ) {
      context.machineRuntimeSync.pendingOwnedBotRuntimeSync = true
      try {
        await persistMachinePendingSync(context)
      } catch (persistErr) {
        context.log.warn("machine_presence_pending_sync_persist_failed", {
          userId,
          err: String(persistErr),
        })
      }
    }
    context.log.error("machine presence fan-out failed", { err: String(err), userId })
    return false
  }
}

export async function renewMachineBotsPresence(
  context: WsDurableContext,
  machineId: string,
): Promise<boolean> {
  try {
    const db = createDb(context.env.DB)
    const botsLifecycleSeq = context.telemetryCache?.getLifecycleSeq()
    const rawBots = await queries.communityBot.listBotsForMachine(db, machineId)
    const bots = filterBotsAtLifecycleSeq(context, rawBots, botsLifecycleSeq)
    if (bots.length === 0) return true

    let allOk = true
    const botIds = bots.map((bot) => bot.id)
    const serverIdsByUser = await queries.communityMember.listServerIdsForUsers(db, botIds)
    const liveBotIds = filterBotIdsAtLifecycleSeq(context, botIds, botsLifecycleSeq)
    if (liveBotIds.length === 0) return true
    const serverEntries = groupBotIdsByServer(liveBotIds, serverIdsByUser)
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
