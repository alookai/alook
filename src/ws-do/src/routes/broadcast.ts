import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import type { RouterContext } from "../router-context"
import {
  COMMUNITY_BULK_BODY_MAX_BYTES,
  COMMUNITY_CONTRACT_HEADER,
  isValidCommunityUserTarget,
  type CommunityContract,
} from "@alook/shared"
import {
  createInternalCommunityUserBroadcastRequest,
  createInternalUserBroadcastRequest,
} from "../internal-user-broadcast"
import { settleInBatches } from "../settle-in-batches"
import { fetchStubWithTimeout, StubFetchTimeoutError } from "../stub-fetch"
import {
  decodeCommunityTargetPathSegment,
  invalidCommunityBrowserEventResponse,
  logCommunityBrowserEventRejected,
  normalizeCommunityBrowserEvent,
  readBoundedJsonRequest,
  readCommunityBrowserEventRequest,
  type CommunityBrowserEventIngressFailure,
} from "../community-browser-event-ingress"

const maxBulkUserIds = 400
const bulkBatchSize = 40

type BulkBroadcastBody = {
  userIds: string[]
  message: Record<string, unknown> & { type: string }
  excludeUserId?: string
}

type BulkTargetResult =
  | { ok: true; sent: number }
  | { ok: false; failureKind: "throw"; err: string; timedOut: boolean }
  | { ok: false; failureKind: "non-ok" | "invalid-json" | "invalid-sent"; status: number }

type BulkFailureKind = "throw" | "non-ok" | "invalid-json" | "invalid-sent"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isBulkBroadcastBody(value: unknown): value is BulkBroadcastBody {
  if (!isRecord(value) || !Array.isArray(value.userIds)) return false
  if (value.userIds.length > maxBulkUserIds) return false
  if (value.userIds.some((userId) => typeof userId !== "string" || userId.length === 0)) return false
  if (!isRecord(value.message) || typeof value.message.type !== "string" || value.message.type.length === 0) return false
  if (
    Object.prototype.hasOwnProperty.call(value, "excludeUserId")
    && (typeof value.excludeUserId !== "string" || value.excludeUserId.length === 0)
  ) return false
  return true
}

function isStrictBulkBroadcastBody(value: unknown): value is BulkBroadcastBody {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  if (keys.some((key) => key !== "userIds" && key !== "message" && key !== "excludeUserId")) return false
  if (!Array.isArray(value.userIds) || value.userIds.length > maxBulkUserIds) return false
  if (value.userIds.some((userId) => !isValidCommunityUserTarget(userId))) return false
  if (
    Object.prototype.hasOwnProperty.call(value, "excludeUserId")
    && !isValidCommunityUserTarget(value.excludeUserId)
  ) return false
  return isRecord(value.message)
}

function strictFailure(
  reason: CommunityBrowserEventIngressFailure["reason"],
  byteCount?: number,
): CommunityBrowserEventIngressFailure {
  return { ok: false, reason, type: "unknown", ...(byteCount === undefined ? {} : { byteCount }) }
}

function invalidBulkRequest(): Response {
  return Response.json({ error: "Invalid bulk broadcast request" }, { status: 400 })
}

async function broadcastToBulkTarget(
  env: Env,
  userId: string,
  messageBody: string,
): Promise<BulkTargetResult> {
  let response: Response
  try {
    const doId = env.WS_DO.idFromName("user:" + userId)
    const stub = env.WS_DO.get(doId)
    response = await fetchStubWithTimeout(
      stub,
      (signal) => createInternalUserBroadcastRequest(userId, messageBody, undefined, false, signal),
    )
  } catch (err) {
    return {
      ok: false,
      failureKind: "throw",
      err: String(err),
      timedOut: err instanceof StubFetchTimeoutError,
    }
  }
  if (!response.ok) {
    void response.body?.cancel()?.catch(() => {})
    return { ok: false, failureKind: "non-ok", status: response.status }
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return { ok: false, failureKind: "invalid-json", status: response.status }
  }
  if (
    !isRecord(payload)
    || typeof payload.sent !== "number"
    || !Number.isFinite(payload.sent)
    || !Number.isInteger(payload.sent)
    || payload.sent < 0
  ) {
    return { ok: false, failureKind: "invalid-sent", status: response.status }
  }
  return { ok: true, sent: payload.sent }
}

async function broadcastCommunityToBulkTarget(
  env: Env,
  userId: string,
  messageBody: string,
  contract: CommunityContract,
): Promise<BulkTargetResult> {
  let response: Response
  try {
    const doId = env.WS_DO.idFromName("user:" + userId)
    const stub = env.WS_DO.get(doId)
    response = await fetchStubWithTimeout(
      stub,
      (signal) => createInternalCommunityUserBroadcastRequest(userId, messageBody, contract, signal),
    )
  } catch (err) {
    return {
      ok: false,
      failureKind: "throw",
      err: String(err),
      timedOut: err instanceof StubFetchTimeoutError,
    }
  }
  if (!response.ok) {
    void response.body?.cancel()?.catch(() => {})
    return { ok: false, failureKind: "non-ok", status: response.status }
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return { ok: false, failureKind: "invalid-json", status: response.status }
  }
  if (!isRecord(payload) || typeof payload.sent !== "number" || !Number.isInteger(payload.sent) || payload.sent < 0) {
    return { ok: false, failureKind: "invalid-sent", status: response.status }
  }
  return { ok: true, sent: payload.sent }
}

export async function handleUserBroadcast({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  const userBroadcast = url.pathname.match(/^\/broadcast\/user\/(.+)$/)
  if (!userBroadcast || request.method !== "POST") return null

  const userId = userBroadcast[1]
  const reqLog = log.child({ traceId, userId })
  reqLog.debug("broadcasting to user")

  const doId = env.WS_DO.idFromName("user:" + userId)
  const stub = env.WS_DO.get(doId)
  try {
    return await fetchStubWithTimeout(
      stub,
      (signal) => createInternalUserBroadcastRequest(userId, request.body, request.headers, true, signal),
    )
  } catch (err) {
    reqLog.warn("user_broadcast_failed", {
      err: String(err),
      timedOut: err instanceof StubFetchTimeoutError,
    })
    return new Response("broadcast failed", { status: 503 })
  }
}

export async function handleCommunityUserBroadcast({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  const match = url.pathname.match(/^\/broadcast\/community\/user\/([^/]+)$/)
  if (!match || request.method !== "POST") return null
  const target = decodeCommunityTargetPathSegment(match[1])
  if (!target.ok) {
    logCommunityBrowserEventRejected(log, "strict-single", target)
    return invalidCommunityBrowserEventResponse(target)
  }
  const event = await readCommunityBrowserEventRequest(request)
  if (!event.ok) {
    logCommunityBrowserEventRejected(log, "strict-single", event)
    return invalidCommunityBrowserEventResponse(event)
  }

  const reqLog = log.child({ traceId, userId: target.target })
  reqLog.debug("broadcasting community event to user")
  const doId = env.WS_DO.idFromName("user:" + target.target)
  const stub = env.WS_DO.get(doId)
  try {
    return await fetchStubWithTimeout(
      stub,
      (signal) => createInternalCommunityUserBroadcastRequest(target.target, event.body, event.contract, signal),
    )
  } catch (err) {
    reqLog.warn("community_user_broadcast_failed", {
      err: String(err),
      timedOut: err instanceof StubFetchTimeoutError,
    })
    return new Response("broadcast failed", { status: 503 })
  }
}

export async function handleUsersBroadcast({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  if (url.pathname !== "/broadcast/users" || request.method !== "POST") return null

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return invalidBulkRequest()
  }
  if (!isBulkBroadcastBody(body)) return invalidBulkRequest()

  const uniqueUserIds = [...new Set(body.userIds)]
  const targetUserIds = body.excludeUserId === undefined
    ? uniqueUserIds
    : uniqueUserIds.filter((userId) => userId !== body.excludeUserId)
  const reqLog = log.child({
    traceId,
    rawCount: body.userIds.length,
    uniqueCount: uniqueUserIds.length,
    targetCount: targetUserIds.length,
    excludedCount: uniqueUserIds.length - targetUserIds.length,
  })
  reqLog.debug("broadcasting to users")

  const messageBody = JSON.stringify(body.message)
  const startedAt = Date.now()
  let active = 0
  let maxActive = 0
  let successCount = 0
  let failureCount = 0
  let sent = 0
  const failureCounts: Record<BulkFailureKind, number> = {
    throw: 0,
    "non-ok": 0,
    "invalid-json": 0,
    "invalid-sent": 0,
  }

  const results = await settleInBatches(targetUserIds, async (userId) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    try {
      return await broadcastToBulkTarget(env, userId, messageBody)
    } finally {
      active -= 1
    }
  }, bulkBatchSize)

  for (const [index, result] of results.entries()) {
    const userId = targetUserIds[index]
    if (result.status === "rejected") {
      failureCount += 1
      failureCounts.throw += 1
      reqLog.warn("bulk user broadcast target failed", {
        userId,
        failureKind: "throw",
        err: String(result.reason),
      })
    } else if (!result.value.ok) {
      failureCount += 1
      failureCounts[result.value.failureKind] += 1
      if (result.value.failureKind === "throw") {
        reqLog.warn("bulk user broadcast target failed", {
          userId,
          failureKind: "throw",
          err: result.value.err,
          timedOut: result.value.timedOut,
        })
      } else {
        reqLog.warn("bulk user broadcast target failed", {
          userId,
          failureKind: result.value.failureKind,
          status: result.value.status,
        })
      }
    } else {
      successCount += 1
      sent += result.value.sent
    }
  }

  reqLog.info("bulk user broadcast complete", {
    targetCount: targetUserIds.length,
    resultCount: results.length,
    successCount,
    failureCount,
    failureCounts,
    sent,
    maxActive,
    batchSize: bulkBatchSize,
    batchCount: Math.ceil(targetUserIds.length / bulkBatchSize),
    durationMs: Date.now() - startedAt,
  })
  return Response.json({ sent })
}

export async function handleCommunityUsersBroadcast({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  if (url.pathname !== "/broadcast/community/users" || request.method !== "POST") return null
  const parsed = await readBoundedJsonRequest(request, COMMUNITY_BULK_BODY_MAX_BYTES)
  if (!parsed.ok) {
    logCommunityBrowserEventRejected(log, "strict-bulk", parsed)
    return invalidCommunityBrowserEventResponse(parsed)
  }
  if (!isRecord(parsed.value)) {
    const failure = strictFailure("non-object", parsed.byteCount)
    logCommunityBrowserEventRejected(log, "strict-bulk", failure)
    return invalidCommunityBrowserEventResponse(failure)
  }
  const body = parsed.value
  if (!Array.isArray(body.userIds)) {
    const failure = strictFailure("invalid-payload", parsed.byteCount)
    logCommunityBrowserEventRejected(log, "strict-bulk", failure)
    return invalidCommunityBrowserEventResponse(failure)
  }
  if (body.userIds.length > maxBulkUserIds) {
    const failure = strictFailure("too-many-targets", parsed.byteCount)
    logCommunityBrowserEventRejected(log, "strict-bulk", failure, body.userIds.length)
    return invalidCommunityBrowserEventResponse(failure)
  }
  if (!isStrictBulkBroadcastBody(body)) {
    const failure = strictFailure(
      body.userIds.some((target) => !isValidCommunityUserTarget(target))
        || (Object.prototype.hasOwnProperty.call(body, "excludeUserId") && !isValidCommunityUserTarget(body.excludeUserId))
        ? "invalid-target"
        : "invalid-payload",
      parsed.byteCount,
    )
    logCommunityBrowserEventRejected(log, "strict-bulk", failure, body.userIds.length)
    return invalidCommunityBrowserEventResponse(failure)
  }
  const version = request.headers.get(COMMUNITY_CONTRACT_HEADER)
  if (version !== String(BUSINESS_SCHEMA_VERSION)) return invalidCommunityBrowserEventResponse(strictFailure("invalid-payload", parsed.byteCount))
  const event = normalizeCommunityBrowserEvent(body.message, undefined, BUSINESS_SCHEMA_VERSION)
  if (!event.ok) {
    logCommunityBrowserEventRejected(log, "strict-bulk", event, body.userIds.length)
    return invalidCommunityBrowserEventResponse(event)
  }

  const uniqueUserIds = [...new Set(body.userIds)]
  const targetUserIds = body.excludeUserId === undefined
    ? uniqueUserIds
    : uniqueUserIds.filter((userId) => userId !== body.excludeUserId)
  const reqLog = log.child({
    traceId,
    rawCount: body.userIds.length,
    uniqueCount: uniqueUserIds.length,
    targetCount: targetUserIds.length,
    excludedCount: uniqueUserIds.length - targetUserIds.length,
  })
  reqLog.debug("broadcasting community event to users")

  const startedAt = Date.now()
  let active = 0
  let maxActive = 0
  const results = await settleInBatches(
    targetUserIds,
    async (userId) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        return await broadcastCommunityToBulkTarget(env, userId, event.body, event.contract)
      } finally {
        active -= 1
      }
    },
    bulkBatchSize,
  )
  let sent = 0
  let successCount = 0
  let failureCount = 0
  const failureCounts: Record<BulkFailureKind, number> = {
    throw: 0,
    "non-ok": 0,
    "invalid-json": 0,
    "invalid-sent": 0,
  }
  for (const [index, result] of results.entries()) {
    const userId = targetUserIds[index]
    if (result.status === "rejected") {
      failureCount += 1
      failureCounts.throw += 1
      reqLog.warn("community bulk user broadcast target failed", {
        userId,
        failureKind: "throw",
        err: String(result.reason),
      })
    } else if (!result.value.ok) {
      failureCount += 1
      failureCounts[result.value.failureKind] += 1
      if (result.value.failureKind === "throw") {
        reqLog.warn("community bulk user broadcast target failed", {
          userId,
          failureKind: "throw",
          err: result.value.err,
          timedOut: result.value.timedOut,
        })
      }
    } else {
      successCount += 1
      sent += result.value.sent
    }
  }
  reqLog.info("community bulk user broadcast complete", {
    targetCount: targetUserIds.length,
    resultCount: results.length,
    successCount,
    failureCount,
    failureCounts,
    sent,
    maxActive,
    batchSize: bulkBatchSize,
    batchCount: Math.ceil(targetUserIds.length / bulkBatchSize),
    durationMs: Date.now() - startedAt,
  })
  return Response.json({ sent })
}

export async function handleCommunityDeliveriesBroadcast({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  if (url.pathname !== "/broadcast/community/deliveries" || request.method !== "POST") return null
  const parsed = await readBoundedJsonRequest(request, COMMUNITY_BULK_BODY_MAX_BYTES)
  if (!parsed.ok) {
    logCommunityBrowserEventRejected(log, "strict-bulk", parsed)
    return invalidCommunityBrowserEventResponse(parsed)
  }
  if (!isRecord(parsed.value)) {
    const failure = strictFailure("non-object", parsed.byteCount)
    logCommunityBrowserEventRejected(log, "strict-bulk", failure)
    return invalidCommunityBrowserEventResponse(failure)
  }
  const body = parsed.value
  const keys = Object.keys(body)
  if (keys.some((key) => key !== "deliveries") || !Array.isArray(body.deliveries)) {
    const failure = strictFailure("invalid-payload", parsed.byteCount)
    logCommunityBrowserEventRejected(log, "strict-bulk", failure)
    return invalidCommunityBrowserEventResponse(failure)
  }
  if (body.deliveries.length > maxBulkUserIds) {
    const failure = strictFailure("too-many-targets", parsed.byteCount)
    logCommunityBrowserEventRejected(log, "strict-bulk", failure, body.deliveries.length)
    return invalidCommunityBrowserEventResponse(failure)
  }
  const version = request.headers.get(COMMUNITY_CONTRACT_HEADER)
  if (version !== String(BUSINESS_SCHEMA_VERSION)) {
    return invalidCommunityBrowserEventResponse(strictFailure("invalid-payload", parsed.byteCount))
  }

  const normalizedDeliveries: Array<{ userId: string; body: string; contract: CommunityContract }> = []
  for (const item of body.deliveries) {
    if (!isRecord(item)) {
      const failure = strictFailure("invalid-payload", parsed.byteCount)
      logCommunityBrowserEventRejected(log, "strict-bulk", failure, body.deliveries.length)
      return invalidCommunityBrowserEventResponse(failure)
    }
    const itemKeys = Object.keys(item)
    if (itemKeys.some((key) => key !== "userId" && key !== "event")) {
      const failure = strictFailure("invalid-payload", parsed.byteCount)
      logCommunityBrowserEventRejected(log, "strict-bulk", failure, body.deliveries.length)
      return invalidCommunityBrowserEventResponse(failure)
    }
    if (!isValidCommunityUserTarget(item.userId)) {
      const failure = strictFailure("invalid-target", parsed.byteCount)
      logCommunityBrowserEventRejected(log, "strict-bulk", failure, body.deliveries.length)
      return invalidCommunityBrowserEventResponse(failure)
    }
    const event = normalizeCommunityBrowserEvent(item.event, undefined, BUSINESS_SCHEMA_VERSION)
    if (!event.ok) {
      logCommunityBrowserEventRejected(log, "strict-bulk", event, body.deliveries.length)
      return invalidCommunityBrowserEventResponse(event)
    }
    normalizedDeliveries.push({
      userId: item.userId,
      body: event.body,
      contract: event.contract,
    })
  }

  const reqLog = log.child({ traceId, targetCount: normalizedDeliveries.length })
  const startedAt = Date.now()
  let active = 0
  let maxActive = 0
  const results = await settleInBatches(
    normalizedDeliveries,
    async (delivery) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        return await broadcastCommunityToBulkTarget(env, delivery.userId, delivery.body, delivery.contract)
      } finally {
        active -= 1
      }
    },
    bulkBatchSize,
  )
  let sent = 0
  let successCount = 0
  let failureCount = 0
  const failureCounts: Record<BulkFailureKind, number> = {
    throw: 0,
    "non-ok": 0,
    "invalid-json": 0,
    "invalid-sent": 0,
  }
  for (const [index, result] of results.entries()) {
    const userId = normalizedDeliveries[index]?.userId
    if (result.status === "rejected") {
      failureCount += 1
      failureCounts.throw += 1
      reqLog.warn("community bulk deliveries broadcast target failed", {
        userId,
        failureKind: "throw",
        err: String(result.reason),
      })
    } else if (!result.value.ok) {
      failureCount += 1
      failureCounts[result.value.failureKind] += 1
      if (result.value.failureKind === "throw") {
        reqLog.warn("community bulk deliveries broadcast target failed", {
          userId,
          failureKind: "throw",
          err: result.value.err,
          timedOut: result.value.timedOut,
        })
      }
    } else {
      successCount += 1
      sent += result.value.sent
    }
  }
  reqLog.info("community bulk deliveries broadcast complete", {
    targetCount: normalizedDeliveries.length,
    resultCount: results.length,
    successCount,
    failureCount,
    failureCounts,
    sent,
    maxActive,
    batchSize: bulkBatchSize,
    batchCount: Math.ceil(normalizedDeliveries.length / bulkBatchSize),
    durationMs: Date.now() - startedAt,
  })
  return Response.json({ sent })
}
