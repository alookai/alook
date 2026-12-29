import {
  assertNever,
  isValidCommunityUserTarget,
  projectStatusUpdateEvent,
  type CommunityWsEvent,
} from "@alook/shared"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
import { settleInBatches } from "../settle-in-batches"
import type { WsDurableContext } from "./internal"
import {
  fanOutEventsByRecipientDetailed,
  MAX_PRESENCE_BATCH_USER_IDS,
  serverRoomDoName,
} from "./room-presence-broadcast"

export type BotSnapshotStatusEntry = {
  userId: string
  statusEmoji: string | null
  statusText: string | null
}

type PresenceSnapshotBotFilterMode =
  | { kind: "pre_filtered_server" }
  | { kind: "direct_allowlist"; revealedBotIds: ReadonlySet<string> }

export function filterPresenceSnapshotBots(input: {
  viewerId: string
  candidateBotIds: Iterable<string>
  botStatuses: readonly BotSnapshotStatusEntry[]
  mode: PresenceSnapshotBotFilterMode
}): { scopeUserIds: string[]; botStatuses: BotSnapshotStatusEntry[] } {
  const isRevealed = (id: string): boolean => {
    if (id === input.viewerId) return false
    switch (input.mode.kind) {
      case "pre_filtered_server":
        return true
      case "direct_allowlist":
        return input.mode.revealedBotIds.has(id)
      default:
        return assertNever(input.mode, "PresenceSnapshotBotFilterMode")
    }
  }
  const scopeUserIds: string[] = []
  for (const id of input.candidateBotIds) {
    if (isRevealed(id)) scopeUserIds.push(id)
  }
  return {
    scopeUserIds,
    botStatuses: input.botStatuses.filter((entry) => isRevealed(entry.userId)),
  }
}

export type BotStatusBroadcastUpdate = {
  botUserId: string
  status: { statusEmoji: string | null; statusText: string | null }
  ownerUserId?: string
}

async function postRoomServerBroadcast(
  context: WsDurableContext,
  serverId: string,
  entries: ReadonlyArray<{ userId: string; event: CommunityWsEvent }>,
): Promise<boolean> {
  const roomStub = context.env.WS_DO.get(context.env.WS_DO.idFromName(serverRoomDoName(serverId)))
  let allOk = true
  const postPayload = async (payload: unknown): Promise<{ ok: boolean; status: number }> => {
    const resp = await roomStub.fetch(
      new Request("http://internal/room/server-broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    )
    const { ok, status } = resp
    void resp.body?.cancel?.().catch?.(() => {})
    return { ok, status }
  }
  const postSingle = async (entry: { userId: string; event: CommunityWsEvent }) => {
    const { ok, status } = await postPayload(entry)
    if (!ok) {
      allOk = false
      context.log.warn("server_room_broadcast_failed", { serverId, eventCount: 1, status })
    }
  }
  for (let start = 0; start < entries.length; start += MAX_PRESENCE_BATCH_USER_IDS) {
    const chunk = entries.slice(start, start + MAX_PRESENCE_BATCH_USER_IDS)
    if (chunk.length === 1) {
      await postSingle(chunk[0]!)
      continue
    }
    const { ok, status } = await postPayload({ events: chunk.map((entry) => entry.event) })
    if (status === 400) {
      const results = await settleInBatches(chunk, postSingle, context.subrequestBatchSize)
      if (results.some((r) => r.status === "rejected")) allOk = false
    } else if (!ok) {
      allOk = false
      context.log.warn("server_room_broadcast_failed", { serverId, eventCount: chunk.length, status })
    }
  }
  return allOk
}

export async function broadcastBotStatusUpdates(
  context: WsDurableContext,
  updates: readonly BotStatusBroadcastUpdate[],
): Promise<boolean> {
  if (updates.length === 0) return true
  const botIds = [...new Set(updates.map((update) => update.botUserId))]
  const db = createDb(context.env.DB)
  const [serversByBotResult, friendsByBotResult] = await Promise.allSettled([
    withD1Retry(() => queries.communityMember.listVisibleServerIdsForBots(db, botIds), {
      route: "ws-do:broadcast-audience-servers",
    }),
    withD1Retry(() => queries.communityFriendship.getFriendUserIdsForUsers(db, botIds), {
      route: "ws-do:broadcast-audience-peers",
    }),
  ])
  const serversByBot =
    serversByBotResult.status === "fulfilled" ? serversByBotResult.value : new Map<string, string[]>()
  const friendsByBot =
    friendsByBotResult.status === "fulfilled" ? friendsByBotResult.value : new Map<string, string[]>()

  const byServer = new Map<string, Array<{ userId: string; event: CommunityWsEvent }>>()
  const peerDeliveries: Array<{ recipients: string[]; event: CommunityWsEvent }> = []

  for (const update of updates) {
    const { botUserId, status, ownerUserId } = update
    const wirePayload: CommunityWsEvent = projectStatusUpdateEvent({
      userId: botUserId,
      statusEmoji: status.statusEmoji,
      statusText: status.statusText,
      revealBot: true,
    })
    for (const serverId of serversByBot.get(botUserId) ?? []) {
      const list = byServer.get(serverId)
      if (list) list.push({ userId: botUserId, event: wirePayload })
      else byServer.set(serverId, [{ userId: botUserId, event: wirePayload }])
    }
    const friendIds = friendsByBot.get(botUserId) ?? []
    const peerIds = [
      ...new Set([
        ...friendIds,
        ...(typeof ownerUserId === "string" && ownerUserId.length > 0 && ownerUserId !== botUserId
          ? [ownerUserId]
          : []),
      ]),
    ].filter((id) => id && id !== botUserId)
    if (peerIds.length > 0) {
      peerDeliveries.push({ recipients: peerIds, event: wirePayload })
    }
  }

  const [serverResults, peerResult] = await Promise.all([
    settleInBatches(
      [...byServer.entries()],
      ([serverId, entries]) => postRoomServerBroadcast(context, serverId, entries),
      context.subrequestBatchSize,
    ),
    peerDeliveries.length > 0
      ? fanOutEventsByRecipientDetailed(context, peerDeliveries)
      : Promise.resolve({ delivered: 0, allOk: true }),
  ])
  const allServerBroadcastsOk = serverResults.every((r) => r.status === "fulfilled" && r.value)
  return serversByBotResult.status === "fulfilled"
    && friendsByBotResult.status === "fulfilled"
    && allServerBroadcastsOk
    && peerResult.allOk
}

export async function broadcastBotStatusUpdate(
  context: WsDurableContext,
  botUserId: string,
  status: { statusEmoji: string | null; statusText: string | null },
  ownerUserId?: string,
): Promise<boolean> {
  return broadcastBotStatusUpdates(context, [{ botUserId, status, ownerUserId }])
}

export async function resolveWakeTypingTargets<T extends { agentId: string; channelId: string }>(
  context: WsDurableContext,
  entries: readonly T[],
): Promise<Array<T & ({ route: "channel_room" } | { route: "owner_unicast"; ownerUserId: string })>> {
  if (entries.length === 0) return []
  let hiddenTargets: Map<string, string | null>
  try {
    hiddenTargets = await queries.communityUserProfile.resolveHiddenBotChannelKeys(
      createDb(context.env.DB),
      entries.map((entry) => ({ botId: entry.agentId, channelId: entry.channelId })),
    )
  } catch (err) {
    context.log.warn("broadcastWakeTyping: hidden-bot check failed, suppressing typing", { err: String(err) })
    return []
  }
  const resolved: Array<T & ({ route: "channel_room" } | { route: "owner_unicast"; ownerUserId: string })> = []
  for (const entry of entries) {
    const key = `${entry.agentId}\u0000${entry.channelId}`
    if (!hiddenTargets.has(key)) {
      resolved.push({ ...entry, route: "channel_room" })
      continue
    }
    const ownerUserId = hiddenTargets.get(key)
    if (ownerUserId && isValidCommunityUserTarget(ownerUserId)) {
      resolved.push({ ...entry, route: "owner_unicast", ownerUserId })
    }
  }
  return resolved
}
