import {
  assertNever,
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BULK_BODY_MAX_BYTES,
  encodeCommunityBrowserEvent,
  isValidCommunityUserTarget,
  validateCommunityWsEvent,
  WS_EVENTS,
  type CommunityWsEvent,
} from "@alook/shared"
import { queries, type Database, type DirectPresencePeerSnapshot } from "@alook/shared/db"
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
export const MAX_PRESENCE_BATCH_USER_IDS = 200

interface EncodedBatchEntry {
  event: CommunityWsEvent
  body: string
  byteLength: number
  selfExcludeUserId: string | null
}

interface SerializedBatchChunk {
  count: number
  serialized: string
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

async function sendRelayBroadcastDetailed(
  context: WsDurableContext,
  shardHop: number,
  body: string,
): Promise<{ delivered: number; ok: boolean }> {
  try {
    const relayStub = context.env.WS_DO.get(context.env.WS_DO.idFromName(relayBroadcastRoomDoName(shardHop)))
    const resp = await relayStub.fetch(new Request("http://internal/room/relay-broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    }))
    if (resp.ok) {
      const data = await resp.json() as { notified?: unknown }
      if (typeof data.notified === "number" && Number.isFinite(data.notified)) {
        return { delivered: data.notified, ok: true }
      }
      return { delivered: 0, ok: true }
    }
    void resp.body?.cancel?.().catch?.(() => {})
  } catch {}
  return { delivered: 0, ok: false }
}

async function sendRelayBroadcastRequest(
  context: WsDurableContext,
  shardHop: number,
  body: string,
): Promise<number> {
  return (await sendRelayBroadcastDetailed(context, shardHop, body)).delivered
}

export function postRelayBroadcast(
  context: WsDurableContext,
  shardHop: number,
  recipients: readonly string[],
  payload: unknown,
  hop: number,
): Promise<number> {
  return sendRelayBroadcastRequest(context, shardHop, JSON.stringify({ recipients, payload, hop }))
}

function toSerializedChunksPreMeasured(
  entries: readonly EncodedBatchEntry[],
  excludeUserId?: string,
): SerializedBatchChunk[] {
  const bodies: string[] = []
  const costs: number[] = []
  for (const entry of entries) {
    if (excludeUserId !== undefined && entry.selfExcludeUserId === excludeUserId) continue
    bodies.push(entry.body)
    costs.push(entry.byteLength + 1)
  }
  return chunkEncodedCommunityBodies(
    bodies,
    INTERNAL_USER_BATCH_MAX_FRAMES,
    COMMUNITY_BULK_BODY_MAX_BYTES,
    costs,
  ).map((chunk) => ({
    count: chunk.length,
    serialized: chunk.length === 1 ? chunk[0]! : `{"events":[${chunk.join(",")}]}`,
  }))
}

async function postDirectUserBatchBroadcastDetailed(
  context: WsDurableContext,
  viewerId: string,
  chunk: SerializedBatchChunk,
): Promise<{ delivered: number; ok: boolean }> {
  const stub = context.env.WS_DO.get(context.env.WS_DO.idFromName("user:" + viewerId))
  const req = chunk.count === 1
    ? createInternalCommunityUserBroadcastRequest(viewerId, chunk.serialized, BUSINESS_SCHEMA_VERSION)
    : createPreparedInternalCommunityUserBatchRequest(viewerId, chunk.serialized, BUSINESS_SCHEMA_VERSION)
  const resp = await stub.fetch(req)
  void resp.body?.cancel?.().catch?.(() => {})
  return { delivered: resp.ok ? chunk.count : 0, ok: resp.ok }
}

async function dispatchEncodedEventBatchDetailed(
  context: WsDurableContext,
  viewers: readonly string[],
  entries: readonly EncodedBatchEntry[],
  hop: number,
): Promise<{ delivered: number; allOk: boolean }> {
  if (viewers.length === 0 || entries.length === 0) return { delivered: 0, allOk: true }

  const sharedChunks = toSerializedChunksPreMeasured(entries)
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
    for (const chunk of toSerializedChunksPreMeasured(entries, viewerId)) {
      tasks.push({ kind: "direct", viewerId, chunk })
    }
  }
  if (tasks.length === 0) return { delivered: 0, allOk: true }

  const relayPayloads = relayChunks.length > 0 ? entries.map((entry) => entry.event) : null
  const results = await settleWithConcurrency(
    tasks,
    (task) => {
      switch (task.kind) {
        case "direct":
          return postDirectUserBatchBroadcastDetailed(context, task.viewerId, task.chunk)
        case "relay":
          return sendRelayBroadcastDetailed(
            context,
            task.shardHop,
            JSON.stringify({ recipients: task.recipients, payloads: relayPayloads, hop: task.shardHop }),
          )
        default:
          return assertNever(task, "DispatchEncodedEventBatchTask")
      }
    },
    context.subrequestBatchSize,
  )

  let delivered = 0
  let allOk = true
  for (const result of results) {
    if (result.status === "fulfilled") delivered += result.value.delivered
    if (result.status !== "fulfilled" || !result.value.ok) allOk = false
  }
  return { delivered, allOk }
}

export async function dispatchEncodedEventBatch(
  context: WsDurableContext,
  viewers: readonly string[],
  entries: readonly EncodedBatchEntry[],
  hop: number,
): Promise<number> {
  return (await dispatchEncodedEventBatchDetailed(context, viewers, entries, hop)).delivered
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
    entries.push({ event, body: encoded.body, byteLength: encoded.byteLength, selfExcludeUserId: uid })
  }
  if (entries.length === 0) return 0
  if (entries.length === 1) {
    const only = entries[0]!
    const recipients = activeViewerIds.filter((id) => id !== only.selfExcludeUserId)
    return recipients.length > 0 ? fanOutSingle(recipients, only.event) : 0
  }
  return dispatchEncodedEventBatch(context, activeViewerIds, entries, 0)
}

function resolveSelfExcludeUserId(event: CommunityWsEvent): string | null {
  return event.type === WS_EVENTS.PRESENCE_UPDATE || event.type === WS_EVENTS.STATUS_UPDATE
    ? event.userId
    : null
}

export function encodeBatchEntries(rawPayloads: readonly unknown[]): EncodedBatchEntry[] | null {
  if (rawPayloads.length === 0 || rawPayloads.length > MAX_PRESENCE_BATCH_USER_IDS) return null
  const entries: EncodedBatchEntry[] = []
  for (const rawPayload of rawPayloads) {
    const normalized = validateCommunityWsEvent(rawPayload)
    if (!normalized.ok) return null
    const encoded = encodeCommunityBrowserEvent(normalized.event, BUSINESS_SCHEMA_VERSION)
    if (!encoded.ok) return null
    entries.push({
      event: normalized.event,
      body: encoded.body,
      byteLength: encoded.byteLength,
      selfExcludeUserId: resolveSelfExcludeUserId(normalized.event),
    })
  }
  return entries
}

export async function fanOutBatchToRecipientsWithRelay(
  context: WsDurableContext,
  recipients: readonly string[],
  rawPayloads: readonly unknown[],
  hop: number,
): Promise<{ ok: true; notified: number } | { ok: false }> {
  const entries = encodeBatchEntries(rawPayloads)
  if (!entries) return { ok: false }
  return { ok: true, notified: await dispatchEncodedEventBatch(context, recipients, entries, hop) }
}

export async function postRoomPresenceChangePayload(
  context: Pick<WsDurableContext, "env" | "log">,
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

interface PreparedFanoutSlice {
  recipients: readonly string[]
  entries: readonly EncodedBatchEntry[]
  chunks: readonly SerializedBatchChunk[]
  directCost: number
  relayMaxRecipients: number
  minRelayCost: number
}

function buildPreparedFanoutSlice(
  recipients: readonly string[],
  entries: readonly EncodedBatchEntry[],
): PreparedFanoutSlice {
  const chunks = toSerializedChunksPreMeasured(entries)
  const directCost = recipients.length * chunks.length
  const relayMaxRecipients = Math.max(1, Math.floor(ROOM_HOP_MAX_RECIPIENTS / chunks.length))
  const minRelayCost = Math.ceil(recipients.length / relayMaxRecipients)
  return { recipients, entries, chunks, directCost, relayMaxRecipients, minRelayCost }
}

function totalMinSliceCost(slices: readonly PreparedFanoutSlice[]): number {
  let total = 0
  for (const slice of slices) total += Math.min(slice.directCost, slice.minRelayCost)
  return total
}

export async function fanOutEventsByRecipientDetailed(
  context: WsDurableContext,
  deliveries: ReadonlyArray<{ recipients: readonly string[]; event: CommunityWsEvent }>,
): Promise<{ delivered: number; allOk: boolean }> {
  if (deliveries.length === 0) return { delivered: 0, allOk: true }
  const normalizedDeliveries: Array<{ entry: EncodedBatchEntry; recipients: string[] }> = []
  const indicesByRecipient = new Map<string, number[]>()

  for (const delivery of deliveries) {
    if (delivery.recipients.length === 0) continue
    const encoded = encodeCommunityBrowserEvent(delivery.event, BUSINESS_SCHEMA_VERSION)
    if (!encoded.ok) continue
    const selfExcludeUserId = resolveSelfExcludeUserId(delivery.event)
    const entry: EncodedBatchEntry = {
      event: delivery.event,
      body: encoded.body,
      byteLength: encoded.byteLength,
      selfExcludeUserId,
    }
    const filteredRecipients: string[] = []
    const seen = new Set<string>()
    for (const recipientId of delivery.recipients) {
      if (!recipientId || recipientId === selfExcludeUserId || seen.has(recipientId)) continue
      seen.add(recipientId)
      filteredRecipients.push(recipientId)
    }
    if (filteredRecipients.length === 0) continue
    const entryIndex = normalizedDeliveries.length
    normalizedDeliveries.push({ entry, recipients: filteredRecipients })
    for (const recipientId of filteredRecipients) {
      const list = indicesByRecipient.get(recipientId)
      if (list) list.push(entryIndex)
      else indicesByRecipient.set(recipientId, [entryIndex])
    }
  }
  if (indicesByRecipient.size === 0) return { delivered: 0, allOk: true }

  const groups = new Map<string, { recipients: string[]; entryIndices: number[] }>()
  for (const [recipientId, entryIndices] of indicesByRecipient) {
    const key = entryIndices.join(",")
    const group = groups.get(key)
    if (group) group.recipients.push(recipientId)
    else groups.set(key, { recipients: [recipientId], entryIndices })
  }

  if (groups.size === 1) {
    const only = groups.values().next().value!
    if (only.entryIndices.length <= MAX_PRESENCE_BATCH_USER_IDS) {
      return dispatchEncodedEventBatchDetailed(
        context,
        only.recipients,
        only.entryIndices.map((idx) => normalizedDeliveries[idx]!.entry),
        0,
      )
    }
  }

  const groupedSlices: PreparedFanoutSlice[] = []
  for (const group of groups.values()) {
    const allEntries = group.entryIndices.map((idx) => normalizedDeliveries[idx]!.entry)
    for (let eStart = 0; eStart < allEntries.length; eStart += MAX_PRESENCE_BATCH_USER_IDS) {
      groupedSlices.push(
        buildPreparedFanoutSlice(group.recipients, allEntries.slice(eStart, eStart + MAX_PRESENCE_BATCH_USER_IDS)),
      )
    }
  }

  let activeSlices = groupedSlices
  const groupedMinCost = totalMinSliceCost(groupedSlices)
  if (groupedMinCost > ROOM_HOP_MAX_RECIPIENTS && normalizedDeliveries.length < groupedSlices.length) {
    const perDeliverySlices = normalizedDeliveries.map((item) =>
      buildPreparedFanoutSlice(item.recipients, [item.entry]),
    )
    if (totalMinSliceCost(perDeliverySlices) < groupedMinCost) activeSlices = perDeliverySlices
  }

  const minRemainingCost = new Array<number>(activeSlices.length).fill(0)
  for (let i = activeSlices.length - 2; i >= 0; i -= 1) {
    const next = activeSlices[i + 1]!
    minRemainingCost[i] = minRemainingCost[i + 1]! + Math.min(next.directCost, next.minRelayCost)
  }

  type DeliveryTask =
    | { kind: "direct"; viewerId: string; chunk: SerializedBatchChunk }
    | { kind: "relay"; shardHop: number; recipients: readonly string[]; payloads: CommunityWsEvent[] }

  const tasks: DeliveryTask[] = []
  let remainingBudget = ROOM_HOP_MAX_RECIPIENTS
  let nextRelayShard = 0
  let droppedRecipients = 0
  let droppedSlices = 0
  for (let si = 0; si < activeSlices.length; si += 1) {
    const slice = activeSlices[si]!
    let scheduledRecipients = 0
    if (remainingBudget > 0) {
      if (slice.directCost <= remainingBudget - minRemainingCost[si]!) {
        for (const viewerId of slice.recipients) {
          for (const chunk of slice.chunks) tasks.push({ kind: "direct", viewerId, chunk })
        }
        remainingBudget -= slice.directCost
        scheduledRecipients = slice.recipients.length
      } else if (slice.directCost <= slice.minRelayCost) {
        for (const viewerId of slice.recipients) {
          if (remainingBudget < slice.chunks.length) break
          for (const chunk of slice.chunks) tasks.push({ kind: "direct", viewerId, chunk })
          remainingBudget -= slice.chunks.length
          scheduledRecipients += 1
        }
      } else {
        const payloads = slice.entries.map((entry) => entry.event)
        for (
          let rStart = 0;
          rStart < slice.recipients.length && remainingBudget > 0;
          rStart += slice.relayMaxRecipients
        ) {
          const shardHop = (nextRelayShard % MAX_RELAY_HOPS) + 1
          nextRelayShard += 1
          const batch = slice.recipients.slice(rStart, rStart + slice.relayMaxRecipients)
          tasks.push({ kind: "relay", shardHop, recipients: batch, payloads })
          remainingBudget -= 1
          scheduledRecipients += batch.length
        }
      }
    }
    if (scheduledRecipients < slice.recipients.length) {
      droppedSlices += 1
      droppedRecipients += slice.recipients.length - scheduledRecipients
    }
  }
  if (droppedRecipients > 0) {
    context.log.warn("fanout_events_subrequest_budget_exhausted", {
      droppedRecipients,
      droppedSlices,
      totalSlices: activeSlices.length,
      budget: ROOM_HOP_MAX_RECIPIENTS,
    })
  }

  const results = await settleWithConcurrency(
    tasks,
    (task) => {
      switch (task.kind) {
        case "direct":
          return postDirectUserBatchBroadcastDetailed(context, task.viewerId, task.chunk)
        case "relay":
          return sendRelayBroadcastDetailed(
            context,
            task.shardHop,
            JSON.stringify({ recipients: task.recipients, payloads: task.payloads, hop: task.shardHop }),
          )
        default:
          return assertNever(task, "FanoutDeliveryTask")
      }
    },
    context.subrequestBatchSize,
  )
  let delivered = 0
  let allOk = droppedRecipients === 0
  for (const result of results) {
    if (result.status === "fulfilled") delivered += result.value.delivered
    if (result.status !== "fulfilled" || !result.value.ok) allOk = false
  }
  return { delivered, allOk }
}

export async function fanOutEventsByRecipient(
  context: WsDurableContext,
  deliveries: ReadonlyArray<{ recipients: readonly string[]; event: CommunityWsEvent }>,
): Promise<number> {
  return (await fanOutEventsByRecipientDetailed(context, deliveries)).delivered
}

export async function loadDirectPresencePeerSnapshot(
  db: Database,
  userId: string,
): Promise<DirectPresencePeerSnapshot> {
  const byUser = await queries.communityFriendship.listDirectPresencePeersForUsers(db, [userId])
  return byUser.get(userId) ?? { friendIds: [], dmPeerIds: [], groupDmPeerIds: [], allPeerIds: [] }
}
