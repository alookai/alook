import {
  COMMUNITY_DELIVERY_OPERATION_ID_HEADER,
  MESSAGE_DELIVERY_BODY_MAX_BYTES,
  WS_EVENTS,
  type CommunityContract,
  type CommunityDeliveryEventPrepareResult,
  type CommunityMessageCreate,
  deriveCommunityDeliveryOperationId,
  finalizePreparedCommunityDeliveryEvents,
  hasPiiRedactionsEmbed,
  isCommunityDeliveryOperationId,
  parseMessageDeliveryBatch,
  prepareCommunityDeliveryEvent,
  stripPiiRedactionFilterMetadataFromEmbeds,
  type CommunityDeliveryOperationId,
  type CommunityWsEvent,
  type PreparedCommunityDeliveryEvent,
} from "@alook/shared"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import { isExactCommunityDeliveryReceipt, isExactCommunityDeliveryCancellation } from "../community-delivery-receipt"
import { createInternalCommunityUserBundleRequest } from "../internal-user-broadcast"
import type { RouterContext } from "../router-context"
import { settleWithConcurrency } from "../settle-in-batches"

const targetDeliveryConcurrency = 80

type TargetResult =
  | { ok: true; outcome: "delivered" | "cancelled" }
  | { ok: false; kind: "throw" | "non-ok" | "invalid-json" | "invalid-receipt" }

type BundleItem =
  | { kind: "prepared"; result: CommunityDeliveryEventPrepareResult }
  | { kind: "raw"; event: CommunityWsEvent }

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

async function deliverTarget(
  env: Env,
  userId: string,
  items: readonly BundleItem[],
  operationId: CommunityDeliveryOperationId,
  contract: CommunityContract,
): Promise<TargetResult> {
  const preparedItems: PreparedCommunityDeliveryEvent[] = []
  for (const item of items) {
    const result = item.kind === "prepared"
      ? item.result
      : prepareCommunityDeliveryEvent(item.event, contract)
    if (!result.ok) return { ok: false, kind: "invalid-receipt" }
    preparedItems.push(result.prepared)
  }
  const prepared = await finalizePreparedCommunityDeliveryEvents(preparedItems, contract)
  if (!prepared.ok) return { ok: false, kind: "invalid-receipt" }
  try {
    const id = env.WS_DO.idFromName(`user:${userId}`)
    const response = await env.WS_DO.get(id).fetch(
      createInternalCommunityUserBundleRequest(
        userId,
        operationId,
        prepared.prepared.digest,
        prepared.prepared.envelopes,
        contract,
        prepared.prepared.bodies,
      ),
    )
    if (!response.ok) return { ok: false, kind: "non-ok" }
    let receipt: unknown
    try {
      receipt = await response.json()
    } catch {
      return { ok: false, kind: "invalid-json" }
    }
    if (response.status === 200 && isExactCommunityDeliveryCancellation(receipt, {
      targetUserId: userId, operationId, operationDigest: prepared.prepared.digest, eventCount: items.length,
    })) return { ok: true, outcome: "cancelled" }
    if (!isExactCommunityDeliveryReceipt(receipt, {
      operationId,
      operationDigest: prepared.prepared.digest,
      eventCount: items.length,
    })) {
      return { ok: false, kind: "invalid-receipt" }
    }
    return { ok: true, outcome: "delivered" }
  } catch {
    return { ok: false, kind: "throw" }
  }
}

function messageEventHasPiiRedactions(event: CommunityMessageCreate): boolean {
  if (hasPiiRedactionsEmbed(event.message.embeds)) return true
  if (event.relatedMessages?.some((related) => hasPiiRedactionsEmbed(related.embeds))) return true
  return false
}

function scopeMessageEventPiiForRecipient(
  event: CommunityMessageCreate,
  recipientUserId: string | null,
  ownerByAuthorId: ReadonlyMap<string, string>,
): CommunityMessageCreate {
  const canView = (authorId: string): boolean =>
    recipientUserId !== null && ownerByAuthorId.get(authorId) === recipientUserId

  let nextMessage = event.message
  if (hasPiiRedactionsEmbed(event.message.embeds) && !canView(event.message.authorId)) {
    nextMessage = {
      ...event.message,
      embeds: stripPiiRedactionFilterMetadataFromEmbeds(event.message.embeds),
    }
  }

  let nextRelated = event.relatedMessages
  if (event.relatedMessages?.some((related) => hasPiiRedactionsEmbed(related.embeds) && !canView(related.authorId))) {
    nextRelated = event.relatedMessages.map((related) => (
      hasPiiRedactionsEmbed(related.embeds) && !canView(related.authorId)
        ? { ...related, embeds: stripPiiRedactionFilterMetadataFromEmbeds(related.embeds) }
        : related
    ))
  }

  if (nextMessage === event.message && nextRelated === event.relatedMessages) {
    return event
  }
  return {
    ...event,
    message: nextMessage,
    ...(nextRelated !== undefined ? { relatedMessages: nextRelated } : {}),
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
  const parsed = parseMessageDeliveryBatch(parsedBody.value)
  if (!parsed.ok) {
    return Response.json({ error: "invalid message delivery", reason: parsed.reason }, { status: 400 })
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
    if (!messageEventHasPiiRedactions(batch.messageEvent)) {
      const preparedMessageItem: BundleItem = {
        kind: "prepared",
        result: prepareCommunityDeliveryEvent(batch.messageEvent, batch.communityContract),
      }
      for (const userId of batch.contentUserIds) addBundleItem(bundles, userId, preparedMessageItem)
    } else {
      const ownerByAuthorId = new Map<string, string>()
      for (const profile of batch.messageEvent.profiles) {
        if (profile.ownerUserId) ownerByAuthorId.set(profile.id, profile.ownerUserId)
      }
      const privilegedOwnerIds = new Set<string>()
      if (hasPiiRedactionsEmbed(batch.messageEvent.message.embeds)) {
        const ownerId = ownerByAuthorId.get(batch.messageEvent.message.authorId)
        if (ownerId) privilegedOwnerIds.add(ownerId)
      }
      for (const related of batch.messageEvent.relatedMessages ?? []) {
        if (hasPiiRedactionsEmbed(related.embeds)) {
          const ownerId = ownerByAuthorId.get(related.authorId)
          if (ownerId) privilegedOwnerIds.add(ownerId)
        }
      }
      let strippedMessageItem: BundleItem | null = null
      for (const userId of batch.contentUserIds) {
        if (privilegedOwnerIds.has(userId)) {
          const ownerEvent = scopeMessageEventPiiForRecipient(batch.messageEvent, userId, ownerByAuthorId)
          addBundleItem(bundles, userId, {
            kind: "prepared",
            result: prepareCommunityDeliveryEvent(ownerEvent, batch.communityContract),
          })
        } else {
          strippedMessageItem ??= {
            kind: "prepared",
            result: prepareCommunityDeliveryEvent(
              scopeMessageEventPiiForRecipient(batch.messageEvent, null, ownerByAuthorId),
              batch.communityContract,
            ),
          }
          addBundleItem(bundles, userId, strippedMessageItem)
        }
      }
    }
  }
  for (const userId of batch.unreadPlainUserIds) {
    addEvent(bundles, userId, {
      type: WS_EVENTS.UNREAD_BUMP,
      userId,
      channelId: batch.messageEvent.channelId,
      ...(batch.messageEvent.serverId ? { serverId: batch.messageEvent.serverId } : {}),
      ...(batch.messageEvent.serverId
        ? { railChannelId: batch.messageEvent.parentChannelId ?? batch.messageEvent.channelId }
        : {}),
      isMention: false,
    })
  }
  for (const userId of batch.unreadMentionUserIds) {
    addEvent(bundles, userId, {
      type: WS_EVENTS.UNREAD_BUMP,
      userId,
      channelId: batch.messageEvent.channelId,
      ...(batch.messageEvent.serverId ? { serverId: batch.messageEvent.serverId } : {}),
      ...(batch.messageEvent.serverId
        ? { railChannelId: batch.messageEvent.parentChannelId ?? batch.messageEvent.channelId }
        : {}),
      isMention: true,
    })
  }
  for (const userId of batch.unreadPassiveUserIds ?? []) {
    addEvent(bundles, userId, {
      type: WS_EVENTS.UNREAD_BUMP,
      userId,
      channelId: batch.messageEvent.channelId,
      ...(batch.messageEvent.serverId ? { serverId: batch.messageEvent.serverId } : {}),
      ...(batch.messageEvent.serverId
        ? { railChannelId: batch.messageEvent.parentChannelId ?? batch.messageEvent.channelId }
        : {}),
      isMention: false,
      passive: true,
    })
  }
  const unreadMentionUsers = new Set(batch.unreadMentionUserIds)
  for (const userId of batch.mentionUserIds) {
    if (!unreadMentionUsers.has(userId)) {
      addEvent(bundles, userId, {
        type: WS_EVENTS.UNREAD_BUMP,
        userId,
        channelId: batch.messageEvent.channelId,
        ...(batch.messageEvent.serverId ? { serverId: batch.messageEvent.serverId } : {}),
        ...(batch.messageEvent.serverId
          ? { railChannelId: batch.messageEvent.parentChannelId ?? batch.messageEvent.channelId }
          : {}),
        isMention: true,
      })
    }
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
          result: prepareCommunityDeliveryEvent({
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
      result: prepareCommunityDeliveryEvent(batch.parentProjection, batch.communityContract),
    }
    for (const userId of batch.parentProjectionUserIds) {
      addBundleItem(bundles, userId, preparedParentProjectionItem)
    }
  }

  const entries = [...bundles.entries()]
  const startedAt = Date.now()
  const results = await settleWithConcurrency(
    entries,
    ([userId, items]) => deliverTarget(env, userId, items, operationId, batch.communityContract),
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
