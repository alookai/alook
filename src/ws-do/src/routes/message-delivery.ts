import {
  COMMUNITY_DELIVERY_OPERATION_ID_HEADER,
  MESSAGE_DELIVERY_BODY_MAX_BYTES,
  WS_EVENTS,
  type CommunityContract,
  type CommunityDeliveryDigest,
  type CommunityDeliveryEventPrepareResult,
  deriveCommunityDeliveryOperationId,
  finalizePreparedCommunityDeliveryEvents,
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
} from "../internal-user-broadcast"
import type { RouterContext } from "../router-context"
import { settleWithConcurrency } from "../settle-in-batches"

const targetDeliveryConcurrency = 80

type TargetResult =
  | { ok: true; outcome: "delivered" | "cancelled" }
  | { ok: false; kind: "throw" | "non-ok" | "invalid-json" | "invalid-receipt" }

type BundleItem =
  | { kind: "prepared"; sharedKey: string; result: CommunityDeliveryEventPrepareResult }
  | { kind: "raw"; event: CommunityWsEvent }

type SerializedTargetBundle = {
  digest: CommunityDeliveryDigest
  body: string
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

async function buildSerializedTargetBundle(
  items: readonly BundleItem[],
  operationId: CommunityDeliveryOperationId,
  contract: CommunityContract,
): Promise<SerializedTargetBundle | null> {
  const preparedItems: PreparedCommunityDeliveryEvent[] = []
  for (const item of items) {
    const result = item.kind === "prepared"
      ? item.result
      : prepareValidatedCommunityDeliveryEvent(item.event, contract)
    if (!result.ok) return null
    preparedItems.push(result.prepared)
  }
  const prepared = await finalizePreparedCommunityDeliveryEvents(preparedItems, contract)
  if (!prepared.ok) return null
  return {
    digest: prepared.prepared.digest,
    body: serializeInternalCommunityUserBundleBody(
      operationId,
      prepared.prepared.digest,
      prepared.prepared.bodies,
      contract,
    ),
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
  sharedBundleCache: Map<string, Promise<SerializedTargetBundle | null>>,
): Promise<TargetResult> {
  const cacheKey = sharedBundleCacheKey(items)
  let serialized: SerializedTargetBundle | null
  if (cacheKey !== null) {
    let pending = sharedBundleCache.get(cacheKey)
    if (!pending) {
      pending = buildSerializedTargetBundle(items, operationId, contract)
      sharedBundleCache.set(cacheKey, pending)
    }
    serialized = await pending
  } else {
    serialized = await buildSerializedTargetBundle(items, operationId, contract)
  }
  if (!serialized) return { ok: false, kind: "invalid-receipt" }
  try {
    const id = env.WS_DO.idFromName(`user:${userId}`)
    const response = await env.WS_DO.get(id).fetch(
      createPreparedInternalCommunityUserBundleRequest(userId, serialized.body, contract),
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
  const sharedBundleCache = new Map<string, Promise<SerializedTargetBundle | null>>()
  const startedAt = Date.now()
  const results = await settleWithConcurrency(
    entries,
    ([userId, items]) =>
      deliverTarget(env, userId, items, operationId, batch.communityContract, sharedBundleCache),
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
