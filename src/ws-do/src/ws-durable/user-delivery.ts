import {
  BUSINESS_SCHEMA_VERSION,
  type CommunityWsEvent,
  SDK_WS_SESSION_PREFIX,
  WS_EVENTS,
  encodeCommunityBrowserEvent,
  encodeCommunityBrowserEventBatchForContract,
  isValidCommunityUserTarget,
  prepareValidatedCommunityDeliveryEvents,
} from "@alook/shared"
import { OWNER_DEVICE_WS_TYPES } from "@alook/shared/owner-auth"
import { createDb, withD1Retry } from "@alook/shared/db"
import {
  invalidCommunityBrowserEventResponse,
  logCommunityBrowserEventRejected,
  readCommunityBrowserEventBundleRequest,
  readCommunityBrowserEventRequest,
} from "../community-browser-event-ingress"
import { canDeliverCommunityContent, filterDeliverableCommunityContent } from "../community-content-access"
import { createCommunityDeliveryReceipt } from "../community-delivery-receipt"
import {
  getInternalCommunityUserTarget,
  getInternalUserTarget,
  verifyInternalBundleTrustHeader,
} from "../internal-user-broadcast"
import { safeCloseWebSocket, safeSendWebSocket, type ConnectionState, type WsDurableContext } from "./internal"
import { scheduleLiveStatusPushForTaskEvents } from "./live-status-push"
import {
  applyOwnedBotRuntimeBroadcastBatch,
  handleOwnedBotRuntimeRequest,
  projectSdkBotRuntimeUpdate,
} from "./owned-bot-runtime"
import { handleOwnerSecurityInternalFetch } from "./owner-device-pairing"
import { handleOwnerSecurityBlocksInternalFetch } from "./owner-security-blocks"
import { evictRevokedFocusForControlEvents } from "./presence-typing"
import { deactivateUserSocket, isCurrentBusinessSocket } from "./user-auth"
import { handleUserBroadcastBatch } from "./user-broadcast-batch"
import { refreshSockets } from "./user-session-refresh"

const SDK_BLOCKED_WS_EVENTS = new Set<string>([
  WS_EVENTS.BOT_AUDIT_EVENT, WS_EVENTS.BOT_PII, WS_EVENTS.BOT_RUNTIME_SNAPSHOT,
  WS_EVENTS.BOT_CONTEXT_USAGE, WS_EVENTS.BOT_TASK_UPDATE,
  WS_EVENTS.MACHINE_ACCOUNTS, WS_EVENTS.MACHINE_QUOTA_UPDATED, WS_EVENTS.MACHINE_UPDATE_STATUS,
  WS_EVENTS.RUNTIME_MODELS, WS_EVENTS.BOT_IM_STATUS, WS_EVENTS.INVITE_CREATE,
  WS_EVENTS.OWNER_SECURITY_CHANGED, WS_EVENTS.USER_FEEDBACK_REPLY,
  ...OWNER_DEVICE_WS_TYPES,
])

const USER_FETCH_REFRESH_PATHS = new Set([
  "/community-broadcast-bundle", "/community-broadcast-batch", "/community-broadcast",
  "/broadcast", "/check-user-online", "/owned-bot-runtime",
])

function hasUnverifiedTargetSocket(unverifiedSockets: ReadonlySet<WebSocket>, targetUserId: string): boolean {
  for (const ws of unverifiedSockets) {
    const state = ws.deserializeAttachment() as ConnectionState
    if (state?.type === "user" && state.authenticated && state.userId === targetUserId) return true
  }
  return false
}

function hasAuthenticatedTargetSocket(context: WsDurableContext, targetUserId: string): boolean {
  return context.ctx.getWebSockets().some((ws) => {
    const state = ws.deserializeAttachment() as ConnectionState
    return state?.type === "user" && state.authenticated && state.userId === targetUserId
  })
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function deliveryErrorResponse(
  status: 400,
  value: { operationId: string | null; code: "invalid_request" },
): Response {
  return jsonResponse({ status: "invalid", validated: false, ...value }, status)
}

function invalidateMismatchedUserSocket(
  context: WsDurableContext,
  ws: WebSocket,
  state: Extract<ConnectionState, { type: "user" }>,
  targetUserId: string | null,
  source: "broadcast" | "online-check",
): void {
  ws.serializeAttachment({ ...state, authenticated: false } as ConnectionState)
  context.log.warn("historical user websocket target mismatch", {
    source,
    targetUserId,
    authenticatedUserId: state.userId,
  })
  safeCloseWebSocket(ws, 1008, "Unauthorized")
}

async function authorizeCommunityDeliveryEvents(
  context: WsDurableContext,
  targetUserId: string,
  events: Parameters<typeof canDeliverCommunityContent>[2],
  unverifiedSockets: ReadonlySet<WebSocket>,
  options: { readonly route: string; readonly errorLog: string; readonly operationId?: string },
): Promise<boolean[] | Response> {
  for (const ev of events) context.channelAccessCache.invalidateForControlEvent(targetUserId, ev)
  await evictRevokedFocusForControlEvents(context, targetUserId, events)
  const errorBase = options.operationId !== undefined ? { operationId: options.operationId } : {}
  if (hasUnverifiedTargetSocket(unverifiedSockets, targetUserId)) {
    return jsonResponse({ ...errorBase, error: "session_check_failed" }, 503)
  }
  if (!hasAuthenticatedTargetSocket(context, targetUserId)) return events.map(() => true)
  try {
    return await withD1Retry(
      () => filterDeliverableCommunityContent(
        createDb(context.env.DB),
        targetUserId,
        events,
        context.channelAccessCache,
      ),
      { route: options.route },
    )
  } catch (error) {
    context.log.warn(options.errorLog, {
      targetUserId,
      error: String(error),
      cause: error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined,
    })
    return jsonResponse({ ...errorBase, error: "access_check_failed" }, 503)
  }
}

async function authorizeCommunityDelivery(
  context: WsDurableContext,
  targetUserId: string,
  events: Parameters<typeof canDeliverCommunityContent>[2],
  unverifiedSockets: ReadonlySet<WebSocket>,
  options: { readonly route: string; readonly errorLog: string; readonly operationId?: string },
): Promise<"deliver" | "denied" | Response> {
  const allowed = await authorizeCommunityDeliveryEvents(context, targetUserId, events, unverifiedSockets, options)
  return allowed instanceof Response ? allowed : allowed.every(Boolean) ? "deliver" : "denied"
}

function broadcast(
  context: WsDurableContext,
  message: string,
  targetUserId: string | null,
  unverifiedSockets?: ReadonlySet<WebSocket>,
): number {
  let sent = 0
  for (const ws of context.ctx.getWebSockets()) {
    if (unverifiedSockets?.has(ws)) continue
    const state = ws.deserializeAttachment() as ConnectionState
    if (!state?.authenticated) continue
    if (state.type === "user") {
      if (state.sessionId?.startsWith(SDK_WS_SESSION_PREFIX)) continue
      if (!targetUserId || state.userId !== targetUserId) {
        invalidateMismatchedUserSocket(context, ws, state, targetUserId, "broadcast")
        continue
      }
    } else if (targetUserId) {
      continue
    }
    if (safeSendWebSocket(ws, message)) {
      sent++
    }
  }
  return sent
}

function broadcastCommunityBatch(
  context: WsDurableContext,
  entries: ReadonlyArray<{
    event: CommunityWsEvent
    body: string
    skipSdk?: boolean
  }>,
  targetUserId: string,
): number {
  if (entries.length === 0) return 0
  const allTargets: WebSocket[] = []
  const nonSdkTargets: WebSocket[] = []
  const sdkTargets: WebSocket[] = []
  for (const ws of context.ctx.getWebSockets()) {
    const state = ws.deserializeAttachment() as ConnectionState
    if (state?.type !== "user" || !state.authenticated || state.userId !== targetUserId) continue
    if (!isCurrentBusinessSocket(context, ws, state)) continue
    allTargets.push(ws)
    if (state.sessionId?.startsWith(SDK_WS_SESSION_PREFIX)) {
      sdkTargets.push(ws)
    } else {
      nonSdkTargets.push(ws)
    }
  }
  if (allTargets.length === 0) return 0
  let sent = 0
  const sendToSockets = (sockets: readonly WebSocket[], body: string) => {
    for (const ws of sockets) {
      if (safeSendWebSocket(ws, body)) {
        sent += 1
      }
    }
  }
  for (const entry of entries) {
    if (SDK_BLOCKED_WS_EVENTS.has(entry.event.type)) {
      sendToSockets(nonSdkTargets, entry.body)
      continue
    }
    if (entry.event.type === WS_EVENTS.BOT_RUNTIME_UPDATE) {
      sendToSockets(nonSdkTargets, entry.body)
      if (sdkTargets.length > 0 && !entry.skipSdk) {
        const slim = encodeCommunityBrowserEvent(projectSdkBotRuntimeUpdate(entry.event))
        if (slim.ok) sendToSockets(sdkTargets, slim.body)
      }
      continue
    }
    sendToSockets(allTargets, entry.body)
  }
  return sent
}

type ValidCommunityBundle = Extract<
  Awaited<ReturnType<typeof readCommunityBrowserEventBundleRequest>>,
  { ok: true }
>

async function deliverCommunityBundle(
  context: WsDurableContext,
  bundle: ValidCommunityBundle,
  targetUserId: string,
): Promise<Response> {
  const browserSockets: WebSocket[] = []
  const sdkSockets: WebSocket[] = []
  for (const ws of context.ctx.getWebSockets()) {
    const state = ws.deserializeAttachment() as ConnectionState
    if (!state?.authenticated) continue
    if (state.type !== "user" || state.userId !== targetUserId) {
      if (state.type === "user") {
        invalidateMismatchedUserSocket(context, ws, state, targetUserId, "broadcast")
      }
      continue
    }
    if (!isCurrentBusinessSocket(context, ws, state)) continue
    if (state.sessionId?.startsWith(SDK_WS_SESSION_PREFIX)) sdkSockets.push(ws)
    else browserSockets.push(ws)
  }

  const needsSdkProjection = sdkSockets.length > 0 && bundle.prepared.events.some(
    (event) => SDK_BLOCKED_WS_EVENTS.has(event.type) || event.type === WS_EVENTS.BOT_RUNTIME_UPDATE,
  )
  const sdkEvents = needsSdkProjection
    ? bundle.prepared.events.flatMap<ValidCommunityBundle["prepared"]["events"][number]>((event) => {
        if (SDK_BLOCKED_WS_EVENTS.has(event.type)) return []
        if (event.type === WS_EVENTS.BOT_RUNTIME_UPDATE) return [projectSdkBotRuntimeUpdate(event)]
        return [event]
      })
    : bundle.prepared.events
  const effectiveSdkSockets = needsSdkProjection && sdkEvents.length === 0 ? [] : sdkSockets

  const matched = browserSockets.length + effectiveSdkSockets.length
  if (matched === 0) {
    return jsonResponse(createCommunityDeliveryReceipt({
      status: "complete",
      operationId: bundle.operationId,
      operationDigest: bundle.operationDigest,
      eventCount: bundle.eventCount,
      matched: 0,
      enqueued: 0,
      failed: 0,
    }), 200)
  }

  let enqueued = 0
  let failed = 0

  const deliverPreparedToSockets = async (
    prepared: ValidCommunityBundle["prepared"],
    sockets: readonly WebSocket[],
  ): Promise<void> => {
    const encodedBatch = await encodeCommunityBrowserEventBatchForContract({
      operationId: bundle.operationId,
      prepared,
      contract: BUSINESS_SCHEMA_VERSION,
      skipReverify: true,
    })
    if (!encodedBatch.ok) {
      context.log.error("community_delivery_batch_encoder_invariant_failed", {
        operationId: bundle.operationId,
        reason: encodedBatch.reason,
        ...(encodedBatch.byteLength === undefined ? {} : { byteLength: encodedBatch.byteLength }),
        eventCount: prepared.events.length,
        matched: sockets.length,
      })
      failed += sockets.length
      return
    }
    for (const ws of sockets) {
      if (safeSendWebSocket(ws, encodedBatch.body)) {
        enqueued += 1
      } else {
        failed += 1
        safeCloseWebSocket(ws, 4000, "Delivery failed")
      }
    }
  }

  if (!needsSdkProjection || browserSockets.length > 0) {
    const targets = needsSdkProjection ? browserSockets : [...browserSockets, ...effectiveSdkSockets]
    await deliverPreparedToSockets(bundle.prepared, targets)
  }

  if (needsSdkProjection && effectiveSdkSockets.length > 0) {
    const sdkPrepared = await prepareValidatedCommunityDeliveryEvents(sdkEvents, BUSINESS_SCHEMA_VERSION)
    if (sdkPrepared.ok) {
      await deliverPreparedToSockets(sdkPrepared.prepared, effectiveSdkSockets)
    } else {
      context.log.error("community_delivery_sdk_prepare_failed", {
        operationId: bundle.operationId,
        reason: sdkPrepared.reason,
        eventCount: sdkEvents.length,
        matched: effectiveSdkSockets.length,
      })
      failed += effectiveSdkSockets.length
    }
  }

  return jsonResponse(createCommunityDeliveryReceipt({
    status: failed === 0 ? "complete" : "incomplete",
    operationId: bundle.operationId,
    operationDigest: bundle.operationDigest,
    eventCount: bundle.eventCount,
    matched,
    enqueued,
    failed,
  }), failed === 0 ? 200 : 503)
}

export async function handleUserFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const unverifiedSockets = new Set<WebSocket>()
  if (USER_FETCH_REFRESH_PATHS.has(url.pathname)) {
    await refreshSockets(
      context,
      context.ctx.getWebSockets(),
      { isCurrentBusinessSocket, deactivateUserSocket },
      unverifiedSockets,
    )
  }
  if (url.pathname === "/community-broadcast-batch" && request.method === "POST") {
    return handleUserBroadcastBatch(context, request, unverifiedSockets, {
      authorizeCommunityDeliveryEvents,
      broadcastCommunityBatch,
    })
  }
  if (url.pathname === "/community-broadcast-bundle" && request.method === "POST") {
    const targetUserId = getInternalCommunityUserTarget(request)
    if (!isValidCommunityUserTarget(targetUserId)) {
      const failure = { ok: false, reason: "invalid-target", type: "unknown" } as const
      logCommunityBrowserEventRejected(context.log, "target-do-bundle", failure)
      return deliveryErrorResponse(400, { operationId: null, code: "invalid_request" })
    }
    const trusted = verifyInternalBundleTrustHeader(request, context.env.ALOOK_INTERNAL_TOKEN, targetUserId)
    if (trusted && !trusted.hasControlOrTask && context.ctx.getWebSockets().length === 0) {
      return jsonResponse(createCommunityDeliveryReceipt({
        status: "complete",
        operationId: trusted.operationId,
        operationDigest: trusted.operationDigest,
        eventCount: trusted.eventCount,
        matched: 0,
        enqueued: 0,
        failed: 0,
      }), 200)
    }
    const bundle = await readCommunityBrowserEventBundleRequest(request, trusted)
    if (!bundle.ok) {
      logCommunityBrowserEventRejected(context.log, "target-do-bundle", bundle)
      return deliveryErrorResponse(400, { operationId: null, code: "invalid_request" })
    }
    const auth = await authorizeCommunityDelivery(context, targetUserId, bundle.prepared.events, unverifiedSockets, {
      route: "ws-do:community-delivery-access",
      errorLog: "community_delivery_access_failed",
      operationId: bundle.operationId,
    })
    if (auth instanceof Response) return auth
    if (auth === "denied") {
      return jsonResponse({
        status: "cancelled",
        reason: "access-revoked",
        targetUserId,
        operationId: bundle.operationId,
        operationDigest: bundle.operationDigest,
        eventCount: bundle.eventCount,
      }, 200)
    }
    await scheduleLiveStatusPushForTaskEvents(context, targetUserId, bundle.prepared.events)
    return deliverCommunityBundle(context, bundle, targetUserId)
  }

  if (url.pathname.startsWith("/internal/owner-security/")) {
    return (await handleOwnerSecurityBlocksInternalFetch(context, request, url))
      ?? handleOwnerSecurityInternalFetch(context, request, url)
  }

  if (url.pathname === "/owned-bot-runtime" && (request.method === "GET" || request.method === "POST")) {
    return handleOwnedBotRuntimeRequest(context, request, unverifiedSockets)
  }

  if (url.pathname === "/community-broadcast" && request.method === "POST") {
    const targetUserId = getInternalCommunityUserTarget(request)
    if (!isValidCommunityUserTarget(targetUserId)) {
      const failure = { ok: false, reason: "invalid-target", type: "unknown" } as const
      logCommunityBrowserEventRejected(context.log, "target-do", failure)
      return invalidCommunityBrowserEventResponse(failure)
    }
    const event = await readCommunityBrowserEventRequest(request)
    if (!event.ok) {
      logCommunityBrowserEventRejected(context.log, "target-do", event)
      return invalidCommunityBrowserEventResponse(event)
    }
    const auth = await authorizeCommunityDelivery(context, targetUserId, [event.event], unverifiedSockets, {
      route: "ws-do:community-content-access",
      errorLog: "community_content_access_failed",
    })
    if (auth instanceof Response) return auth
    if (auth === "denied") {
      context.log.info("community_content_access_denied", { targetUserId, type: event.event.type })
      return jsonResponse({ sent: 0 }, 200)
    }
    let skipSdk = false
    if (event.event.type === WS_EVENTS.BOT_RUNTIME_UPDATE) {
      const updated = await applyOwnedBotRuntimeBroadcastBatch(context, targetUserId, [event.event])
      if (!updated.ok) return jsonResponse({ error: updated.error }, updated.status)
      if (!updated.changed[0]) return jsonResponse({ sent: 0 }, 200)
      skipSdk = !updated.sdkChanged[0]
    }
    await scheduleLiveStatusPushForTaskEvents(context, targetUserId, [event.event])
    return Response.json({
      sent: broadcastCommunityBatch(context, [{ ...event, skipSdk }], targetUserId),
    })
  }

  if (url.pathname === "/broadcast" && request.method === "POST") {
    const body = await request.text()
    return Response.json({ sent: broadcast(context, body, getInternalUserTarget(request), unverifiedSockets) })
  }

  if (url.pathname === "/revoke-session" && request.method === "POST") {
    let payload: { userId?: unknown; sessionId?: unknown }
    try {
      payload = (await request.json()) as { userId?: unknown; sessionId?: unknown }
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400)
    }
    const targetUserId = typeof payload?.userId === "string" && payload.userId.length > 0 ? payload.userId : null
    const sessionId = typeof payload?.sessionId === "string" && payload.sessionId.length > 0 ? payload.sessionId : null
    const targets: WebSocket[] = []
    for (const ws of context.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as ConnectionState
      if (state?.type !== "user" || !state.authenticated) continue
      if (targetUserId && state.userId !== targetUserId) continue
      if (sessionId && state.sessionId !== sessionId) continue
      targets.push(ws)
    }
    if (targets.length > 0) {
      await Promise.all(targets.map((ws) => deactivateUserSocket(context, ws)))
      for (const ws of targets) {
        safeCloseWebSocket(ws, 1008, "Session revoked")
      }
    }
    return Response.json({ closed: targets.length })
  }

  if (url.pathname === "/check-user-online") {
    const targetUserId = url.searchParams.get("userId")
    let hasAuthUser = false
    for (const ws of context.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as ConnectionState
      if (state?.type !== "user" || !state.authenticated) continue
      if (targetUserId && state.userId === targetUserId) {
        hasAuthUser = true
      } else {
        invalidateMismatchedUserSocket(context, ws, state, targetUserId, "online-check")
      }
    }
    return Response.json({ online: hasAuthUser })
  }

  if (url.pathname === "/check-desktop-active") {
    const targetUserId = url.searchParams.get("userId")
    const isDesktopActive = (state: ConnectionState, at: number) =>
      state?.type === "user" && state.authenticated && state.userId === targetUserId
      && state.clientKind === "desktop" && typeof state.desktopActiveUntil === "number" && state.desktopActiveUntil > at
    const now = Date.now()
    const candidates: WebSocket[] = []
    for (const ws of context.ctx.getWebSockets()) {
      const state = ws.deserializeAttachment() as ConnectionState
      if (state?.type !== "user" || !state.authenticated) continue
      if (!targetUserId || state.userId !== targetUserId) {
        invalidateMismatchedUserSocket(context, ws, state, targetUserId, "online-check")
      } else if (isDesktopActive(state, now)) {
        candidates.push(ws)
      }
    }
    if (candidates.length === 0) return Response.json({ active: false })
    await refreshSockets(context, candidates, { isCurrentBusinessSocket, deactivateUserSocket }, unverifiedSockets)
    const checkNow = Date.now()
    const active = candidates.some(
      (ws) => !unverifiedSockets.has(ws) && isDesktopActive(ws.deserializeAttachment() as ConnectionState, checkNow),
    )
    return Response.json({ active })
  }

  return null
}
