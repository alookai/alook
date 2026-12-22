import { BUSINESS_SCHEMA_VERSION, COMMUNITY_BOT_RUNTIME_RESYNC_EVENT, type CommunityContract, DESKTOP_ACTIVE_TTL_MS, encodeCommunityBrowserEventBatchForContract, encodeCommunityBrowserEvent, isUserWsClientActivityFrame, isUserWsClientKind, isUserWsConnectionPing, isValidCommunityUserTarget, utf8ByteLength, WS_EVENTS } from "@alook/shared"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
import {
  createCommunityDeliveryReceipt,
  type CommunityDeliverySocketResult,
  type CommunityDeliveryCancellation,
} from "../community-delivery-receipt"
import {
  type CommunityMachineConnectionState,
  type ConnectionState,
  type WsDurableContext,
} from "./internal"
import {
  FOCUS_RENEW_INTERVAL_MS,
  enqueueUserPresenceTransition,
  evictRevokedFocusForControlEvents,
  handleClientFocusSet,
  handleClientTypingStart,
  handleClientTypingStop,
  renewSocketRoomsIfDue,
  sendPresenceSnapshot,
  unregisterSocketFocus,
} from "./presence-typing"
import {
  getInternalCommunityUserTarget,
  getInternalUserTarget,
} from "../internal-user-broadcast"
import {
  invalidCommunityBrowserEventResponse,
  logCommunityBrowserEventRejected,
  readCommunityBrowserEventBundleRequest,
  readCommunityBrowserEventRequest,
} from "../community-browser-event-ingress"
import {
  preflightCommunityConnectionState,
  readCommunityDeliveryProgress,
  withCommunityDeliveryProgress,
  type CommunityDeliveryProgress,
} from "./community-delivery-state"
import { canDeliverCommunityContent, filterDeliverableCommunityContent } from "../community-content-access"
import { handleUserAgentInterrupt } from "./agent-interrupt"
import {
  applyOwnedBotRuntimeBroadcastUpdate,
  handleOwnedBotRuntimeRequest,
  sendOwnedBotRuntimeSnapshot,
} from "./owned-bot-runtime"
import { clearPendingTunnels } from "./machine-control"
import { hasLiveMachineSocket } from "./machine-lifecycle"
import {
  USER_SESSION_CHECK_INTERVAL_MS,
  refreshSockets,
} from "./user-session-refresh"
import { handleUserBroadcastBatch } from "./user-broadcast-batch"

const MAX_UNAUTHENTICATED_USER_SOCKETS = 8
const MAX_UNAUTHENTICATED_PER_IP = 4
const USER_AUTH_TIMEOUT_MS = 10_000
const MAX_UNAUTH_USER_FRAME_BYTES = 4_096
const MAX_AUTH_USER_FRAME_BYTES = 65_536

function retainBackground(context: WsDurableContext, promise: Promise<unknown>): void {
  const safe = promise.catch(() => { })
  if (typeof context.ctx.waitUntil === "function") {
    context.ctx.waitUntil(safe)
  }
}

async function deactivateUserSocket(context: WsDurableContext, ws: WebSocket): Promise<void> {
  const state = ws.deserializeAttachment() as ConnectionState
  if (state?.type !== "user" || !state.authenticated) return
  ws.serializeAttachment({ ...state, authenticated: false } as ConnectionState)
  // Drain in-flight focus updates before emitting offline presence so an
  // in-flight `focus({ markOnline: true })` cannot re-insert the closed user.
  await unregisterSocketFocus(context, ws, state).catch(() => { })
  if (!hasOtherAuthenticatedUserConnection(context, ws, state.userId)) {
    await enqueueUserPresenceTransition(context, state.userId, false).catch(() => { })
  }
}

function hasUnverifiedTargetSocket(unverifiedSockets: ReadonlySet<WebSocket>, targetUserId: string): boolean {
  for (const ws of unverifiedSockets) {
    const state = ws.deserializeAttachment() as ConnectionState
    if (state?.type === "user" && state.authenticated && state.userId === targetUserId) return true
  }
  return false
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
      () => filterDeliverableCommunityContent(createDb(context.env.DB), targetUserId, events, context.channelAccessCache),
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

export async function handleUserFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const unverifiedSockets = new Set<WebSocket>()
  if (["/community-broadcast-bundle", "/community-broadcast-batch", "/community-broadcast", "/broadcast", "/check-user-online", "/owned-bot-runtime"].includes(url.pathname)) {
    await refreshSockets(context, context.ctx.getWebSockets(), { isCurrentBusinessSocket, deactivateUserSocket }, unverifiedSockets)
  }
  if (url.pathname === "/community-broadcast-batch" && request.method === "POST") {
    return handleUserBroadcastBatch(context, request, unverifiedSockets, {
      authorizeCommunityDeliveryEvents,
      broadcastCommunity,
    })
  }
  if (url.pathname === "/community-broadcast-bundle" && request.method === "POST") {
    const targetUserId = getInternalCommunityUserTarget(request)
    if (!isValidCommunityUserTarget(targetUserId)) {
      const failure = { ok: false, reason: "invalid-target", type: "unknown" } as const
      logCommunityBrowserEventRejected(context.log, "target-do-bundle", failure)
      return deliveryErrorResponse(400, { operationId: null, code: "invalid_request" })
    }
    const bundle = await readCommunityBrowserEventBundleRequest(request)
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
      } satisfies CommunityDeliveryCancellation, 200)
    }
    return deliverCommunityBundle(context, bundle, targetUserId)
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
    if (event.event.type === WS_EVENTS.BOT_RUNTIME_UPDATE) {
      const updated = await applyOwnedBotRuntimeBroadcastUpdate(context, targetUserId, event.event)
      if (!updated.ok) return jsonResponse({ error: updated.error }, updated.status)
      if (!updated.changed) return jsonResponse({ sent: 0 }, 200)
    }
    return Response.json({ sent: broadcastCommunity(context, event.event, targetUserId, event.contract, event.body) })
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
        try { ws.close(1008, "Session revoked") } catch { }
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
    const active = candidates.some((ws) => !unverifiedSockets.has(ws) && isDesktopActive(ws.deserializeAttachment() as ConnectionState, checkNow))
    return Response.json({ active })
  }

  return null
}

async function scheduleUserAuthAlarm(context: WsDurableContext, deadlineMs: number): Promise<void> {
  const storage = context.ctx.storage
  if (typeof storage?.setAlarm !== "function") return
  const current = typeof storage.getAlarm === "function" ? await storage.getAlarm() : null
  if (current == null || current <= Date.now() || current > deadlineMs) {
    await storage.setAlarm(deadlineMs)
  }
}

async function syncUserAuthAlarm(context: WsDurableContext, excludeWs?: WebSocket): Promise<void> {
  const storage = context.ctx.storage
  if (typeof storage?.setAlarm !== "function") return
  let nextDeadline: number | null = null
  for (const ws of context.ctx.getWebSockets()) {
    if (ws === excludeWs) continue
    const state = ws.deserializeAttachment() as ConnectionState | null | undefined
    if (state?.type === "community-machine") return
    if (state?.type === "user" && !state.authenticated && typeof state.authDeadlineMs === "number") {
      if (nextDeadline === null || state.authDeadlineMs < nextDeadline) {
        nextDeadline = state.authDeadlineMs
      }
    }
  }
  if (nextDeadline !== null) {
    await storage.setAlarm(nextDeadline)
  } else if (typeof storage.deleteAlarm === "function") {
    await storage.deleteAlarm()
  }
}

export async function handleUserAuthAlarm(context: WsDurableContext): Promise<boolean> {
  const now = Date.now()
  let hasUserSockets = false
  let hasMachineSockets = false
  let nextDeadline: number | null = null
  for (const ws of context.ctx.getWebSockets()) {
    const state = ws.deserializeAttachment() as ConnectionState | null | undefined
    if (state?.type === "community-machine") {
      hasMachineSockets = true
      continue
    }
    if (state?.type !== "user") continue
    hasUserSockets = true
    if (state.authenticated || typeof state.authDeadlineMs !== "number") continue
    if (state.authDeadlineMs <= now) {
      try { ws.close(1008, "Auth timeout") } catch { }
    } else if (nextDeadline === null || state.authDeadlineMs < nextDeadline) {
      nextDeadline = state.authDeadlineMs
    }
  }
  if (nextDeadline !== null) {
    await scheduleUserAuthAlarm(context, nextDeadline)
  }
  if (hasUserSockets) return true
  return !hasMachineSockets && context.userAuthAlarm?.isUserDo === true
}

export function acceptUserWebSocket(
  context: WsDurableContext,
  targetUserId?: string,
  clientIpKey?: string,
): Response {
  if (context.userAuthAlarm) context.userAuthAlarm.isUserDo = true
  const normalizedIpKey = clientIpKey?.trim().slice(0, 64) || undefined
  const unauthenticated: Array<{ ws: WebSocket; ipKey?: string; authDeadlineMs: number }> = []
  const countByIp = new Map<string, number>()
  for (const ws of context.ctx.getWebSockets()) {
    if (typeof ws.readyState === "number" && ws.readyState > 1) continue
    const state = ws.deserializeAttachment() as ConnectionState | null | undefined
    if (state?.type !== "user" || state.authenticated) continue
    const ipKey = state.clientIpKey
    unauthenticated.push({
      ws,
      ipKey,
      authDeadlineMs: typeof state.authDeadlineMs === "number" ? state.authDeadlineMs : 0,
    })
    if (ipKey) countByIp.set(ipKey, (countByIp.get(ipKey) ?? 0) + 1)
  }
  if (normalizedIpKey && (countByIp.get(normalizedIpKey) ?? 0) >= MAX_UNAUTHENTICATED_PER_IP) {
    return new Response("Too many unauthenticated connections", {
      status: 429,
      headers: { "Retry-After": "5" },
    })
  }
  while (unauthenticated.length >= MAX_UNAUTHENTICATED_USER_SOCKETS) {
    let victimIdx = -1
    let victimMultiSlot = false
    for (let i = 0; i < unauthenticated.length; i += 1) {
      const entry = unauthenticated[i]!
      const multiSlot = Boolean(entry.ipKey && (countByIp.get(entry.ipKey) ?? 0) > 1)
      if (
        victimIdx === -1
        || (multiSlot && !victimMultiSlot)
        || (multiSlot === victimMultiSlot && entry.authDeadlineMs < unauthenticated[victimIdx]!.authDeadlineMs)
      ) {
        victimIdx = i
        victimMultiSlot = multiSlot
      }
    }
    const [victim] = unauthenticated.splice(victimIdx, 1)
    if (!victim) break
    if (victim.ipKey) countByIp.set(victim.ipKey, Math.max(0, (countByIp.get(victim.ipKey) ?? 1) - 1))
    try { victim.ws.close(1008, "Pre-auth slot reclaimed") } catch { }
  }

  const pair = new WebSocketPair()
  const [client, server] = Object.values(pair)

  context.ctx.acceptWebSocket(server)

  const authDeadlineMs = Date.now() + USER_AUTH_TIMEOUT_MS
  server.serializeAttachment({
    type: "user",
    userId: "",
    targetUserId,
    authenticated: false,
    authDeadlineMs,
    ...(normalizedIpKey ? { clientIpKey: normalizedIpKey } : {}),
  } as ConnectionState)
  retainBackground(context, scheduleUserAuthAlarm(context, authDeadlineMs))

  context.ctx.setWebSocketAutoResponse(
    new WebSocketRequestResponsePair("ping", "pong")
  )

  return new Response(null, { status: 101, webSocket: client })
}

export async function handleWebSocketMessage(
  context: WsDurableContext,
  ws: WebSocket,
  message: string | ArrayBuffer,
  handleCommunityMachineMessage: (parsed: unknown) => Promise<void>,
): Promise<void> {
  const originalState = ws.deserializeAttachment() as ConnectionState | null | undefined
  const isMachine = originalState?.type === "community-machine"
  const isPreAuthUser = !isMachine && !originalState?.authenticated
  if (typeof message !== "string") {
    if (isPreAuthUser) ws.close(1008, "Not authenticated")
    return
  }
  if (!isMachine) {
    const limit = isPreAuthUser ? MAX_UNAUTH_USER_FRAME_BYTES : MAX_AUTH_USER_FRAME_BYTES
    if (message.length > limit || utf8ByteLength(message) > limit) {
      ws.close(1009, "Message too big")
      return
    }
  }

  let parsed: unknown
  try { parsed = JSON.parse(message) } catch { ws.close(1008, "Invalid JSON"); return }

  if (isPreAuthUser) {
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || (parsed as Record<string, unknown>).type !== "auth") {
      ws.close(1008, "Not authenticated")
      return
    }
  }

  if (originalState?.type === "user" && originalState.authenticated && !isCurrentBusinessSocket(context, ws, originalState)) return
  if (originalState?.type === "user" && originalState.authenticated && isUserWsClientActivityFrame(parsed)) {
    if (originalState.clientKind === "desktop") {
      const nextState: ConnectionState = { ...originalState }
      if (parsed.active) nextState.desktopActiveUntil = Date.now() + DESKTOP_ACTIVE_TTL_MS
      else delete nextState.desktopActiveUntil
      ws.serializeAttachment(nextState)
    }
    return
  }
  const sessionRefresh = await refreshSockets(context, [ws], { isCurrentBusinessSocket, deactivateUserSocket })

  const state = ws.deserializeAttachment() as ConnectionState

  const controlType = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>).type
    : undefined
  if (controlType === "connection.ping" || controlType === "connection.pong") {
    if (!state?.authenticated) {
      ws.close(1008, "Not authenticated")
      return
    }
    if (state.type === "user" && isUserWsConnectionPing(parsed)) {
      ws.send(JSON.stringify({ type: "connection.pong", nonce: parsed.nonce }))
      if (sessionRefresh === "ok") {
        retainBackground(context, renewSocketRoomsIfDue(context, ws, state))
      }
    }
    return
  }

  if (state?.type === "community-machine") {
    await handleCommunityMachineMessage(parsed)
    return
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || typeof (parsed as Record<string, unknown>).type !== "string") return

  const msg = parsed as {
    type: string
    token?: string
    communityContract?: unknown
    clientKind?: unknown
  }

  if (msg.type === "auth") {
    if (state?.type === "user" && state.authenticated) {
      if (!state.targetUserId || state.userId !== state.targetUserId) {
        ws.serializeAttachment({ ...state, authenticated: false } as ConnectionState)
        ws.close(1008, "Unauthorized")
      }
      return
    }
    if (!msg.token) {
      ws.close(1008, "Unauthorized")
      return
    }
    const identity = await validateToken(context, msg.token)
    if (!identity) {
      context.log.warn("websocket auth failed")
      ws.close(1008, "Unauthorized")
      return
    }
    const { userId, name, discriminator } = identity
    const targetUserId = state?.type === "user" ? state.targetUserId : undefined
    if (!targetUserId || userId !== targetUserId) {
      context.log.warn("user websocket target mismatch", {
        source: "auth",
        targetUserId: targetUserId ?? null,
        authenticatedUserId: userId,
      })
      ws.close(1008, "Unauthorized")
      return
    }
    const now = Date.now()
    const hasFreshOnlineConnection = hasFreshAuthenticatedUserConnection(context, userId, now)
    if (msg.communityContract !== BUSINESS_SCHEMA_VERSION) {
      ws.send(JSON.stringify({ type: "auth.error", error: "Unsupported community contract", communityContract: BUSINESS_SCHEMA_VERSION }))
      ws.close(1008, "Unsupported community contract")
      return
    }
    const communityContract = BUSINESS_SCHEMA_VERSION
    const clientKind = isUserWsClientKind(msg.clientKind) ? msg.clientKind : undefined
    ws.serializeAttachment({
      type: "user",
      userId,
      targetUserId,
      authenticated: true,
      sessionId: identity.sessionId,
      sessionValidUntil: Math.min(now + USER_SESSION_CHECK_INTERVAL_MS, Date.parse(identity.expiresAt)),
      name,
      discriminator,
      communityContract,
      focusRenewedAt: now,
      ...(clientKind ? { clientKind } : {}),
      ...(state?.type === "user" && state.communityDeliveryProgress
        ? { communityDeliveryProgress: state.communityDeliveryProgress }
        : {}),
    } as ConnectionState)
    context.log.debug("websocket authenticated", { userId })
    ws.send(JSON.stringify({ type: "auth.ok", communityContract }))
    if (isPreAuthUser) {
      retainBackground(context, syncUserAuthAlarm(context))
    }
    if (!hasFreshOnlineConnection) {
      retainBackground(context, enqueueUserPresenceTransition(context, userId, true, ws))
    }
    retainBackground(context, sendPresenceSnapshot(context, ws, userId))
    retainBackground(context, sendOwnedBotRuntimeSnapshot(context, ws, userId, { source: "auth" }))
    return
  }

  if (!state.authenticated) {
    ws.close(1008, "Not authenticated")
    return
  }

  if (sessionRefresh === "transient-error") return

  if (state.type === "user" && !isCurrentBusinessSocket(context, ws, state)) return
  if (state.type === "user" && msg.type.startsWith("community:") && (parsed as Record<string, unknown>).schemaVersion !== BUSINESS_SCHEMA_VERSION) {
    ws.close(1008, "Unsupported community contract")
    return
  }
  if (state.type === "user" && await handleUserAgentInterrupt(context, state, parsed, ws)) return
  if (state.type === "user") {
    if (msg.type === COMMUNITY_BOT_RUNTIME_RESYNC_EVENT) {
      retainBackground(context, sendOwnedBotRuntimeSnapshot(context, ws, state.userId, { source: "resync" }))
      return
    }
    const focusSet = handleClientFocusSet(context, ws, state, parsed)
    if (focusSet) {
      await focusSet
      return
    }
    const typingStart = handleClientTypingStart(context, state, parsed)
    if (typingStart) {
      await typingStart
      return
    }
    const typingStop = handleClientTypingStop(context, state, parsed)
    if (typingStop) {
      await typingStop
      return
    }
  }
}

export async function handleWebSocketClose(
  context: WsDurableContext,
  ws: WebSocket,
  handleCommunityMachineClose: (state: CommunityMachineConnectionState) => Promise<void>,
): Promise<void> {
  const state = ws.deserializeAttachment() as ConnectionState
  if (state?.type === "user") {
    if (state.authenticated) {
      await deactivateUserSocket(context, ws)
    } else {
      await syncUserAuthAlarm(context, ws).catch(() => { })
    }
  }
  if (state?.type === "community-machine" && state.authenticated) {
    await handleCommunityMachineClose(state)
  }
}

export async function handleWebSocketError(
  context: WsDurableContext,
  ws: WebSocket,
  error: unknown,
): Promise<void> {
  context.log.error("websocket error", { err: error instanceof Error ? error : String(error) })
  const state = ws.deserializeAttachment() as ConnectionState | null | undefined
  await deactivateUserSocket(context, ws)
  if (state?.type === "user" && !state.authenticated) {
    await syncUserAuthAlarm(context, ws).catch(() => { })
  }
  try { ws.close(1011, "Internal error") } catch { }
  if (
    state?.type === "community-machine"
    && state.authenticated
    && !hasLiveMachineSocket(context, state.userId, state.machineId, ws)
  ) {
    clearPendingTunnels(context)
  }
}

function hasAuthenticatedTargetSocket(context: WsDurableContext, targetUserId: string): boolean {
  return context.ctx.getWebSockets().some((ws) => {
    const state = ws.deserializeAttachment() as ConnectionState
    return state?.type === "user" && state.authenticated && state.userId === targetUserId
  })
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
      if (!targetUserId || state.userId !== targetUserId) {
        invalidateMismatchedUserSocket(context, ws, state, targetUserId, "broadcast")
        continue
      }
    } else if (targetUserId) {
      continue
    }
    try {
      ws.send(message)
      sent++
    } catch { }
  }
  return sent
}

function broadcastCommunity(
  context: WsDurableContext,
  event: import("@alook/shared").CommunityWsEvent,
  targetUserId: string,
  sourceContract: CommunityContract = BUSINESS_SCHEMA_VERSION,
  preEncodedBody?: string,
) {
  const targetSockets: WebSocket[] = []
  for (const ws of context.ctx.getWebSockets()) {
    const state = ws.deserializeAttachment() as ConnectionState
    if (state?.type !== "user" || !state.authenticated || state.userId !== targetUserId) continue
    if (!isCurrentBusinessSocket(context, ws, state)) continue
    targetSockets.push(ws)
  }
  if (targetSockets.length === 0) return 0
  let body: string
  if (preEncodedBody !== undefined && sourceContract === BUSINESS_SCHEMA_VERSION) {
    body = preEncodedBody
  } else {
    const encoded = encodeCommunityBrowserEvent(event, sourceContract)
    if (!encoded.ok) return 0
    body = encoded.body
  }
  let sent = 0
  for (const ws of targetSockets) {
    try { ws.send(body); sent++ } catch { }
  }
  return sent
}

function isCurrentBusinessSocket(
  context: WsDurableContext,
  ws: WebSocket,
  state: Extract<ConnectionState, { type: "user" }>,
): boolean {
  if (state.communityContract === BUSINESS_SCHEMA_VERSION) return true
  retainBackground(context, deactivateUserSocket(context, ws))
  try {
    ws.send(JSON.stringify({ type: "auth.error", error: "Unsupported community contract", communityContract: BUSINESS_SCHEMA_VERSION }))
    ws.close(1008, "Unsupported community contract")
  } catch { }
  return false
}

type ValidCommunityBundle = Extract<
  Awaited<ReturnType<typeof readCommunityBrowserEventBundleRequest>>,
  { ok: true }
>

type DeliveryPlan = {
  socketIndex: number
  ws: WebSocket
  state: Extract<ConnectionState, { type: "user" }>
  frames: string[]
  progress: CommunityDeliveryProgress | null
  nextStates?: Array<Extract<ConnectionState, { type: "user" }>>
  outcome?: "alreadyEnqueued" | "preflightFailed"
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function deliveryErrorResponse(
  status: 400 | 409,
  value:
    | { operationId: string | null; code: "invalid_request" }
    | { operationId: string; operationDigest: string; code: "operation_digest_conflict" },
): Response {
  return jsonResponse({
    status: status === 400 ? "invalid" : "conflict",
    validated: status !== 400,
    ...value,
  }, status)
}

function socketResult(
  plan: DeliveryPlan,
  outcome: CommunityDeliverySocketResult["outcome"],
  persistedNextFrameIndex: number,
  ambiguousClosed = false,
): CommunityDeliverySocketResult {
  return {
    socketIndex: plan.socketIndex,
    outcome,
    frameCount: 1,
    persistedNextFrameIndex,
    ambiguousClosed,
  }
}

function safeCloseAmbiguousSocket(ws: WebSocket): void {
  try { ws.close(1011, "Delivery state unavailable") } catch { }
}

async function deliverCommunityBundle(
  context: WsDurableContext,
  bundle: ValidCommunityBundle,
  targetUserId: string,
): Promise<Response> {
  const targetSockets: Array<{
    ws: WebSocket
    state: Extract<ConnectionState, { type: "user" }>
  }> = []
  for (const ws of context.ctx.getWebSockets()) {
    const state = ws.deserializeAttachment() as ConnectionState
    if (!state?.authenticated) continue
    if (state.type !== "user" || state.userId !== targetUserId) {
      if (state.type === "user") {
        invalidateMismatchedUserSocket(context, ws, state, targetUserId, "broadcast")
      }
      continue
    }
    if (isCurrentBusinessSocket(context, ws, state)) targetSockets.push({ ws, state })
  }

  if (targetSockets.length === 0) {
    return jsonResponse(createCommunityDeliveryReceipt({
      status: "complete",
      operationId: bundle.operationId,
      operationDigest: bundle.operationDigest,
      eventCount: bundle.eventCount,
      results: [],
    }), 200)
  }

  const encodedBatch = await encodeCommunityBrowserEventBatchForContract({
    operationId: bundle.operationId,
    prepared: bundle.prepared,
    contract: BUSINESS_SCHEMA_VERSION,
    skipReverify: true,
  })

  const plans: DeliveryPlan[] = targetSockets.map(({ ws, state }, socketIndex) => ({
    socketIndex, ws, state, frames: encodedBatch.ok ? [encodedBatch.body] : [], progress: null,
  }))

  if (!encodedBatch.ok) {
    context.log.error("community_delivery_batch_encoder_invariant_failed", {
      operationId: bundle.operationId,
      reason: encodedBatch.reason,
      ...(encodedBatch.byteLength === undefined ? {} : { byteLength: encodedBatch.byteLength }),
      eventCount: bundle.eventCount,
      matched: plans.length,
    })
    const results = plans.map((plan) => socketResult(plan, "preflightFailed", 0))
    return jsonResponse(createCommunityDeliveryReceipt({
      status: "incomplete",
      operationId: bundle.operationId,
      operationDigest: bundle.operationDigest,
      eventCount: bundle.eventCount,
      results,
    }), 503)
  }

  let hasConflict = false
  for (const plan of plans) {
    const decoded = readCommunityDeliveryProgress(plan.state)
    if (!decoded.ok) {
      plan.outcome = "preflightFailed"
      continue
    }
    const progress = decoded.entries.find((entry) => entry.operationId === bundle.operationId) ?? null
    plan.progress = progress
    if (progress?.operationDigest !== undefined && progress.operationDigest !== bundle.operationDigest) {
      hasConflict = true
      continue
    }
    if (plan.frames.length === 0) { plan.outcome = "preflightFailed"; continue }
    if (progress && progress.frameCount !== plan.frames.length) {
      plan.outcome = "preflightFailed"
      continue
    }
    if (progress?.nextFrameIndex === plan.frames.length) {
      plan.outcome = "alreadyEnqueued"
      continue
    }
    let candidateState = plan.state
    const startIndex = progress?.nextFrameIndex ?? 0
    const nextStates: Array<Extract<ConnectionState, { type: "user" }>> = []
    for (let nextFrameIndex = startIndex + 1; nextFrameIndex <= plan.frames.length; nextFrameIndex += 1) {
      try {
        candidateState = withCommunityDeliveryProgress(candidateState, {
          operationId: bundle.operationId,
          operationDigest: bundle.operationDigest,
          nextFrameIndex,
          frameCount: plan.frames.length,
        })
      } catch {
        plan.outcome = "preflightFailed"
        break
      }
      if (!preflightCommunityConnectionState(candidateState).ok) {
        plan.outcome = "preflightFailed"
        break
      }
      nextStates.push(candidateState)
    }
    if (plan.outcome === undefined) plan.nextStates = nextStates
  }

  if (hasConflict) {
    context.log.warn("community_delivery_operation_digest_conflict", {
      operationId: bundle.operationId,
      eventCount: bundle.eventCount,
      matched: plans.length,
    })
    return deliveryErrorResponse(409, {
      operationId: bundle.operationId,
      operationDigest: bundle.operationDigest,
      code: "operation_digest_conflict",
    })
  }

  if (plans.some((plan) => plan.outcome === "preflightFailed")) {
    const results = plans.map((plan) => {
      const persisted = plan.progress?.nextFrameIndex ?? 0
      if (plan.outcome === "alreadyEnqueued") return socketResult(plan, "alreadyEnqueued", persisted)
      return socketResult(
        plan,
        plan.outcome === "preflightFailed" ? "preflightFailed" : "notAttempted",
        persisted,
      )
    })
    return jsonResponse(createCommunityDeliveryReceipt({
      status: "incomplete",
      operationId: bundle.operationId,
      operationDigest: bundle.operationDigest,
      eventCount: bundle.eventCount,
      results,
    }), 503)
  }

  const results: CommunityDeliverySocketResult[] = []
  for (const plan of plans) {
    let persisted = plan.progress?.nextFrameIndex ?? 0
    if (plan.outcome === "alreadyEnqueued") {
      results.push(socketResult(plan, "alreadyEnqueued", persisted))
      continue
    }
    const startIndex = persisted
    let terminal: CommunityDeliverySocketResult | null = null
    for (let frameIndex = startIndex; frameIndex < plan.frames.length; frameIndex += 1) {
      try {
        plan.ws.send(plan.frames[frameIndex])
      } catch {
        terminal = socketResult(plan, persisted > 0 ? "partial" : "failed", persisted)
        break
      }
      const nextFrameIndex = frameIndex + 1
      const nextState = plan.nextStates?.[frameIndex - startIndex]
      try {
        if (!nextState) throw new Error("missing preflighted community delivery state")
        plan.ws.serializeAttachment(nextState)
      } catch {
        safeCloseAmbiguousSocket(plan.ws)
        terminal = socketResult(plan, persisted > 0 ? "partial" : "failed", persisted, true)
        break
      }
      persisted = nextFrameIndex
    }
    results.push(terminal ?? socketResult(plan, "enqueued", persisted))
  }

  const complete = results.every((result) =>
    result.outcome === "enqueued" || result.outcome === "alreadyEnqueued")
  return jsonResponse(createCommunityDeliveryReceipt({
    status: complete ? "complete" : "incomplete",
    operationId: bundle.operationId,
    operationDigest: bundle.operationDigest,
    eventCount: bundle.eventCount,
    results,
  }), complete ? 200 : 503)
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
  try {
    ws.close(1008, "Unauthorized")
  } catch { }
}

function hasFreshAuthenticatedUserConnection(
  context: WsDurableContext,
  userId: string,
  now: number,
): boolean {
  return context.ctx.getWebSockets().some((ws) => {
    const state = ws.deserializeAttachment() as ConnectionState
    return state?.type === "user"
      && state.authenticated
      && state.userId === userId
      && typeof state.focusRenewedAt === "number"
      && state.focusRenewedAt > 0
      && now - state.focusRenewedAt < FOCUS_RENEW_INTERVAL_MS
  })
}

function hasOtherAuthenticatedUserConnection(
  context: WsDurableContext,
  closingSocket: WebSocket,
  userId: string,
): boolean {
  return context.ctx.getWebSockets().some((ws) => {
    if (ws === closingSocket) return false
    const state = ws.deserializeAttachment() as ConnectionState
    return state?.type === "user" && state.authenticated && state.userId === userId
  })
}

async function validateToken(
  context: WsDurableContext,
  token: string,
): ReturnType<typeof queries.session.getValidSessionWithIdentity> {
  const db = createDb(context.env.DB)
  return withD1Retry(
    () => queries.session.getValidSessionWithIdentity(db, token),
    { route: "ws-do:user-auth-session" },
  )
}
