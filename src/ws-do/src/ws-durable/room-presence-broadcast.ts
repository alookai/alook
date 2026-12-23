import {
  BUSINESS_SCHEMA_VERSION,
  encodeCommunityBrowserEvent,
  isValidCommunityUserTarget,
  validateCommunityWsEvent,
  WS_EVENTS,
  type CommunityWsEvent,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import {
  chunkEncodedCommunityBodies,
  createInternalCommunityUserBroadcastRequest,
  createPreparedInternalCommunityUserBatchRequest,
  createPreparedInternalBrowserBroadcastRequest,
  INTERNAL_USER_BATCH_MAX_FRAMES,
  prepareInternalBrowserBroadcastPayload,
} from "../internal-user-broadcast"
import { settleWithConcurrency } from "../settle-in-batches"
import type { WsDurableContext } from "./internal"

export const ROOM_HOP_MAX_RECIPIENTS = 399
export const MAX_RELAY_HOPS = 25
const MAX_PRESENCE_BATCH_USER_IDS = 200

interface EncodedBatchEntry {
  event: CommunityWsEvent
  body: string
  selfExcludeUserId: string | null
}

interface SerializedBatchChunk {
  bodies: readonly string[]
  serialized: string
}

interface DispatchBudget {
  remaining: number
  batchUnsupported: boolean
  relayBatchUnsupported: boolean
}

export function serverRoomDoName(serverId: string): string {
  return `room:server:${serverId}`
}

function relayBroadcastRoomDoName(hop: number): string {
  return `room:relay:broadcast:${hop}`
}

export function partitionRelay<T>(
  items: readonly T[],
  maxPerHop: number,
  hop: number,
  directCap = maxPerHop,
  subrequestsPerItem = 1,
  maxTotalSubrequests = maxPerHop + 1,
): { direct: readonly T[]; relayChunks: Array<{ hop: number; items: readonly T[] }> } {
  const maxItemsPerHop = Math.max(1, Math.floor(maxPerHop / subrequestsPerItem))
  const maxDirect = Math.max(0, Math.floor(directCap / subrequestsPerItem))
  if (items.length <= maxDirect) return { direct: items, relayChunks: [] }
  if (hop > 0) {
    const reserve = hop < MAX_RELAY_HOPS ? 1 : 0
    const cap = Math.min(
      maxItemsPerHop,
      Math.max(0, Math.floor(Math.max(0, maxTotalSubrequests - reserve) / subrequestsPerItem)),
    )
    const overflow = items.slice(cap)
    return {
      direct: items.slice(0, cap),
      relayChunks: overflow.length > 0 && hop < MAX_RELAY_HOPS ? [{ hop: hop + 1, items: overflow }] : [],
    }
  }
  let relayCount = Math.max(1, Math.min(MAX_RELAY_HOPS, Math.ceil((items.length - maxItemsPerHop) / maxItemsPerHop)))
  while (relayCount < MAX_RELAY_HOPS) {
    const directForRelay = Math.floor(Math.max(0, maxTotalSubrequests - relayCount) / subrequestsPerItem)
    if (directForRelay + relayCount * maxItemsPerHop >= items.length) break
    relayCount += 1
  }
  const directCount = Math.max(0, Math.floor(Math.max(0, maxTotalSubrequests - relayCount) / subrequestsPerItem))
  const direct = items.slice(0, directCount)
  const relayChunks: Array<{ hop: number; items: readonly T[] }> = []
  let cursor = directCount
  for (let h = 1; h <= relayCount && cursor < items.length; h += 1) {
    const end = h === MAX_RELAY_HOPS ? items.length : Math.min(items.length, cursor + maxItemsPerHop)
    relayChunks.push({ hop: h, items: items.slice(cursor, end) })
    cursor = end
  }
  return { direct, relayChunks }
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
  } catch {}
  return 0
}

function consumeBudget(budget: DispatchBudget): boolean {
  if (budget.remaining <= 0) return false
  budget.remaining -= 1
  return true
}

function toSerializedChunks(bodies: readonly string[]): SerializedBatchChunk[] {
  return chunkEncodedCommunityBodies(bodies, INTERNAL_USER_BATCH_MAX_FRAMES).map((chunk) => ({
    bodies: chunk,
    serialized: chunk.length === 1 ? chunk[0]! : `{"events":[${chunk.join(",")}]}`,
  }))
}

async function sendSingleFramesWithinBudget(
  stub: DurableObjectStub,
  viewerId: string,
  bodies: readonly string[],
  budget: DispatchBudget,
): Promise<number> {
  let sent = 0
  for (const body of bodies) {
    if (!consumeBudget(budget)) break
    try {
      const resp = await stub.fetch(
        createInternalCommunityUserBroadcastRequest(viewerId, body, BUSINESS_SCHEMA_VERSION),
      )
      void resp.body?.cancel?.().catch?.(() => {})
      if (resp.ok) sent += 1
    } catch {}
  }
  return sent
}

async function postDirectUserBatchBroadcast(
  context: WsDurableContext,
  viewerId: string,
  bodies: readonly string[],
  serializedBatchBody: string,
  budget: DispatchBudget,
): Promise<number> {
  const stub = context.env.WS_DO.get(context.env.WS_DO.idFromName("user:" + viewerId))
  if (bodies.length === 1 || budget.batchUnsupported) {
    return sendSingleFramesWithinBudget(stub, viewerId, bodies, budget)
  }
  if (!consumeBudget(budget)) return 0
  const resp = await stub.fetch(
    createPreparedInternalCommunityUserBatchRequest(viewerId, serializedBatchBody, BUSINESS_SCHEMA_VERSION),
  )
  if (resp.status === 426) {
    budget.batchUnsupported = true
    void resp.body?.cancel?.().catch?.(() => {})
    return sendSingleFramesWithinBudget(stub, viewerId, bodies, budget)
  }
  void resp.body?.cancel?.().catch?.(() => {})
  return resp.ok ? bodies.length : 0
}

async function sendSingleRelaysWithinBudget(
  context: WsDurableContext,
  shardHop: number,
  recipients: readonly string[],
  entries: readonly EncodedBatchEntry[],
  hop: number,
  budget: DispatchBudget,
): Promise<number> {
  const reserved: Array<{ targets: readonly string[]; event: CommunityWsEvent }> = []
  for (const entry of entries) {
    const targets = entry.selfExcludeUserId
      ? recipients.filter((id) => id !== entry.selfExcludeUserId)
      : recipients
    if (targets.length === 0) continue
    if (!consumeBudget(budget)) break
    reserved.push({ targets, event: entry.event })
  }
  if (reserved.length === 0) return 0
  const results = await settleWithConcurrency(
    reserved,
    (item) => postRelayBroadcast(context, shardHop, item.targets, item.event, hop),
    context.subrequestBatchSize,
  )
  let notified = 0
  for (const result of results) if (result.status === "fulfilled") notified += result.value
  return notified
}

async function postRelayBroadcastBatch(
  context: WsDurableContext,
  shardHop: number,
  recipients: readonly string[],
  entries: readonly EncodedBatchEntry[],
  hop: number,
  budget: DispatchBudget,
): Promise<number> {
  if (budget.relayBatchUnsupported) {
    return sendSingleRelaysWithinBudget(context, shardHop, recipients, entries, hop, budget)
  }
  if (!consumeBudget(budget)) return 0
  try {
    const relayStub = context.env.WS_DO.get(context.env.WS_DO.idFromName(relayBroadcastRoomDoName(shardHop)))
    const resp = await relayStub.fetch(new Request("http://internal/room/relay-broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipients, payloads: entries.map((entry) => entry.event), hop }),
    }))
    if (resp.ok) {
      const data = await resp.json() as { notified?: unknown }
      if (typeof data.notified === "number" && Number.isFinite(data.notified)) return data.notified
    } else {
      const status = resp.status
      void resp.body?.cancel?.().catch?.(() => {})
      if (status === 400) {
        budget.relayBatchUnsupported = true
        return sendSingleRelaysWithinBudget(context, shardHop, recipients, entries, hop, budget)
      }
    }
  } catch {}
  return 0
}

async function dispatchEncodedEventBatch(
  context: WsDurableContext,
  viewers: readonly string[],
  entries: readonly EncodedBatchEntry[],
  hop: number,
): Promise<number> {
  if (viewers.length === 0 || entries.length === 0) return 0

  const sharedChunks = toSerializedChunks(entries.map((entry) => entry.body))
  const selfExcludeIds = new Set<string>()
  for (const entry of entries) {
    if (entry.selfExcludeUserId) selfExcludeIds.add(entry.selfExcludeUserId)
  }

  const { direct, relayChunks } = partitionRelay(
    viewers,
    ROOM_HOP_MAX_RECIPIENTS,
    hop,
    ROOM_HOP_MAX_RECIPIENTS,
    sharedChunks.length,
    ROOM_HOP_MAX_RECIPIENTS,
  )
  type DeliveryTask =
    | { kind: "direct"; viewerId: string; chunk: SerializedBatchChunk }
    | { kind: "relay"; shardHop: number; recipients: readonly string[] }

  const tasks: DeliveryTask[] = []
  for (const slice of relayChunks) {
    tasks.push({ kind: "relay", shardHop: slice.hop, recipients: slice.items })
  }
  for (const viewerId of direct) {
    if (!selfExcludeIds.has(viewerId)) {
      for (const chunk of sharedChunks) tasks.push({ kind: "direct", viewerId, chunk })
      continue
    }
    const filteredBodies: string[] = []
    for (const entry of entries) {
      if (entry.selfExcludeUserId !== viewerId) filteredBodies.push(entry.body)
    }
    for (const chunk of toSerializedChunks(filteredBodies)) {
      tasks.push({ kind: "direct", viewerId, chunk })
    }
  }
  if (tasks.length === 0) return 0

  const budget: DispatchBudget = {
    remaining: ROOM_HOP_MAX_RECIPIENTS,
    batchUnsupported: false,
    relayBatchUnsupported: false,
  }
  const results = await settleWithConcurrency(
    tasks,
    (task) =>
      task.kind === "direct"
        ? postDirectUserBatchBroadcast(context, task.viewerId, task.chunk.bodies, task.chunk.serialized, budget)
        : postRelayBroadcastBatch(context, task.shardHop, task.recipients, entries, task.shardHop, budget),
    context.subrequestBatchSize,
  )

  let notified = 0
  for (const result of results) if (result.status === "fulfilled") notified += result.value
  return notified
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

  const entries: EncodedBatchEntry[] = []
  for (const uid of userIds) {
    const event = { type: WS_EVENTS.PRESENCE_UPDATE, userId: uid, online } as const
    const encoded = encodeCommunityBrowserEvent(event, BUSINESS_SCHEMA_VERSION)
    if (!encoded.ok) continue
    entries.push({ event, body: encoded.body, selfExcludeUserId: uid })
  }
  if (entries.length === 0) return 0
  if (entries.length === 1) {
    const only = entries[0]!
    const recipients = activeViewerIds.filter((id) => id !== only.selfExcludeUserId)
    return recipients.length > 0 ? fanOutSingle(recipients, only.event) : 0
  }
  return dispatchEncodedEventBatch(context, activeViewerIds, entries, 0)
}

export async function fanOutBatchToRecipientsWithRelay(
  context: WsDurableContext,
  recipients: readonly string[],
  rawPayloads: readonly unknown[],
  hop: number,
): Promise<{ ok: true; notified: number } | { ok: false }> {
  if (rawPayloads.length === 0 || rawPayloads.length > MAX_PRESENCE_BATCH_USER_IDS) return { ok: false }
  const entries: EncodedBatchEntry[] = []
  for (const rawPayload of rawPayloads) {
    const normalized = validateCommunityWsEvent(rawPayload)
    if (!normalized.ok) return { ok: false }
    const encoded = encodeCommunityBrowserEvent(normalized.event, BUSINESS_SCHEMA_VERSION)
    if (!encoded.ok) return { ok: false }
    const selfExcludeUserId = normalized.event.type === WS_EVENTS.PRESENCE_UPDATE
      ? normalized.event.userId
      : null
    entries.push({ event: normalized.event, body: encoded.body, selfExcludeUserId })
  }
  return { ok: true, notified: await dispatchEncodedEventBatch(context, recipients, entries, hop) }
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
