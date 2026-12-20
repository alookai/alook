import { createDb, queries, withD1Retry, type Database } from "@alook/shared/db"
import { isCommunityEventCandidate, validateCommunityWsEvent, visibilityIsDmParticipant, WS_EVENTS } from "@alook/shared"
import { logCommunityBrowserEventRejected } from "../community-browser-event-ingress"
import type { UserConnectionState, WsDurableContext } from "./internal"
import { channelRoomDoName } from "./scope-room"

export function normalizeBrowserPayload(
  context: WsDurableContext,
  payload: unknown,
): { ok: true; payload: unknown } | { ok: false } {
  if (!isCommunityEventCandidate(payload)) return { ok: true, payload }
  const normalized = validateCommunityWsEvent(payload)
  if (!normalized.ok) {
    logCommunityBrowserEventRejected(context.log, "ws-do-producer", normalized)
    return { ok: false }
  }
  return { ok: true, payload: normalized.event }
}

export function createPrimaryDb(d1: D1Database): Database {
  return typeof d1.withSession === "function"
    ? createDb(d1.withSession("first-primary") as unknown as Parameters<typeof createDb>[0])
    : createDb(d1)
}

async function canCommunicateInTypingScope(
  db: Database,
  channelType: string,
  channelId: string,
  senderUserId: string,
): Promise<boolean> {
  if (!visibilityIsDmParticipant(channelType)) return true
  const peer = await queries.communityDm.getDMPeer(db, channelId, senderUserId)
  if (!peer) return false
  const batch = await queries.communityFriendship.checkFriendshipRelationsBatch(
    db,
    senderUserId,
    [peer.otherUserId],
  )
  if (batch.blockedTargetIds.has(peer.otherUserId)) return false
  return batch.acceptedTargetIds.has(peer.otherUserId)
}

async function authorizeTypingSender(
  context: WsDurableContext,
  senderUserId: string,
  channelId: string,
  options: { label: string; routePrefix: string; checkThreadParticipant: boolean },
): Promise<boolean> {
  const cached = context.channelAccessCache.getTypingWritable(senderUserId, channelId)
  if (cached) {
    if (!options.checkThreadParticipant || cached.type !== "thread") {
      return true
    }
    const db = createPrimaryDb(context.env.DB)
    return withD1Retry(
      () => queries.communityThread.isThreadParticipant(db, channelId, senderUserId),
      { route: `${options.routePrefix}-participation` },
    )
  }

  const db = createPrimaryDb(context.env.DB)
  const [membership, canWrite] = await Promise.all([
    withD1Retry(
      () => queries.communityChannel.getChannelForMember(db, channelId, senderUserId),
      { route: `${options.routePrefix}-membership` },
    ),
    withD1Retry(
      () => queries.communityChannel.canUserWriteChannel(db, channelId, senderUserId),
      { route: `${options.routePrefix}-write-permission` },
    ),
  ])
  if (!membership) {
    context.log.warn(`${options.label}: sender not a channel member`, { senderUserId, channelId })
    return false
  }
  if (!canWrite) {
    context.log.warn(`${options.label}: sender lacks channel write permission`, { senderUserId, channelId })
    return false
  }
  if (
    options.checkThreadParticipant
    && membership.type === "thread"
    && !await withD1Retry(
      () => queries.communityThread.isThreadParticipant(db, channelId, senderUserId),
      { route: `${options.routePrefix}-participation` },
    )
  ) return false
  const canCommunicate = await withD1Retry(
    () => canCommunicateInTypingScope(db, membership.type, channelId, senderUserId),
    { route: `${options.routePrefix}-communication` },
  )
  if (canCommunicate && !visibilityIsDmParticipant(membership.type)) {
    context.channelAccessCache.setTypingWritable(senderUserId, {
      id: channelId,
      serverId: membership.serverId ?? null,
      parentChannelId: "parentChannelId" in membership ? (membership.parentChannelId ?? null) : null,
      type: membership.type,
    })
  }
  return canCommunicate
}

async function serializeTypingFanOut(
  context: WsDurableContext,
  userId: string,
  channelId: string,
  type: "start" | "stop",
  operation: () => Promise<void>,
): Promise<void> {
  const key = `${channelId}\u0000${userId}`
  const previous = context.typingFanoutChains.get(key) ?? Promise.resolve()
  const delivery = previous.then(operation).catch((err) => {
    context.log.warn(`community:typing.${type} fan-out failed`, { err: String(err) })
  })
  context.typingFanoutChains.set(key, delivery)
  try {
    await delivery
  } finally {
    if (context.typingFanoutChains.get(key) === delivery) context.typingFanoutChains.delete(key)
  }
}

async function fanOutClientTyping(
  context: WsDurableContext,
  senderUserId: string,
  channelId: string,
  event: unknown,
  options: { label: string; routePrefix: string; checkThreadParticipant: boolean },
): Promise<void> {
  const normalized = normalizeBrowserPayload(context, event)
  if (!normalized.ok) return
  if (!await authorizeTypingSender(context, senderUserId, channelId, options)) return
  const roomStub = context.env.WS_DO.get(context.env.WS_DO.idFromName(channelRoomDoName(channelId)))
  await roomStub.fetch(new Request("http://internal/room/typing", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ senderUserId, event: normalized.payload }),
  })).catch(() => { })
}

const ACTIVE_TYPING_TTL_MS = 15_000
const MAX_ACTIVE_TYPING_KEYS = 500
const activeTypingByCtx = new WeakMap<DurableObjectState, Map<string, number>>()

function markActiveTyping(context: WsDurableContext, userId: string, channelId: string, now: number): void {
  let map = activeTypingByCtx.get(context.ctx)
  if (!map) {
    map = new Map()
    activeTypingByCtx.set(context.ctx, map)
  }
  const key = `${userId}\u0000${channelId}`
  map.set(key, now + ACTIVE_TYPING_TTL_MS)
  if (map.size > MAX_ACTIVE_TYPING_KEYS) {
    for (const [entryKey, expiresAt] of map) {
      if (expiresAt <= now) map.delete(entryKey)
    }
    for (const entryKey of map.keys()) {
      if (map.size <= MAX_ACTIVE_TYPING_KEYS) break
      if (entryKey !== key) map.delete(entryKey)
    }
  }
}

export function handleClientTypingStart(
  context: WsDurableContext,
  state: UserConnectionState,
  parsed: unknown,
): false | Promise<void> {
  const msg = parsed as { type: string; channelId?: unknown }
  if (msg.type !== WS_EVENTS.TYPING_START) return false
  const scopeKey = msg.channelId
  if (typeof scopeKey !== "string" || scopeKey.length === 0) return Promise.resolve()

  const now = Date.now()
  markActiveTyping(context, state.userId, scopeKey, now)
  let scopeMap = context.typingDedup.get(scopeKey)
  if (!scopeMap) {
    scopeMap = new Map()
    context.typingDedup.set(scopeKey, scopeMap)
  }
  const lastTs = scopeMap.get(state.userId) || 0
  if (now - lastTs < context.typingDedupMs) return Promise.resolve()
  scopeMap.set(state.userId, now)

  const MAX_TYPING_DEDUP_SCOPES = 200
  if (context.typingDedup.size > MAX_TYPING_DEDUP_SCOPES) {
    for (const [key, map] of context.typingDedup) {
      let allStale = true
      for (const ts of map.values()) {
        if (now - ts < context.typingDedupMs * 4) {
          allStale = false
          break
        }
      }
      if (allStale) context.typingDedup.delete(key)
    }
    for (const key of context.typingDedup.keys()) {
      if (context.typingDedup.size <= MAX_TYPING_DEDUP_SCOPES) break
      if (key !== scopeKey) context.typingDedup.delete(key)
    }
  }

  const event = {
    type: WS_EVENTS.TYPING_START,
    channelId: scopeKey,
    userId: state.userId,
    name: state.name,
    discriminator: state.discriminator,
  }

  return serializeTypingFanOut(context, state.userId, scopeKey, "start", () => (
    fanOutClientTyping(context, state.userId, scopeKey, event, {
      label: "handleClientTypingStart",
      routePrefix: "ws-do:client-typing",
      checkThreadParticipant: true,
    })
  ))
}

export function handleClientTypingStop(
  context: WsDurableContext,
  state: UserConnectionState,
  parsed: unknown,
): false | Promise<void> {
  const msg = parsed as { type: string; channelId?: unknown }
  if (msg.type !== WS_EVENTS.TYPING_STOP) return false
  const scopeKey = msg.channelId
  if (typeof scopeKey !== "string" || scopeKey.length === 0) return Promise.resolve()

  const activeMap = activeTypingByCtx.get(context.ctx)
  const activeKey = `${state.userId}\u0000${scopeKey}`
  const expiresAt = activeMap?.get(activeKey)
  activeMap?.delete(activeKey)
  if (expiresAt === undefined || expiresAt <= Date.now()) return Promise.resolve()

  // Preserve typingDedup timestamp across typing.stop so rapid start/stop
  // cycles cannot bypass the per-channel typing throttle window.
  return serializeTypingFanOut(context, state.userId, scopeKey, "stop", () => (
    fanOutClientTyping(
      context,
      state.userId,
      scopeKey,
      { type: WS_EVENTS.TYPING_STOP, channelId: scopeKey, userId: state.userId },
      {
        label: "handleClientTypingStop",
        routePrefix: "ws-do:client-typing-stop",
        checkThreadParticipant: false,
      },
    )
  ))
}
