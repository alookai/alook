import { isValidCommunityUserTarget, WS_EVENTS } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import {
  createPreparedInternalBrowserBroadcastRequest,
  prepareInternalBrowserBroadcastPayload,
} from "../internal-user-broadcast"
import { settleWithConcurrency } from "../settle-in-batches"
import type { WsDurableContext } from "./internal"

export const ROOM_HOP_MAX_RECIPIENTS = 399
export const MAX_RELAY_HOPS = 25
const MAX_PRESENCE_BATCH_USER_IDS = 200

export function serverRoomDoName(serverId: string): string {
  return `room:server:${serverId}`
}

function relayBroadcastRoomDoName(hop: number): string {
  return `room:relay:broadcast:${hop}`
}

export function parsePresenceUserIds(body: { userId?: unknown; userIds?: unknown }): string[] | null {
  const rawUserIds = Array.isArray(body.userIds)
    ? body.userIds
    : body.userId !== undefined
      ? [body.userId]
      : []
  const unique = new Set<string>()
  for (const candidate of rawUserIds) {
    if (!isValidCommunityUserTarget(candidate)) return null
    unique.add(candidate)
    if (unique.size > MAX_PRESENCE_BATCH_USER_IDS) return null
  }
  return unique.size > 0 ? [...unique] : null
}

export async function postDirectUserBroadcast(
  context: WsDurableContext,
  viewerId: string,
  prepared: ReturnType<typeof prepareInternalBrowserBroadcastPayload>,
): Promise<number> {
  const stub = context.env.WS_DO.get(context.env.WS_DO.idFromName("user:" + viewerId))
  const resp = await stub.fetch(createPreparedInternalBrowserBroadcastRequest(viewerId, prepared))
  void resp.body?.cancel?.().catch?.(() => {})
  return 1
}

export async function postRelayBroadcast(
  context: WsDurableContext,
  shardHop: number,
  recipients: readonly string[],
  payload: unknown,
  hop: number,
): Promise<number> {
  try {
    const relayStub = context.env.WS_DO.get(context.env.WS_DO.idFromName(relayBroadcastRoomDoName(shardHop)))
    const resp = await relayStub.fetch(new Request("http://internal/room/relay-broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipients, payload, hop }),
    }))
    if (resp.ok) {
      const data = await resp.json() as { notified?: unknown }
      if (typeof data.notified === "number" && Number.isFinite(data.notified)) return data.notified
    } else {
      void resp.body?.cancel?.().catch?.(() => {})
    }
  } catch { }
  return 0
}

export async function broadcastRoomPresenceUpdates(
  context: WsDurableContext,
  activeViewerIds: readonly string[],
  userIds: readonly string[],
  online: boolean,
  fanOutSingle: (recipients: readonly string[], payload: unknown) => Promise<number>,
): Promise<number> {
  if (activeViewerIds.length === 0 || userIds.length === 0) return 0
  if (userIds.length === 1) {
    const uid = userIds[0]!
    const recipients = activeViewerIds.filter((id) => id !== uid)
    return recipients.length > 0
      ? fanOutSingle(recipients, { type: WS_EVENTS.PRESENCE_UPDATE, userId: uid, online })
      : 0
  }

  type DeliveryTask =
    | { kind: "direct"; viewerId: string; prepared: ReturnType<typeof prepareInternalBrowserBroadcastPayload> }
    | { kind: "relay"; relayIndex: number; recipients: string[]; payload: { type: typeof WS_EVENTS.PRESENCE_UPDATE; userId: string; online: boolean } }

  const tasks: DeliveryTask[] = []
  let directCount = 0
  let relayIndex = 0
  for (let i = 0; i < userIds.length; i += 1) {
    const uid = userIds[i]!
    const recipients = activeViewerIds.filter((id) => id !== uid)
    if (recipients.length === 0) continue
    const payload = { type: WS_EVENTS.PRESENCE_UPDATE, userId: uid, online } as const
    if (directCount + relayIndex + recipients.length + (userIds.length - 1 - i) <= ROOM_HOP_MAX_RECIPIENTS) {
      let prepared: ReturnType<typeof prepareInternalBrowserBroadcastPayload>
      try { prepared = prepareInternalBrowserBroadcastPayload(payload) } catch { continue }
      for (const viewerId of recipients) tasks.push({ kind: "direct", viewerId, prepared })
      directCount += recipients.length
    } else {
      tasks.push({ kind: "relay", relayIndex, recipients, payload })
      relayIndex += 1
    }
  }
  if (tasks.length === 0) return 0

  const results = await settleWithConcurrency(tasks, (task) => {
    if (task.kind === "direct") return postDirectUserBroadcast(context, task.viewerId, task.prepared)
    const shardHop = task.recipients.length > ROOM_HOP_MAX_RECIPIENTS ? 1 : (task.relayIndex % MAX_RELAY_HOPS) + 1
    return postRelayBroadcast(context, shardHop, task.recipients, task.payload, 1)
  }, context.subrequestBatchSize)

  let notified = 0
  for (const result of results) if (result.status === "fulfilled") notified += result.value
  return notified
}

export async function postRoomPresenceChangePayload(
  context: WsDurableContext,
  serverId: string,
  payload: { userId: string; online: boolean } | { userIds: readonly string[]; online: boolean },
): Promise<"ok" | "bad-request" | "failed"> {
  const roomStub = context.env.WS_DO.get(context.env.WS_DO.idFromName(serverRoomDoName(serverId)))
  const body = JSON.stringify(payload)
  let status: number | undefined
  let err: string | undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await roomStub.fetch(new Request("http://internal/room/presence-change", {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
      }))
      void resp.body?.cancel?.().catch?.(() => {})
      if (resp.ok) return "ok"
      status = resp.status
      if (status === 400) break
    } catch (e) { err = String(e) }
  }
  if (status !== 400 || "userId" in payload) {
    context.log.warn("server_room_presence_change_failed", {
      serverId, userCount: "userId" in payload ? 1 : payload.userIds.length, online: payload.online,
      ...(status !== undefined ? { status } : {}), ...(err !== undefined ? { err } : {}),
    })
  }
  return status === 400 ? "bad-request" : "failed"
}

export async function listDirectPresencePeerIds(
  db: Database,
  userId: string,
): Promise<string[]> {
  const [friendIds, dmPeerIds, groupDmPeerIds] = await Promise.all([
    queries.communityFriendship.getFriendUserIds(db, userId),
    queries.communityDm.listDmPeerUserIds(db, userId),
    queries.communityDm.listGroupDmPeerUserIds(db, userId),
  ])
  const unique = new Set<string>(friendIds)
  for (const peerId of dmPeerIds) if (peerId && peerId !== userId) unique.add(peerId)
  for (const peerId of groupDmPeerIds) if (peerId && peerId !== userId) unique.add(peerId)
  return [...unique]
}
