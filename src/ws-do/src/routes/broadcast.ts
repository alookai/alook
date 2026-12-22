import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import type { RouterContext } from "../router-context"
import {
  COMMUNITY_BULK_BODY_MAX_BYTES,
  COMMUNITY_CONTRACT_HEADER,
  isValidCommunityUserTarget,
  type CommunityContract,
} from "@alook/shared"
import {
  chunkEncodedCommunityBodies,
  createInternalCommunityUserBatchRequest,
  createInternalCommunityUserBroadcastRequest,
  createInternalUserBroadcastRequest,
} from "../internal-user-broadcast"
import { settleWithConcurrency } from "../settle-in-batches"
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

async function sendBulkTargetRequest(
  env: Env,
  userId: string,
  createRequest: (signal: AbortSignal) => Request,
): Promise<BulkTargetResult> {
  let response: Response
  try {
    const doId = env.WS_DO.idFromName("user:" + userId)
    const stub = env.WS_DO.get(doId)
    response = await fetchStubWithTimeout(stub, createRequest)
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

async function executeBulkBroadcastFanout<T>({
  items,
  getUserId,
  send,
  reqLog,
  warnEvent,
  completeEvent,
  warnOnNonThrowFailure,
}: {
  items: readonly T[]
  getUserId: (item: T) => string
  send: (item: T) => Promise<BulkTargetResult>
  reqLog: RouterContext["log"]
  warnEvent: string
  completeEvent: string
  warnOnNonThrowFailure: boolean
}): Promise<Response> {
  const startedAt = Date.now()
  let active = 0
  let maxActive = 0
  const results = await settleWithConcurrency(
    items,
    async (item) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        return await send(item)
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
    const userId = getUserId(items[index]!)
    if (result.status === "rejected") {
      failureCount += 1
      failureCounts.throw += 1
      reqLog.warn(warnEvent, {
        userId,
        failureKind: "throw",
        err: String(result.reason),
      })
    } else if (!result.value.ok) {
      failureCount += 1
      failureCounts[result.value.failureKind] += 1
      if (result.value.failureKind === "throw") {
        reqLog.warn(warnEvent, {
          userId,
          failureKind: "throw",
          err: result.value.err,
          timedOut: result.value.timedOut,
        })
      } else if (warnOnNonThrowFailure) {
        reqLog.warn(warnEvent, {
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

  reqLog.info(completeEvent, {
    targetCount: items.length,
    resultCount: results.length,
    successCount,
    failureCount,
    failureCounts,
    sent,
    maxActive,
    batchSize: bulkBatchSize,
    batchCount: Math.ceil(items.length / bulkBatchSize),
    durationMs: Date.now() - startedAt,
  })
  return Response.json({ sent })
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

export async function handleUserRevokeSession({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  const match = url.pathname.match(/^\/user\/([^/]+)\/revoke-session$/)
  if (!match || request.method !== "POST") return null
  let userId: string
  try {
    userId = decodeURIComponent(match[1]!)
  } catch {
    return Response.json({ error: "Invalid user target" }, { status: 400 })
  }
  if (!isValidCommunityUserTarget(userId)) return Response.json({ error: "Invalid user target" }, { status: 400 })
  const parsed = await readBoundedJsonRequest(request, 4_096)
  if (!parsed.ok) {
    return Response.json({ error: "Invalid revoke-session payload" }, { status: parsed.reason === "oversized" ? 413 : 400 })
  }
  if (!isRecord(parsed.value)) return Response.json({ error: "Invalid revoke-session payload" }, { status: 400 })
  const sessionId = parsed.value.sessionId
  if (sessionId !== undefined && (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 256)) {
    return Response.json({ error: "Invalid sessionId" }, { status: 400 })
  }
  const reqLog = log.child({ traceId, userId })
  const stub = env.WS_DO.get(env.WS_DO.idFromName("user:" + userId))
  try {
    return await fetchStubWithTimeout(
      stub,
      (signal) => new Request("http://internal/revoke-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, ...(sessionId ? { sessionId } : {}) }),
        signal,
      }),
    )
  } catch (err) {
    reqLog.warn("user_revoke_session_failed", {
      err: String(err),
      timedOut: err instanceof StubFetchTimeoutError,
    })
    return new Response("revoke failed", { status: 503 })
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
  return executeBulkBroadcastFanout({
    items: targetUserIds,
    getUserId: (userId) => userId,
    send: (userId) => sendBulkTargetRequest(
      env,
      userId,
      (signal) => createInternalUserBroadcastRequest(userId, messageBody, undefined, false, signal),
    ),
    reqLog,
    warnEvent: "bulk user broadcast target failed",
    completeEvent: "bulk user broadcast complete",
    warnOnNonThrowFailure: true,
  })
}

function rejectStrictBulk(
  log: RouterContext["log"],
  failure: Parameters<typeof invalidCommunityBrowserEventResponse>[0],
  targetCount?: number,
): Response {
  logCommunityBrowserEventRejected(log, "strict-bulk", failure, targetCount)
  return invalidCommunityBrowserEventResponse(failure)
}

export async function handleCommunityUsersBroadcast({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  if (url.pathname !== "/broadcast/community/users" || request.method !== "POST") return null
  const parsed = await readBoundedJsonRequest(request, COMMUNITY_BULK_BODY_MAX_BYTES)
  if (!parsed.ok) return rejectStrictBulk(log, parsed)
  if (!isRecord(parsed.value)) return rejectStrictBulk(log, strictFailure("non-object", parsed.byteCount))
  const body = parsed.value
  if (!Array.isArray(body.userIds)) return rejectStrictBulk(log, strictFailure("invalid-payload", parsed.byteCount))
  if (body.userIds.length > maxBulkUserIds) {
    return rejectStrictBulk(log, strictFailure("too-many-targets", parsed.byteCount), body.userIds.length)
  }
  if (!isStrictBulkBroadcastBody(body)) {
    const reason =
      body.userIds.some((target) => !isValidCommunityUserTarget(target))
      || (Object.prototype.hasOwnProperty.call(body, "excludeUserId") && !isValidCommunityUserTarget(body.excludeUserId))
        ? "invalid-target"
        : "invalid-payload"
    return rejectStrictBulk(log, strictFailure(reason, parsed.byteCount), body.userIds.length)
  }
  const version = request.headers.get(COMMUNITY_CONTRACT_HEADER)
  if (version !== String(BUSINESS_SCHEMA_VERSION)) {
    return invalidCommunityBrowserEventResponse(strictFailure("invalid-payload", parsed.byteCount))
  }
  const event = normalizeCommunityBrowserEvent(body.message, undefined, BUSINESS_SCHEMA_VERSION)
  if (!event.ok) return rejectStrictBulk(log, event, body.userIds.length)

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
  return executeBulkBroadcastFanout({
    items: targetUserIds,
    getUserId: (userId) => userId,
    send: (userId) => sendBulkTargetRequest(
      env,
      userId,
      (signal) => createInternalCommunityUserBroadcastRequest(userId, event.body, event.contract, signal),
    ),
    reqLog,
    warnEvent: "community bulk user broadcast target failed",
    completeEvent: "community bulk user broadcast complete",
    warnOnNonThrowFailure: false,
  })
}

export async function handleCommunityDeliveriesBroadcast({ request, env, url, traceId, log }: RouterContext): Promise<Response | null> {
  if (url.pathname !== "/broadcast/community/deliveries" || request.method !== "POST") return null
  const parsed = await readBoundedJsonRequest(request, COMMUNITY_BULK_BODY_MAX_BYTES)
  if (!parsed.ok) return rejectStrictBulk(log, parsed)
  if (!isRecord(parsed.value)) return rejectStrictBulk(log, strictFailure("non-object", parsed.byteCount))
  const body = parsed.value
  const keys = Object.keys(body)
  if (keys.some((key) => key !== "deliveries") || !Array.isArray(body.deliveries)) {
    return rejectStrictBulk(log, strictFailure("invalid-payload", parsed.byteCount))
  }
  if (body.deliveries.length > maxBulkUserIds) {
    return rejectStrictBulk(log, strictFailure("too-many-targets", parsed.byteCount), body.deliveries.length)
  }
  const version = request.headers.get(COMMUNITY_CONTRACT_HEADER)
  if (version !== String(BUSINESS_SCHEMA_VERSION)) {
    return invalidCommunityBrowserEventResponse(strictFailure("invalid-payload", parsed.byteCount))
  }

  const normalizedDeliveries: Array<{ userId: string; body: string; contract: CommunityContract }> = []
  for (const item of body.deliveries) {
    if (!isRecord(item) || Object.keys(item).some((key) => key !== "userId" && key !== "event")) {
      return rejectStrictBulk(log, strictFailure("invalid-payload", parsed.byteCount), body.deliveries.length)
    }
    if (!isValidCommunityUserTarget(item.userId)) {
      return rejectStrictBulk(log, strictFailure("invalid-target", parsed.byteCount), body.deliveries.length)
    }
    const event = normalizeCommunityBrowserEvent(item.event, undefined, BUSINESS_SCHEMA_VERSION)
    if (!event.ok) return rejectStrictBulk(log, event, body.deliveries.length)
    normalizedDeliveries.push({
      userId: item.userId,
      body: event.body,
      contract: event.contract,
    })
  }

  const byUser = new Map<string, { userId: string; contract: CommunityContract; bodies: string[] }>()
  for (const delivery of normalizedDeliveries) {
    const existing = byUser.get(delivery.userId)
    if (existing) existing.bodies.push(delivery.body)
    else byUser.set(delivery.userId, { userId: delivery.userId, contract: delivery.contract, bodies: [delivery.body] })
  }

  const sendUserGroup = async (group: { userId: string; contract: CommunityContract; bodies: string[] }): Promise<BulkTargetResult> => {
    let sent = 0
    for (const chunk of chunkEncodedCommunityBodies(group.bodies, 128)) {
      const res = await sendBulkTargetRequest(env, group.userId, (signal) =>
        chunk.length === 1
          ? createInternalCommunityUserBroadcastRequest(group.userId, chunk[0]!, group.contract, signal)
          : createInternalCommunityUserBatchRequest(group.userId, chunk, group.contract, signal),
      )
      if (!res.ok && chunk.length > 1 && res.failureKind === "non-ok" && res.status === 426) {
        for (const bodyText of chunk) {
          const fallback = await sendBulkTargetRequest(env, group.userId, (signal) =>
            createInternalCommunityUserBroadcastRequest(group.userId, bodyText, group.contract, signal),
          )
          if (!fallback.ok) return fallback
          sent += fallback.sent
        }
        continue
      }
      if (!res.ok) return res
      sent += res.sent
    }
    return { ok: true, sent }
  }

  const userGroups = [...byUser.values()]
  const reqLog = log.child({ traceId, targetCount: userGroups.length })
  return executeBulkBroadcastFanout({
    items: userGroups,
    getUserId: (group) => group.userId,
    send: sendUserGroup,
    reqLog,
    warnEvent: "community bulk deliveries broadcast target failed",
    completeEvent: "community bulk deliveries broadcast complete",
    warnOnNonThrowFailure: false,
  })
}
