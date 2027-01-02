import { Buffer } from "node:buffer"
import { createHash, type Hash } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_DELIVERY_OPERATION_ID_HEADER,
  MESSAGE_DELIVERY_BODY_MAX_BYTES,
  MESSAGE_DELIVERY_MAX_EVENTS_PER_USER,
  WS_EVENTS,
  type CommunityContract,
  type CommunityDeliveryDigest,
  type CommunityDeliveryEventPrepareResult,
  deriveCommunityDeliveryOperationId,
  isCommunityDeliveryOperationId,
  parseMessageDeliveryBatch,
  prepareValidatedCommunityDeliveryEvent,
  type CommunityDeliveryOperationId,
  type CommunityWsEvent,
  type PreparedCommunityDeliveryEvent,
} from "@alook/shared"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import {
  createPreparedInternalCommunityUserBundleRequest,
  serializeInternalCommunityUserBundleBody,
  signInternalBundleTrustHeader,
} from "../internal-user-broadcast"
import type { RouterContext } from "../router-context"
import { settleWithConcurrency } from "../settle-in-batches"

const targetDeliveryConcurrency = 80
const FAST_DELIVERY_NON_CONTROL_TYPES = new Set<string>([
  WS_EVENTS.MESSAGE_CREATE,
  WS_EVENTS.UNREAD_BUMP,
  WS_EVENTS.MENTION_CREATE,
  WS_EVENTS.CHILD_CHANNEL_UPDATE,
])

type TargetResult =
  | { ok: true; outcome: "delivered" | "cancelled" }
  | { ok: false; kind: "throw" | "non-ok" | "invalid-json" | "invalid-receipt" }

type BundleItem =
  | { kind: "prepared"; sharedKey: string; result: CommunityDeliveryEventPrepareResult }
  | { kind: "raw"; event: CommunityWsEvent }

type SerializedTargetBundle = {
  digest: CommunityDeliveryDigest
  body: string
  eventCount: number
  hasControlOrTask: boolean
}

function addBundleItem(
  bundles: Map<string, BundleItem[]>,
  userId: string,
  item: BundleItem,
): void {
  const items = bundles.get(userId) ?? []
  items.push(item)
  bundles.set(userId, items)
}

function addEvent(
  bundles: Map<string, BundleItem[]>,
  userId: string,
  event: CommunityWsEvent,
): void {
  addBundleItem(bundles, userId, { kind: "raw", event })
}

function computeBundleDigestWithPrefixCache(
  items: readonly BundleItem[],
  preparedItems: readonly PreparedCommunityDeliveryEvent[],
  prefixHashes: Map<string, Hash>,
): CommunityDeliveryDigest {
  const lenBuf = Buffer.allocUnsafe(4)
  const feed = (h: Hash, bytes: Uint8Array) => {
    lenBuf.writeUInt32BE(bytes.byteLength, 0)
    h.update(lenBuf).update(bytes)
  }
  const firstItem = items[0]
  let hash: Hash
  let startIndex = 0
  if (firstItem?.kind === "prepared") {
    let prefix = prefixHashes.get(firstItem.sharedKey)
    if (!prefix) {
      prefix = createHash("sha256")
      feed(prefix, preparedItems[0]!.bodyBytes)
      prefixHashes.set(firstItem.sharedKey, prefix)
    }
    hash = prefix.copy()
    startIndex = 1
  } else {
    hash = createHash("sha256")
  }
  for (let i = startIndex; i < preparedItems.length; i += 1) feed(hash, preparedItems[i]!.bodyBytes)
  return hash.digest("hex")
}

function buildSerializedTargetBundle(
  items: readonly BundleItem[],
  operationId: CommunityDeliveryOperationId,
  contract: CommunityContract,
  prefixHashes: Map<string, Hash>,
): SerializedTargetBundle | null {
  if (
    contract !== BUSINESS_SCHEMA_VERSION
    || items.length < 1
    || items.length > MESSAGE_DELIVERY_MAX_EVENTS_PER_USER
  ) {
    return null
  }
  const preparedItems: PreparedCommunityDeliveryEvent[] = []
  const bodies: string[] = []
  let hasControlOrTask = false
  for (const item of items) {
    const result = item.kind === "prepared"
      ? item.result
      : prepareValidatedCommunityDeliveryEvent(item.event, contract)
    if (!result.ok || result.prepared.contract !== contract) return null
    preparedItems.push(result.prepared)
    bodies.push(result.prepared.body)
    if (!FAST_DELIVERY_NON_CONTROL_TYPES.has(result.prepared.event.type)) {
      hasControlOrTask = true
    }
  }
  const digest = computeBundleDigestWithPrefixCache(items, preparedItems, prefixHashes)
  return {
    digest,
    body: serializeInternalCommunityUserBundleBody(operationId, digest, bodies, contract),
    eventCount: preparedItems.length,
    hasControlOrTask,
  }
}

function sharedBundleCacheKey(items: readonly BundleItem[]): string | null {
  let key = ""
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    if (item.kind !== "prepared") return null
    key = i === 0 ? item.sharedKey : `${key}|${item.sharedKey}`
  }
  return key
}

async function deliverTarget(
  env: Env,
  userId: string,
  items: readonly BundleItem[],
  operationId: CommunityDeliveryOperationId,
  contract: CommunityContract,
  sharedBundleCache: Map<string, SerializedTargetBundle | null>,
  prefixHashes: Map<string, Hash>,
): Promise<TargetResult> {
  const cacheKey = sharedBundleCacheKey(items)
  let serialized: SerializedTargetBundle | null
  if (cacheKey !== null) {
    if (sharedBundleCache.has(cacheKey)) {
      serialized = sharedBundleCache.get(cacheKey)!
    } else {
      serialized = buildSerializedTargetBundle(items, operationId, contract, prefixHashes)
      sharedBundleCache.set(cacheKey, serialized)
    }
  } else {
    serialized = buildSerializedTargetBundle(items, operationId, contract, prefixHashes)
  }
  if (!serialized) return { ok: false, kind: "invalid-receipt" }
  const trustHeader = signInternalBundleTrustHeader(env.ALOOK_INTERNAL_TOKEN, userId, contract, {
    operationId,
    operationDigest: serialized.digest,
    eventCount: serialized.eventCount,
    hasControlOrTask: serialized.hasControlOrTask,
  })
  try {
    const id = env.WS_DO.idFromName(`user:${userId}`)
    const response = await env.WS_DO.get(id).fetch(
      createPreparedInternalCommunityUserBundleRequest(userId, serialized.body, contract, trustHeader),
    )
    if (!response.ok) return { ok: false, kind: "non-ok" }
    let receipt: unknown
    try {
      receipt = await response.json()
    } catch {
      return { ok: false, kind: "invalid-json" }
    }
    const r = (typeof receipt === "object" && receipt !== null && !Array.isArray(receipt))
      ? receipt as Record<string, unknown>
      : null
    if (!r) return { ok: false, kind: "invalid-receipt" }
    if (
      response.status === 200
      && r.status === "cancelled"
      && r.reason === "access-revoked"
      && r.targetUserId === userId
      && r.operationId === operationId
      && r.operationDigest === serialized.digest
      && r.eventCount === items.length
    ) {
      return { ok: true, outcome: "cancelled" }
    }
    if (
      r.status !== "complete"
      || r.operationId !== operationId
      || r.operationDigest !== serialized.digest
      || r.eventCount !== items.length
      || (typeof r.failed === "number" && r.failed > 0)
    ) {
      return { ok: false, kind: "invalid-receipt" }
    }
    return { ok: true, outcome: "delivered" }
  } catch {
    return { ok: false, kind: "throw" }
  }
}

export async function handleMessageDelivery(
  { request, env, url, traceId, log }: RouterContext,
): Promise<Response | null> {
  if (url.pathname !== "/broadcast/community/message-delivery" || request.method !== "POST") {
    return null
  }
  const parsedBody = await readBoundedJsonRequest(request, MESSAGE_DELIVERY_BODY_MAX_BYTES)
  if (!parsedBody.ok) {
    return Response.json({ error: "invalid message delivery", reason: parsedBody.reason }, { status: 400 })
  }
  const parsed = parseMessageDeliveryBatch(parsedBody.value, {
    knownByteLength: parsedBody.byteCount,
  })
  if (!parsed.ok) {
    const status = parsed.reason === "invalid-contract" ? 503 : 400
    return Response.json({ error: "invalid message delivery", reason: parsed.reason }, { status })
  }
  const batch = parsed.batch
  let derivedOperationId: CommunityDeliveryOperationId
  try {
    derivedOperationId = await deriveCommunityDeliveryOperationId(batch.messageId)
  } catch {
    return Response.json({ error: "invalid message delivery", reason: "invalid-message-id" }, { status: 400 })
  }
  const headerOperationId = request.headers.get(COMMUNITY_DELIVERY_OPERATION_ID_HEADER)?.trim()
  if (
    !isCommunityDeliveryOperationId(headerOperationId)
    || headerOperationId !== derivedOperationId
  ) {
    return Response.json({ error: "invalid message delivery", reason: "operation-id-mismatch" }, { status: 400 })
  }
  const operationId = headerOperationId
  const bundles = new Map<string, BundleItem[]>()

  if (batch.contentUserIds.length > 0) {
    const authorId = batch.messageEvent.message.authorId
    const hasRelatedNonce = Boolean(batch.messageEvent.relatedMessages?.some((m) => m.clientNonce !== null))
    const baseEvent = hasRelatedNonce
      ? {
          ...batch.messageEvent,
          relatedMessages: batch.messageEvent.relatedMessages!.map((m) => ({ ...m, clientNonce: null })),
        }
      : batch.messageEvent
    const hasMessageNonce = baseEvent.message.clientNonce !== null
    let authorItem: BundleItem | null = null
    let redactedItem: BundleItem | null = null
    const prepare = (sharedKey: string, event: CommunityWsEvent): BundleItem => ({
      kind: "prepared",
      sharedKey,
      result: prepareValidatedCommunityDeliveryEvent(event, batch.communityContract),
    })
    for (const userId of batch.contentUserIds) {
      if (!hasMessageNonce || userId === authorId) {
        authorItem ??= prepare("a", baseEvent)
        addBundleItem(bundles, userId, authorItem)
      } else {
        redactedItem ??= prepare("r", {
          ...baseEvent,
          message: { ...baseEvent.message, clientNonce: null },
        })
        addBundleItem(bundles, userId, redactedItem)
      }
    }
  }
  const unreadServerFields = batch.messageEvent.serverId
    ? {
        serverId: batch.messageEvent.serverId,
        railChannelId: batch.messageEvent.parentChannelId ?? batch.messageEvent.channelId,
      }
    : null
  const addUnreadBump = (userId: string, isMention: boolean, passive?: true) => {
    addEvent(bundles, userId, {
      type: WS_EVENTS.UNREAD_BUMP,
      userId,
      channelId: batch.messageEvent.channelId,
      ...(unreadServerFields ?? {}),
      isMention,
      ...(passive ? { passive } : {}),
    })
  }
  for (const userId of batch.unreadPlainUserIds) addUnreadBump(userId, false)
  for (const userId of batch.unreadMentionUserIds) addUnreadBump(userId, true)
  for (const userId of batch.unreadPassiveUserIds ?? []) addUnreadBump(userId, false, true)
  const unreadMentionUsers = new Set(batch.unreadMentionUserIds)
  for (const userId of batch.mentionUserIds) {
    if (!unreadMentionUsers.has(userId)) addUnreadBump(userId, true)
    addEvent(bundles, userId, {
      type: WS_EVENTS.MENTION_CREATE,
      userId,
      messageId: batch.messageId,
      channelId: batch.messageEvent.channelId,
      authorName: batch.messageEvent.message.authorName,
    })
  }
  if (batch.joinedParticipantUserIds && batch.rosterRefreshUserId && (batch.messageEvent.serverId || batch.messageEvent.parentChannelId)) {
    const joined = new Set(batch.joinedParticipantUserIds)
    let preparedRosterRefreshItem: BundleItem | null = null
    for (const userId of batch.contentUserIds) {
      if (joined.has(userId)) {
        addEvent(bundles, userId, {
          type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE, channelId: batch.messageEvent.channelId,
          serverId: batch.messageEvent.serverId ?? null, userId,
          relation: "notify", present: true,
        })
      } else {
        preparedRosterRefreshItem ??= {
          kind: "prepared",
          sharedKey: "f",
          result: prepareValidatedCommunityDeliveryEvent({
            type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE, channelId: batch.messageEvent.channelId,
            serverId: batch.messageEvent.serverId ?? null, userId: batch.rosterRefreshUserId,
            relation: "notify", present: true,
          }, batch.communityContract),
        }
        addBundleItem(bundles, userId, preparedRosterRefreshItem)
      }
    }
  }
  if (batch.parentProjection && batch.parentProjectionUserIds && batch.parentProjectionUserIds.length > 0) {
    const preparedParentProjectionItem: BundleItem = {
      kind: "prepared",
      sharedKey: "p",
      result: prepareValidatedCommunityDeliveryEvent(batch.parentProjection, batch.communityContract),
    }
    for (const userId of batch.parentProjectionUserIds) {
      addBundleItem(bundles, userId, preparedParentProjectionItem)
    }
  }

  const entries = [...bundles.entries()]
  const sharedBundleCache = new Map<string, SerializedTargetBundle | null>()
  const prefixHashes = new Map<string, Hash>()
  const startedAt = Date.now()
  const results = await settleWithConcurrency(
    entries,
    ([userId, items]) =>
      deliverTarget(env, userId, items, operationId, batch.communityContract, sharedBundleCache, prefixHashes),
    targetDeliveryConcurrency,
  )
  const failedUserIds: string[] = []
  let deliveredCount = 0
  let cancelledCount = 0
  const failureCounts = { throw: 0, "non-ok": 0, "invalid-json": 0, "invalid-receipt": 0 }
  for (const [index, result] of results.entries()) {
    const target = entries[index]!
    if (result.status === "rejected") {
      failedUserIds.push(target[0])
      failureCounts.throw += 1
    } else if (!result.value.ok) {
      failedUserIds.push(target[0])
      failureCounts[result.value.kind] += 1
    } else if (result.value.outcome === "cancelled") {
      cancelledCount += 1
    } else {
      deliveredCount += 1
    }
  }
  const deliverySummary = {
    traceId,
    messageId: batch.messageId,
    operationId,
    targetCount: entries.length,
    deliveredCount,
    cancelledCount,
    failedCount: failedUserIds.length,
    failureCounts,
    durationMs: Date.now() - startedAt,
  }
  if (failedUserIds.length > 0) {
    log.warn("message_delivery_complete", deliverySummary)
  } else {
    log.debug("message_delivery_complete", deliverySummary)
  }
  return Response.json(
    { failedUserIds },
    { status: failedUserIds.length > 0 ? 207 : 200 },
  )
}
