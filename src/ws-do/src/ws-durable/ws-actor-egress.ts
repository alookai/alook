import { isValidCommunityUserTarget, WS_EVENTS } from "@alook/shared"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
import { settleInBatches } from "../settle-in-batches"
import type { WsDurableContext } from "./internal"
import { fanOutToRecipientsWithRelay, serverRoomDoName } from "./scope-room"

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
  const isRevealed = (id: string) =>
    id !== input.viewerId
    && (input.mode.kind === "pre_filtered_server" || input.mode.revealedBotIds.has(id))
  const scopeUserIds: string[] = []
  for (const id of input.candidateBotIds) {
    if (isRevealed(id)) scopeUserIds.push(id)
  }
  return {
    scopeUserIds,
    botStatuses: input.botStatuses.filter((entry) => isRevealed(entry.userId)),
  }
}

export async function broadcastBotStatusUpdate(
  context: WsDurableContext,
  botUserId: string,
  status: { statusEmoji: string | null; statusText: string | null },
  ownerUserId?: string,
): Promise<boolean> {
  const db = createDb(context.env.DB)
  const [serverIdsResult, friendIdsResult] = await Promise.allSettled([
    withD1Retry(() => queries.communityMember.listVisibleServerIdsForBot(db, botUserId), {
      route: "ws-do:broadcast-audience-servers",
    }),
    withD1Retry(() => queries.communityFriendship.getFriendUserIds(db, botUserId), {
      route: "ws-do:broadcast-audience-peers",
    }),
  ])
  const serverIds = serverIdsResult.status === "fulfilled" ? serverIdsResult.value : []
  const friendIds = friendIdsResult.status === "fulfilled" ? friendIdsResult.value : []
  const peerIds = [
    ...new Set([
      ...friendIds,
      ...(typeof ownerUserId === "string" && ownerUserId.length > 0 && ownerUserId !== botUserId ? [ownerUserId] : []),
    ]),
  ].filter((id) => id && id !== botUserId)

  const wirePayload = {
    type: WS_EVENTS.STATUS_UPDATE,
    userId: botUserId,
    statusEmoji: status.statusEmoji,
    statusText: status.statusText,
  }
  await settleInBatches(serverIds, async (serverId) => {
    const roomStub = context.env.WS_DO.get(context.env.WS_DO.idFromName(serverRoomDoName(serverId)))
    await roomStub.fetch(
      new Request("http://internal/room/server-broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: botUserId, event: wirePayload }),
      }),
    )
  }, context.subrequestBatchSize)
  if (peerIds.length > 0) await fanOutToRecipientsWithRelay(context, peerIds, wirePayload)
  return serverIdsResult.status === "fulfilled"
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
