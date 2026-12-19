import {
  isValidCommunityUserTarget,
  validateCommunityWsEvent,
  WS_EVENTS,
} from "@alook/shared"
import {
  createPreparedInternalBrowserBroadcastRequest,
  prepareInternalBrowserBroadcastPayload,
} from "../internal-user-broadcast"
import { settleWithConcurrency } from "../settle-in-batches"
import type { WsDurableContext } from "./internal"

const ROOM_HOP_MAX_RECIPIENTS = 399
const MAX_PRESENCE_BATCH_USER_IDS = 200
const BATCH_PRESENCE_HOP_MAX_TARGETS = 400
const MAX_RELAY_HOPS = 25
const ROOM_ENTRY_TTL_MS = 30 * 60 * 1000

const SCOPE_ROOM_ACTIVE_VIEWERS_KEY = "scope-room:active-viewers"
const SCOPE_ROOM_ONLINE_USERS_KEY = "scope-room:online-users"

type BatchPresenceFailureKind = "throw" | "non-ok" | "invalid-json" | "invalid-body"

type BatchPresenceFailureCounts = Record<BatchPresenceFailureKind, number>

type BatchPresenceHopResult = {
  online: string[]
  offline: string[]
  staleCount: number
  failureCount: number
  failureCounts: BatchPresenceFailureCounts
  resultCount: number
  maxActive: number
  batchCount: number
}

function relayBatchPresenceRoomDoName(hop: number): string {
  return `room:relay:batch-presence:${hop}`
}

const ALARM_FETCH_FAILED = Symbol("alarm-fetch-failed")

function parsePresenceUserIds(body: { userId?: unknown; userIds?: unknown }): string[] | null {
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

async function postDirectUserBroadcast(
  context: WsDurableContext,
  viewerId: string,
  prepared: ReturnType<typeof prepareInternalBrowserBroadcastPayload>,
): Promise<number> {
  const stub = context.env.WS_DO.get(context.env.WS_DO.idFromName("user:" + viewerId))
  const resp = await stub.fetch(createPreparedInternalBrowserBroadcastRequest(viewerId, prepared))
  void resp.body?.cancel?.().catch?.(() => {})
  return 1
}

async function postRelayBroadcast(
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

async function broadcastRoomPresenceUpdates(
  context: WsDurableContext,
  activeViewerIds: readonly string[],
  userIds: readonly string[],
  online: boolean,
): Promise<number> {
  if (activeViewerIds.length === 0 || userIds.length === 0) return 0
  if (userIds.length === 1) {
    const uid = userIds[0]!
    const recipients = activeViewerIds.filter((id) => id !== uid)
    return recipients.length > 0
      ? fanOutToRecipientsWithRelay(context, recipients, { type: WS_EVENTS.PRESENCE_UPDATE, userId: uid, online })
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

export type ScopeRoomState = {
  hydrated: boolean
  hydratePromise: Promise<void> | null
  activeViewers: Map<string, number>
  onlineUsers: Map<string, number>
  lastTimestamp: number
  orderDirty: boolean
  alarmKnown: boolean
  scheduledAlarmMs: number | null
  dirtyViewers: boolean
  dirtyOnline: boolean
  dirtyGeneration: number
  flushedGeneration: number
  flushPromise: Promise<void> | null
}

export function createScopeRoomState(): ScopeRoomState {
  return {
    hydrated: false,
    hydratePromise: null,
    activeViewers: new Map(),
    onlineUsers: new Map(),
    lastTimestamp: Number.NEGATIVE_INFINITY,
    orderDirty: false,
    alarmKnown: false,
    scheduledAlarmMs: null,
    dirtyViewers: false,
    dirtyOnline: false,
    dirtyGeneration: 0,
    flushedGeneration: 0,
    flushPromise: null,
  }
}

export function serverRoomDoName(serverId: string): string {
  return `room:server:${serverId}`
}

export function channelRoomDoName(channelId: string): string {
  return `room:channel:${channelId}`
}

function relayBroadcastRoomDoName(hop: number): string {
  return `room:relay:broadcast:${hop}`
}

function relayPresenceRoomDoName(hop: number): string {
  return `room:relay:presence:${hop}`
}

function parseTimestampRecord(raw: unknown): Array<[string, number]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return []
  const entries: Array<[string, number]> = []
  for (const [id, ts] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof ts === "number" && Number.isFinite(ts) && isValidCommunityUserTarget(id)) {
      entries.push([id, ts])
    }
  }
  return entries
}

function touchRoomEntry(room: ScopeRoomState, map: Map<string, number>, id: string, now: number): void {
  if (now < room.lastTimestamp) {
    room.orderDirty = true
  } else {
    room.lastTimestamp = now
  }
  map.delete(id)
  map.set(id, now)
}

function hydrateOrderedTimestampMap(
  room: ScopeRoomState,
  target: Map<string, number>,
  raw: unknown,
): void {
  const entries = parseTimestampRecord(raw)
  if (entries.length === 0) return
  if (target.size === 0) {
    entries.sort((a, b) => a[1] - b[1])
    for (const [id, ts] of entries) {
      target.set(id, ts)
      if (ts > room.lastTimestamp) room.lastTimestamp = ts
    }
    return
  }
  for (const [id, ts] of entries) {
    const existing = target.get(id) ?? 0
    if (ts > existing) {
      target.set(id, ts)
      if (ts > room.lastTimestamp) room.lastTimestamp = ts
    }
  }
  room.orderDirty = true
}

async function ensureScopeRoomHydrated(context: WsDurableContext): Promise<ScopeRoomState> {
  const room = context.scopeRoom
  if (room.hydrated) return room
  if (!room.hydratePromise) {
    room.hydratePromise = (async () => {
      const storage = context.ctx.storage
      if (storage?.get) {
        const [storedViewers, storedOnline, existingAlarm] = await Promise.all([
          storage.get<Record<string, number>>(SCOPE_ROOM_ACTIVE_VIEWERS_KEY),
          storage.get<Record<string, number>>(SCOPE_ROOM_ONLINE_USERS_KEY),
          typeof storage.getAlarm === "function"
            ? storage.getAlarm().catch(() => ALARM_FETCH_FAILED)
            : Promise.resolve(ALARM_FETCH_FAILED),
        ])
        hydrateOrderedTimestampMap(room, room.activeViewers, storedViewers)
        hydrateOrderedTimestampMap(room, room.onlineUsers, storedOnline)
        if (existingAlarm !== ALARM_FETCH_FAILED) {
          room.alarmKnown = true
          room.scheduledAlarmMs = typeof existingAlarm === "number" ? existingAlarm : null
        }
      }
      room.hydrated = true
    })().finally(() => {
      room.hydratePromise = null
    })
  }
  await room.hydratePromise
  return room
}

async function hydrateScopeRoomOr503(
  context: WsDurableContext,
  path: string,
): Promise<{ ok: true; room: ScopeRoomState } | { ok: false; response: Response }> {
  try {
    return { ok: true, room: await ensureScopeRoomHydrated(context) }
  } catch (err) {
    context.log.warn("scope_room_hydrate_failed", { path, err: String(err) })
    return { ok: false, response: Response.json({ error: "scope room storage unavailable" }, { status: 503 }) }
  }
}

async function persistScopeRoomMap<T>(
  context: WsDurableContext,
  key: string,
  map: Map<string, T>,
): Promise<void> {
  const storage = context.ctx.storage
  if (!storage?.put) return
  try {
    if (map.size === 0 && storage.delete) {
      await storage.delete(key)
      return
    }
    await storage.put(key, Object.fromEntries(map))
  } catch { }
}

function markScopeRoomDirty(
  room: ScopeRoomState,
  dirty: { viewers?: boolean; online?: boolean },
): number {
  if (dirty.viewers) room.dirtyViewers = true
  if (dirty.online) room.dirtyOnline = true
  room.dirtyGeneration += 1
  return room.dirtyGeneration
}

async function flushScopeRoom(
  context: WsDurableContext,
  room: ScopeRoomState,
  targetGeneration: number,
): Promise<void> {
  while (room.flushedGeneration < targetGeneration) {
    if (room.flushPromise) {
      await room.flushPromise
      continue
    }
    if (!room.dirtyViewers && !room.dirtyOnline) {
      room.flushedGeneration = Math.max(room.flushedGeneration, room.dirtyGeneration)
      break
    }
    const snapshotGeneration = room.dirtyGeneration
    const writeViewers = room.dirtyViewers
    const writeOnline = room.dirtyOnline
    room.dirtyViewers = false
    room.dirtyOnline = false
    const pending = (async () => {
      const writes: Promise<void>[] = []
      if (writeViewers) {
        writes.push(persistScopeRoomMap(context, SCOPE_ROOM_ACTIVE_VIEWERS_KEY, room.activeViewers))
      }
      if (writeOnline) {
        writes.push(persistScopeRoomMap(context, SCOPE_ROOM_ONLINE_USERS_KEY, room.onlineUsers))
      }
      if (writes.length > 0) await Promise.all(writes)
      await scheduleScopeRoomAlarm(context, room)
      if (snapshotGeneration > room.flushedGeneration) {
        room.flushedGeneration = snapshotGeneration
      }
    })().finally(() => {
      if (room.flushPromise === pending) room.flushPromise = null
    })
    room.flushPromise = pending
    await pending
  }
}

function pruneStale(room: ScopeRoomState, map: Map<string, number>, now: number): string[] {
  const cutoff = now - ROOM_ENTRY_TTL_MS
  const expired: string[] = []
  if (!room.orderDirty) {
    for (const [id, updatedAt] of map) {
      if (updatedAt > cutoff) break
      map.delete(id)
      expired.push(id)
    }
    return expired
  }
  for (const [id, updatedAt] of map) {
    if (updatedAt <= cutoff) {
      map.delete(id)
      expired.push(id)
    }
  }
  return expired
}

function earliestRoomEntryTimestamp(room: ScopeRoomState): number | null {
  if (!room.orderDirty) {
    const earliestViewer = room.activeViewers.values().next().value
    const earliestOnline = room.onlineUsers.values().next().value
    if (earliestViewer === undefined) return earliestOnline ?? null
    if (earliestOnline === undefined) return earliestViewer
    return earliestViewer < earliestOnline ? earliestViewer : earliestOnline
  }
  let earliest: number | null = null
  for (const ts of room.activeViewers.values()) {
    if (earliest === null || ts < earliest) earliest = ts
  }
  for (const ts of room.onlineUsers.values()) {
    if (earliest === null || ts < earliest) earliest = ts
  }
  return earliest
}

async function scheduleScopeRoomAlarm(context: WsDurableContext, room: ScopeRoomState): Promise<void> {
  const storage = context.ctx.storage
  if (typeof storage?.setAlarm !== "function") return
  try {
    const earliest = earliestRoomEntryTimestamp(room)
    if (earliest === null) {
      if (typeof storage.deleteAlarm === "function" && (!room.alarmKnown || room.scheduledAlarmMs !== null)) {
        await storage.deleteAlarm()
      }
      room.alarmKnown = true
      room.scheduledAlarmMs = null
      return
    }
    const targetMs = Math.max(Date.now() + 1_000, earliest + ROOM_ENTRY_TTL_MS)
    if (!room.alarmKnown && typeof storage.getAlarm === "function") {
      const current = await storage.getAlarm().catch(() => ALARM_FETCH_FAILED)
      if (current !== ALARM_FETCH_FAILED) {
        room.scheduledAlarmMs = typeof current === "number" ? current : null
        room.alarmKnown = true
      }
    }
    if (!room.alarmKnown || room.scheduledAlarmMs === null || room.scheduledAlarmMs !== targetMs) {
      await storage.setAlarm(targetMs)
      room.scheduledAlarmMs = targetMs
      room.alarmKnown = true
    }
  } catch { }
}

function partitionRelay<T>(
  items: readonly T[],
  maxPerHop: number,
  hop: number,
  directCap = maxPerHop,
): { direct: readonly T[]; relayChunks: Array<{ hop: number; items: readonly T[] }> } {
  if (items.length <= directCap) return { direct: items, relayChunks: [] }
  if (hop > 0) {
    return {
      direct: items.slice(0, maxPerHop),
      relayChunks: hop < MAX_RELAY_HOPS ? [{ hop: hop + 1, items: items.slice(maxPerHop) }] : [],
    }
  }
  const maxTotalSubrequests = maxPerHop + 1
  let relayCount = Math.min(MAX_RELAY_HOPS, Math.ceil((items.length - maxPerHop) / maxPerHop))
  while (relayCount < MAX_RELAY_HOPS && (maxTotalSubrequests - relayCount) + relayCount * maxPerHop < items.length) {
    relayCount += 1
  }
  const directCount = Math.max(0, maxTotalSubrequests - relayCount)
  const direct = items.slice(0, directCount)
  const relayChunks: Array<{ hop: number; items: readonly T[] }> = []
  let cursor = directCount
  for (let h = 1; h <= relayCount && cursor < items.length; h += 1) {
    const end = h === MAX_RELAY_HOPS ? items.length : Math.min(items.length, cursor + maxPerHop)
    relayChunks.push({ hop: h, items: items.slice(cursor, end) })
    cursor = end
  }
  return { direct, relayChunks }
}

export async function handleScopeRoomAlarm(context: WsDurableContext): Promise<boolean> {
  // Scope rooms never accept WebSockets; skip storage reads on active user/machine DO alarms.
  if (context.ctx.getWebSockets().length > 0) return false
  const room = await ensureScopeRoomHydrated(context)
  while (room.flushPromise) {
    await room.flushPromise
  }
  room.alarmKnown = false
  room.scheduledAlarmMs = null
  if (room.activeViewers.size === 0 && room.onlineUsers.size === 0) {
    return false
  }

  const now = Date.now()
  const expiredViewers = pruneStale(room, room.activeViewers, now)
  const expiredOnline = pruneStale(room, room.onlineUsers, now)

  if (expiredViewers.length > 0 || expiredOnline.length > 0) {
    const targetGeneration = markScopeRoomDirty(room, {
      viewers: expiredViewers.length > 0,
      online: expiredOnline.length > 0,
    })
    await flushScopeRoom(context, room, targetGeneration)
  } else {
    await scheduleScopeRoomAlarm(context, room)
  }

  if (expiredOnline.length > 0 && room.activeViewers.size > 0) {
    for (const expiredUserId of expiredOnline) {
      // Re-check live state before broadcasting offline: the user may have
      // reconnected while an earlier fan-out awaited network I/O.
      if (room.onlineUsers.has(expiredUserId)) continue
      const recipients = [...room.activeViewers.keys()].filter((id) => id !== expiredUserId)
      if (recipients.length === 0) continue
      await fanOutToRecipientsWithRelay(context, recipients, {
        type: WS_EVENTS.PRESENCE_UPDATE,
        userId: expiredUserId,
        online: false,
      })
    }
  }

  return true
}

export async function fanOutToRecipientsWithRelay(
  context: WsDurableContext,
  recipients: readonly string[],
  payload: unknown,
  hop = 0,
): Promise<number> {
  if (recipients.length === 0) return 0
  const { direct, relayChunks } = partitionRelay(recipients, ROOM_HOP_MAX_RECIPIENTS, hop)
  let preparedPayload: ReturnType<typeof prepareInternalBrowserBroadcastPayload>
  try {
    preparedPayload = prepareInternalBrowserBroadcastPayload(payload)
  } catch {
    return 0
  }
  const directPromise = settleWithConcurrency(
    direct,
    (viewerId) => postDirectUserBroadcast(context, viewerId, preparedPayload),
    context.subrequestBatchSize,
  )
  const relayPromises = relayChunks.map((chunk) =>
    postRelayBroadcast(context, chunk.hop, chunk.items, payload, chunk.hop),
  )

  const [results, relayCounts] = await Promise.all([directPromise, Promise.all(relayPromises)])
  let notified = results.filter((result) => result.status === "fulfilled").length
  for (const count of relayCounts) notified += count
  return notified
}

export async function checkHumansOnlineWithRelay(
  context: WsDurableContext,
  userIds: readonly string[],
  hop = 0,
): Promise<string[]> {
  if (userIds.length === 0) return []
  const { direct, relayChunks } = partitionRelay(userIds, ROOM_HOP_MAX_RECIPIENTS, hop)

  const directPromise = settleWithConcurrency(direct, async (memberId) => {
    const doId = context.env.WS_DO.idFromName("user:" + memberId)
    const stub = context.env.WS_DO.get(doId)
    const resp = await stub.fetch(
      new Request(`http://internal/check-user-online?userId=${encodeURIComponent(memberId)}`),
    )
    const data = await resp.json() as { online: boolean; stale?: boolean }
    if (data.stale) return null
    return data.online ? memberId : null
  }, context.subrequestBatchSize)

  const relayPromises = relayChunks.map(async (chunk): Promise<string[]> => {
    try {
      const relayId = context.env.WS_DO.idFromName(relayPresenceRoomDoName(chunk.hop))
      const relayStub = context.env.WS_DO.get(relayId)
      const resp = await relayStub.fetch(new Request("http://internal/room/relay-presence-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userIds: chunk.items, hop: chunk.hop }),
      }))
      if (resp.ok) {
        const data = await resp.json() as { onlineUserIds?: unknown }
        if (Array.isArray(data.onlineUserIds)) {
          return data.onlineUserIds.filter((id): id is string => typeof id === "string")
        }
      }
    } catch { }
    return []
  })

  const [checks, relayResults] = await Promise.all([directPromise, Promise.all(relayPromises)])
  const onlineIds: string[] = []
  for (const result of checks) {
    if (result.status === "fulfilled" && result.value) onlineIds.push(result.value)
  }
  for (const ids of relayResults) {
    for (const id of ids) onlineIds.push(id)
  }
  return onlineIds
}

type BatchPresenceTargetResult =
  | { kind: "online" }
  | { kind: "offline" }
  | { kind: "stale" }
  | { kind: "non-ok"; status: number }
  | { kind: "invalid-json"; status: number }
  | { kind: "invalid-body"; status: number }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function checkBatchPresenceTarget(env: Env, userId: string): Promise<BatchPresenceTargetResult> {
  const doId = env.WS_DO.idFromName("user:" + userId)
  const stub = env.WS_DO.get(doId)
  const response = await stub.fetch(
    new Request(`http://internal/check-user-online?userId=${encodeURIComponent(userId)}`),
  )
  if (!response.ok) return { kind: "non-ok", status: response.status }

  let data: unknown
  try {
    data = await response.json()
  } catch {
    return { kind: "invalid-json", status: response.status }
  }
  if (
    !isRecord(data)
    || typeof data.online !== "boolean"
    || (data.stale !== undefined && typeof data.stale !== "boolean")
  ) return { kind: "invalid-body", status: response.status }
  if (data.stale) return { kind: "stale" }
  return data.online ? { kind: "online" } : { kind: "offline" }
}

export async function checkBatchPresenceTargetsWithRelay(
  env: Env,
  userIds: readonly string[],
  options: {
    batchSize: number
    hop?: number
    onTargetFailure?: (userId: string, failureKind: BatchPresenceFailureKind, status?: number) => void
  },
): Promise<BatchPresenceHopResult> {
  const hop = options.hop ?? 0
  const { direct, relayChunks } = partitionRelay(
    userIds,
    BATCH_PRESENCE_HOP_MAX_TARGETS - 1,
    hop,
    BATCH_PRESENCE_HOP_MAX_TARGETS,
  )

  let active = 0
  let maxActive = 0
  const directPromise = settleWithConcurrency(direct, async (id) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    try {
      return await checkBatchPresenceTarget(env, id)
    } finally {
      active -= 1
    }
  }, options.batchSize)

  const relayPromises = relayChunks.map(async (chunk): Promise<{ ok: true; data: Partial<BatchPresenceHopResult> } | { ok: false; kind: "non-ok" | "throw"; count: number }> => {
    try {
      const relayId = env.WS_DO.idFromName(relayBatchPresenceRoomDoName(chunk.hop))
      const relayStub = env.WS_DO.get(relayId)
      const resp = await relayStub.fetch(new Request("http://internal/room/relay-batch-presence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userIds: chunk.items, hop: chunk.hop }),
      }))
      if (resp.ok) {
        return { ok: true, data: await resp.json() as Partial<BatchPresenceHopResult> }
      }
      void resp.body?.cancel?.().catch?.(() => {})
      return { ok: false, kind: "non-ok", count: chunk.items.length }
    } catch {
      return { ok: false, kind: "throw", count: chunk.items.length }
    }
  })

  const [results, relayResults] = await Promise.all([directPromise, Promise.all(relayPromises)])

  const online: string[] = []
  const offline: string[] = []
  let staleCount = 0
  let failureCount = 0
  const failureCounts: BatchPresenceFailureCounts = {
    throw: 0,
    "non-ok": 0,
    "invalid-json": 0,
    "invalid-body": 0,
  }
  for (const [index, result] of results.entries()) {
    const id = direct[index]!
    if (result.status === "rejected") {
      failureCount += 1
      failureCounts.throw += 1
      options.onTargetFailure?.(id, "throw")
      continue
    }
    if (result.value.kind === "online") {
      online.push(id)
    } else if (result.value.kind === "offline") {
      offline.push(id)
    } else if (result.value.kind === "stale") {
      staleCount += 1
    } else {
      failureCount += 1
      failureCounts[result.value.kind] += 1
      options.onTargetFailure?.(id, result.value.kind, result.value.status)
    }
  }

  let resultCount = results.length
  let batchCount = Math.ceil(direct.length / options.batchSize)

  const finiteOrZero = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0)
  const pushStrings = (dest: string[], src: unknown) => {
    if (!Array.isArray(src)) return
    for (const id of src) if (typeof id === "string") dest.push(id)
  }

  for (const relay of relayResults) {
    if (!relay.ok) {
      failureCount += relay.count
      failureCounts[relay.kind] += relay.count
      continue
    }
    const { data } = relay
    pushStrings(online, data.online)
    pushStrings(offline, data.offline)
    staleCount += finiteOrZero(data.staleCount)
    failureCount += finiteOrZero(data.failureCount)
    if (isRecord(data.failureCounts)) {
      for (const kind of ["throw", "non-ok", "invalid-json", "invalid-body"] as const) {
        failureCounts[kind] += finiteOrZero(data.failureCounts[kind])
      }
    }
    resultCount += finiteOrZero(data.resultCount)
    maxActive = Math.max(maxActive, finiteOrZero(data.maxActive))
    batchCount += finiteOrZero(data.batchCount)
  }

  return {
    online,
    offline,
    staleCount,
    failureCount,
    failureCounts,
    resultCount,
    maxActive,
    batchCount,
  }
}

async function readJsonBody<T>(request: Request): Promise<{ ok: true; body: T } | { ok: false; response: Response }> {
  try {
    return { ok: true, body: await request.json() as T }
  } catch {
    return { ok: false, response: Response.json({ error: "invalid json" }, { status: 400 }) }
  }
}

function parseRelayHop(value: unknown, minHop = 0): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= minHop && value <= MAX_RELAY_HOPS
    ? value
    : null
}

export async function handleScopeRoomFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
): Promise<Response | null> {
  if (request.method !== "POST") return null

  if (url.pathname === "/room/online-users") {
    const now = Date.now()
    const hydrated = await hydrateScopeRoomOr503(context, url.pathname)
    if (!hydrated.ok) return hydrated.response
    const { room } = hydrated
    const onlinePruned = pruneStale(room, room.onlineUsers, now)
    if (onlinePruned.length > 0) {
      await flushScopeRoom(context, room, markScopeRoomDirty(room, { online: true }))
    }
    return Response.json({ ok: true, onlineUserIds: [...room.onlineUsers.keys()] })
  }

  if (url.pathname === "/room/focus") {
    const parsed = await readJsonBody<{
      userId?: unknown
      active?: unknown
      includeSnapshot?: unknown
      markOnline?: unknown
      removeOnline?: unknown
    }>(request)
    if (!parsed.ok) return parsed.response
    const { body } = parsed
    if (!isValidCommunityUserTarget(body.userId) || typeof body.active !== "boolean") {
      return Response.json({ error: "invalid focus payload" }, { status: 400 })
    }
    const now = Date.now()
    const hydrated = await hydrateScopeRoomOr503(context, url.pathname)
    if (!hydrated.ok) return hydrated.response
    const { room } = hydrated
    pruneStale(room, room.activeViewers, now)
    let onlineChanged = pruneStale(room, room.onlineUsers, now).length > 0
    let becameOnline = false
    if (body.active) {
      touchRoomEntry(room, room.activeViewers, body.userId, now)
      if (body.markOnline === true) {
        becameOnline = !room.onlineUsers.has(body.userId)
        touchRoomEntry(room, room.onlineUsers, body.userId, now)
        onlineChanged = true
      }
    } else {
      room.activeViewers.delete(body.userId)
      if (body.removeOnline === true && room.onlineUsers.delete(body.userId)) {
        onlineChanged = true
      }
    }
    await flushScopeRoom(
      context,
      room,
      markScopeRoomDirty(room, { viewers: true, online: onlineChanged }),
    )
    if (becameOnline && room.activeViewers.size > 0) {
      const recipients = [...room.activeViewers.keys()].filter((id) => id !== body.userId)
      if (recipients.length > 0) {
        await fanOutToRecipientsWithRelay(context, recipients, {
          type: WS_EVENTS.PRESENCE_UPDATE,
          userId: body.userId,
          online: true,
        })
      }
    }
    if (body.includeSnapshot !== true) {
      return Response.json({ ok: true })
    }
    const onlineUserIds = [...room.onlineUsers.keys()].filter((id) => id !== body.userId)
    return Response.json({ ok: true, onlineUserIds })
  }

  if (url.pathname === "/room/presence-change") {
    const parsed = await readJsonBody<{ userId?: unknown; userIds?: unknown; online?: unknown }>(request)
    if (!parsed.ok) return parsed.response
    const { body } = parsed
    const uniqueUserIds = parsePresenceUserIds(body)
    if (!uniqueUserIds || typeof body.online !== "boolean") {
      return Response.json({ error: "invalid presence payload" }, { status: 400 })
    }
    const now = Date.now()
    const hydrated = await hydrateScopeRoomOr503(context, url.pathname)
    if (!hydrated.ok) return hydrated.response
    const { room } = hydrated
    const viewersPruned = pruneStale(room, room.activeViewers, now).length > 0
    pruneStale(room, room.onlineUsers, now)
    for (const uid of uniqueUserIds) {
      if (body.online) touchRoomEntry(room, room.onlineUsers, uid, now)
      else room.onlineUsers.delete(uid)
    }
    await flushScopeRoom(
      context,
      room,
      markScopeRoomDirty(room, { online: true, viewers: viewersPruned }),
    )
    const notified = room.activeViewers.size > 0
      ? await broadcastRoomPresenceUpdates(context, [...room.activeViewers.keys()], uniqueUserIds, body.online)
      : 0
    return Response.json({ ok: true, notified })
  }

  if (url.pathname === "/room/presence-renew") {
    const parsed = await readJsonBody<{ userId?: unknown; userIds?: unknown }>(request)
    if (!parsed.ok) return parsed.response
    const uniqueUserIds = parsePresenceUserIds(parsed.body)
    if (!uniqueUserIds) {
      return Response.json({ error: "invalid presence renew payload" }, { status: 400 })
    }
    const now = Date.now()
    const hydrated = await hydrateScopeRoomOr503(context, url.pathname)
    if (!hydrated.ok) return hydrated.response
    const { room } = hydrated
    const viewersPruned = pruneStale(room, room.activeViewers, now).length > 0
    pruneStale(room, room.onlineUsers, now)
    const becameOnlineIds: string[] = []
    for (const uid of uniqueUserIds) {
      if (!room.onlineUsers.has(uid)) becameOnlineIds.push(uid)
      touchRoomEntry(room, room.onlineUsers, uid, now)
    }
    await flushScopeRoom(
      context,
      room,
      markScopeRoomDirty(room, { online: true, viewers: viewersPruned }),
    )
    if (becameOnlineIds.length > 0 && room.activeViewers.size > 0) {
      await broadcastRoomPresenceUpdates(context, [...room.activeViewers.keys()], becameOnlineIds, true)
    }
    return Response.json({ ok: true })
  }

  if (url.pathname === "/room/server-broadcast") {
    const parsed = await readJsonBody<{ userId?: unknown; event?: unknown }>(request)
    if (!parsed.ok) return parsed.response
    const { body } = parsed
    if (!isValidCommunityUserTarget(body.userId)) {
      return Response.json({ error: "invalid server broadcast payload" }, { status: 400 })
    }
    const normalized = validateCommunityWsEvent(body.event)
    if (!normalized.ok) {
      return Response.json({ error: "invalid server broadcast event" }, { status: 400 })
    }
    const now = Date.now()
    const hydrated = await hydrateScopeRoomOr503(context, url.pathname)
    if (!hydrated.ok) return hydrated.response
    const { room } = hydrated
    const viewersPruned = pruneStale(room, room.activeViewers, now).length > 0
    if (viewersPruned) {
      await flushScopeRoom(context, room, markScopeRoomDirty(room, { viewers: true }))
    }
    const recipients = [...room.activeViewers.keys()].filter((id) => id !== body.userId)
    const notified = await fanOutToRecipientsWithRelay(context, recipients, normalized.event)
    return Response.json({ ok: true, notified })
  }

  if (url.pathname === "/room/typing") {
    const parsed = await readJsonBody<{ senderUserId?: unknown; event?: unknown }>(request)
    if (!parsed.ok) return parsed.response
    const { body } = parsed
    if (!isValidCommunityUserTarget(body.senderUserId)) {
      return Response.json({ error: "invalid typing payload" }, { status: 400 })
    }
    const normalized = validateCommunityWsEvent(body.event)
    if (!normalized.ok || (normalized.event.type !== WS_EVENTS.TYPING_START && normalized.event.type !== WS_EVENTS.TYPING_STOP)) {
      return Response.json({ error: "invalid typing event" }, { status: 400 })
    }
    const now = Date.now()
    const hydrated = await hydrateScopeRoomOr503(context, url.pathname)
    if (!hydrated.ok) return hydrated.response
    const { room } = hydrated
    if (pruneStale(room, room.activeViewers, now).length > 0) {
      await flushScopeRoom(context, room, markScopeRoomDirty(room, { viewers: true }))
    }
    const recipients = [...room.activeViewers.keys()].filter((id) => id !== body.senderUserId)
    const notified = await fanOutToRecipientsWithRelay(context, recipients, normalized.event)
    return Response.json({ ok: true, notified })
  }

  if (url.pathname === "/room/relay-broadcast") {
    const parsed = await readJsonBody<{ recipients?: unknown; payload?: unknown; hop?: unknown }>(request)
    if (!parsed.ok) return parsed.response
    const { body } = parsed
    if (!Array.isArray(body.recipients) || !body.recipients.every((id) => isValidCommunityUserTarget(id))) {
      return Response.json({ error: "invalid relay recipients" }, { status: 400 })
    }
    const hop = parseRelayHop(body.hop)
    if (hop === null) {
      return Response.json({ error: "invalid relay hop" }, { status: 400 })
    }
    const normalized = validateCommunityWsEvent(body.payload)
    if (!normalized.ok) {
      return Response.json({ error: "invalid relay payload" }, { status: 400 })
    }
    const notified = await fanOutToRecipientsWithRelay(context, body.recipients, normalized.event, hop)
    return Response.json({ ok: true, notified })
  }

  if (url.pathname === "/room/relay-presence-check") {
    const parsed = await readJsonBody<{ userIds?: unknown; hop?: unknown }>(request)
    if (!parsed.ok) return parsed.response
    const { body } = parsed
    if (!Array.isArray(body.userIds) || !body.userIds.every((id) => isValidCommunityUserTarget(id))) {
      return Response.json({ error: "invalid relay userIds" }, { status: 400 })
    }
    const hop = parseRelayHop(body.hop)
    if (hop === null) {
      return Response.json({ error: "invalid relay hop" }, { status: 400 })
    }
    const onlineUserIds = await checkHumansOnlineWithRelay(context, body.userIds, hop)
    return Response.json({ ok: true, onlineUserIds })
  }

  if (url.pathname === "/room/relay-batch-presence") {
    const parsed = await readJsonBody<{ userIds?: unknown; hop?: unknown }>(request)
    if (!parsed.ok) return parsed.response
    const { body } = parsed
    if (
      !Array.isArray(body.userIds)
      || !body.userIds.every((id): id is string => typeof id === "string" && id.length > 0)
    ) {
      return Response.json({ error: "invalid relay userIds" }, { status: 400 })
    }
    const hop = parseRelayHop(body.hop, 1)
    if (hop === null) {
      return Response.json({ error: "invalid relay hop" }, { status: 400 })
    }
    const result = await checkBatchPresenceTargetsWithRelay(context.env, body.userIds, {
      batchSize: context.subrequestBatchSize,
      hop,
    })
    return Response.json({ ok: true, ...result })
  }

  return null
}
