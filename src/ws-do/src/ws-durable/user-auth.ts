import { BUSINESS_SCHEMA_VERSION, type BotCloneSummary, type CommunityContract, encodeCommunityBrowserEventBatchForContract, encodeCommunityBrowserEvent, isUserWsConnectionPing, isValidCommunityUserTarget, WS_EVENTS } from "@alook/shared"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
import {
  createCommunityDeliveryReceipt,
  type CommunityDeliverySocketResult,
  type CommunityDeliveryCancellation,
} from "../community-delivery-receipt"
import {
  MAX_OWNED_BOT_CLONES_ENTRIES,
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
import { canDeliverCommunityContent } from "../community-content-access"
import { handleUserAgentInterrupt } from "./agent-interrupt"
import { setBoundedMapEntry } from "./bounded-map"
import {
  ensureOwnedBotClonesHydrated,
  isValidAgentActivityState,
  persistOwnedBotActivity,
  persistOwnedBotClones,
  summarizeOwnedBotRuntime,
  type OwnedBotClonesState,
} from "./owned-bot-clones"

const USER_SESSION_CHECK_INTERVAL_MS = 60_000

function areBotClonesEqual(
  prev: readonly BotCloneSummary[] | undefined,
  next: readonly BotCloneSummary[],
): boolean {
  if (!prev || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!
    const b = next[i]!
    if (
      a.id !== b.id
      || a.purpose !== b.purpose
      || a.status !== b.status
      || a.createdAt !== b.createdAt
      || (a.workingSince ?? null) !== (b.workingSince ?? null)
      || (a.model ?? null) !== (b.model ?? null)
    ) {
      return false
    }
  }
  return true
}

type SessionRefreshResult = "ok" | "revoked" | "transient-error"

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

async function refreshUserSession(context: WsDurableContext, ws: WebSocket): Promise<SessionRefreshResult> {
  const state = ws.deserializeAttachment() as ConnectionState
  if (state?.type !== "user" || !state.authenticated) return "ok"
  if (!isCurrentBusinessSocket(context, ws, state) || (state.sessionValidUntil ?? 0) > Date.now()) return "ok"
  if (state.sessionId) {
    try {
      const session = await withD1Retry(
        () => queries.session.getValidSessionByIdForUser(createDb(context.env.DB), state.sessionId!, state.userId),
        { route: "ws-do:user-session-refresh" },
      )
      if (session) {
        const current = ws.deserializeAttachment() as ConnectionState
        if (current?.type === "user" && current.sessionId === state.sessionId && current.authenticated) {
          ws.serializeAttachment({ ...current, sessionValidUntil: Math.min(Date.now() + USER_SESSION_CHECK_INTERVAL_MS, Date.parse(session.expiresAt)) })
        }
        return "ok"
      }
    } catch (error) {
      context.log.warn("user_session_refresh_failed", {
        userId: state.userId,
        error: String(error),
      })
      return "transient-error"
    }
  }
  const current = ws.deserializeAttachment() as ConnectionState
  if (current?.type !== "user" || current.sessionId !== state.sessionId) return "revoked"
  if (current.sessionId && (!current.targetUserId || current.userId === current.targetUserId)) {
    await deactivateUserSocket(context, ws)
  } else {
    ws.serializeAttachment({ ...current, authenticated: false })
  }
  try { ws.close(1008, "Session expired or revoked") } catch { }
  return "revoked"
}

function hasUnverifiedTargetSocket(unverifiedSockets: ReadonlySet<WebSocket>, targetUserId: string): boolean {
  for (const ws of unverifiedSockets) {
    const state = ws.deserializeAttachment() as ConnectionState
    if (state?.type === "user" && state.authenticated && state.userId === targetUserId) return true
  }
  return false
}

async function authorizeCommunityDelivery(
  context: WsDurableContext,
  targetUserId: string,
  events: Parameters<typeof canDeliverCommunityContent>[2],
  unverifiedSockets: ReadonlySet<WebSocket>,
  options: {
    readonly route: string
    readonly errorLog: string
    readonly operationId?: string
  },
): Promise<"deliver" | "denied" | Response> {
  for (const ev of events) {
    context.channelAccessCache.invalidateForControlEvent(targetUserId, ev)
  }
  await evictRevokedFocusForControlEvents(context, targetUserId, events)
  const errorBase = options.operationId !== undefined ? { operationId: options.operationId } : {}
  if (hasUnverifiedTargetSocket(unverifiedSockets, targetUserId)) {
    return jsonResponse({ ...errorBase, error: "session_check_failed" }, 503)
  }
  if (!hasAuthenticatedTargetSocket(context, targetUserId)) return "deliver"
  try {
    const allowed = await withD1Retry(
      () => canDeliverCommunityContent(createDb(context.env.DB), targetUserId, events, context.channelAccessCache),
      { route: options.route },
    )
    return allowed ? "deliver" : "denied"
  } catch (error) {
    context.log.warn(options.errorLog, {
      targetUserId,
      error: String(error),
      cause: error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined,
    })
    return jsonResponse({ ...errorBase, error: "access_check_failed" }, 503)
  }
}

export async function handleUserFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const unverifiedSockets = new Set<WebSocket>()
  if (["/community-broadcast-bundle", "/community-broadcast", "/broadcast", "/check-user-online"].includes(url.pathname)) {
    for (const ws of context.ctx.getWebSockets()) {
      if (await refreshUserSession(context, ws) === "transient-error") {
        unverifiedSockets.add(ws)
      }
    }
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
    if (event.event.type === WS_EVENTS.BOT_CLONES_UPDATE) {
      let clonesState: OwnedBotClonesState | null
      try {
        clonesState = await ensureOwnedBotClonesHydrated(context)
      } catch (err) {
        context.log.warn("owned_bot_clones_hydrate_failed", { targetUserId, err: String(err) })
        return jsonResponse({ error: "owned bot clones storage unavailable" }, 503)
      }
      if (clonesState) {
        const clonesByBotId = clonesState.byBotId
        const existing = clonesByBotId.get(event.event.botId)
        if (event.event.clones.length === 0) {
          if (!existing) return jsonResponse({ sent: 0 }, 200)
          clonesByBotId.delete(event.event.botId)
        } else {
          if (areBotClonesEqual(existing, event.event.clones)) {
            return jsonResponse({ sent: 0 }, 200)
          }
          setBoundedMapEntry(
            clonesByBotId,
            event.event.botId,
            event.event.clones,
            MAX_OWNED_BOT_CLONES_ENTRIES,
          )
        }
        await persistOwnedBotClones(context, clonesState)
      }
    }
    return Response.json({ sent: broadcastCommunity(context, event.event, targetUserId, event.contract, event.body) })
  }

  if (url.pathname === "/broadcast" && request.method === "POST") {
    const body = await request.text()
    return Response.json({ sent: broadcast(context, body, getInternalUserTarget(request), unverifiedSockets) })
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

  if (url.pathname === "/owned-bot-activity" && request.method === "POST") {
    let body: { botId?: unknown; botIds?: unknown; state?: unknown }
    try {
      body = (await request.json()) as { botId?: unknown; botIds?: unknown; state?: unknown }
    } catch {
      return jsonResponse({ error: "invalid json" }, 400)
    }
    const ids = Array.isArray(body.botIds)
      ? body.botIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : typeof body.botId === "string" && body.botId.length > 0 ? [body.botId] : []
    const nextState = body.state === null ? null : isValidAgentActivityState(body.state) ? body.state : undefined
    if (ids.length === 0 || nextState === undefined) {
      return jsonResponse({ error: ids.length === 0 ? "botId required" : "invalid activity state" }, 400)
    }
    let runtimeState: OwnedBotClonesState | null
    try {
      runtimeState = await ensureOwnedBotClonesHydrated(context)
    } catch (err) {
      context.log.warn("owned_bot_activity_hydrate_failed", { err: String(err) })
      return jsonResponse({ error: "owned bot activity storage unavailable" }, 503)
    }
    if (runtimeState) {
      let changed = false
      for (const botId of ids) {
        if (nextState === null) {
          if (runtimeState.activityByBotId.delete(botId)) changed = true
        } else if (runtimeState.activityByBotId.get(botId) !== nextState) {
          setBoundedMapEntry(runtimeState.activityByBotId, botId, nextState, MAX_OWNED_BOT_CLONES_ENTRIES)
          changed = true
        }
      }
      if (changed) await persistOwnedBotActivity(context, runtimeState)
    }
    return Response.json({ ok: true })
  }

  if (url.pathname === "/owned-bot-runtime" && request.method === "POST") {
    let runtimeState: OwnedBotClonesState | null
    try {
      runtimeState = await ensureOwnedBotClonesHydrated(context)
    } catch (err) {
      context.log.warn("owned_bot_runtime_hydrate_failed", { err: String(err) })
      return jsonResponse({ error: "owned bot runtime storage unavailable" }, 503)
    }
    return Response.json({
      bots: runtimeState ? summarizeOwnedBotRuntime(runtimeState) : {},
    })
  }

  return null
}

export function acceptUserWebSocket(
  context: WsDurableContext,
  targetUserId?: string,
): Response {
  const pair = new WebSocketPair()
  const [client, server] = Object.values(pair)

  context.ctx.acceptWebSocket(server)

  server.serializeAttachment({
    type: "user",
    userId: "",
    targetUserId,
    authenticated: false,
  } as ConnectionState)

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
  if (typeof message !== "string") return

  let parsed: unknown
  try { parsed = JSON.parse(message) } catch { ws.close(1008, "Invalid JSON"); return }

  const originalState = ws.deserializeAttachment() as ConnectionState
  if (originalState?.type === "user" && originalState.authenticated && !isCurrentBusinessSocket(context, ws, originalState)) return
  const sessionRefresh = await refreshUserSession(context, ws)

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
  }

  if (msg.type === "auth") {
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
      if (
        state?.type === "user"
        && state.authenticated
        && (!state.targetUserId || state.userId !== state.targetUserId)
      ) {
        ws.serializeAttachment({ ...state, authenticated: false } as ConnectionState)
      }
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
    if (msg.communityContract !== BUSINESS_SCHEMA_VERSION
      || (state?.type === "user" && state.authenticated && state.communityContract !== BUSINESS_SCHEMA_VERSION)) {
      ws.send(JSON.stringify({ type: "auth.error", error: "Unsupported community contract", communityContract: BUSINESS_SCHEMA_VERSION }))
      ws.close(1008, "Unsupported community contract")
      return
    }
    const communityContract = BUSINESS_SCHEMA_VERSION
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
      ...(state?.type === "user" && state.communityDeliveryProgress
        ? { communityDeliveryProgress: state.communityDeliveryProgress }
        : {}),
    } as ConnectionState)
    context.log.debug("websocket authenticated", { userId })
    ws.send(JSON.stringify({ type: "auth.ok", communityContract }))
    if (!hasFreshOnlineConnection) {
      retainBackground(context, enqueueUserPresenceTransition(context, userId, true, ws))
    }
    retainBackground(context, sendPresenceSnapshot(context, ws, userId))
    retainBackground(context, sendOwnedBotClonesSnapshot(context, ws))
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
  if (state.type === "user" && await handleUserAgentInterrupt(context, state, parsed)) return
  if (state.type === "user") {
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
  if (state?.type === "user" && state.authenticated) {
    await deactivateUserSocket(context, ws)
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
  await deactivateUserSocket(context, ws)
  try { ws.close(1011, "Internal error") } catch { }
}

async function sendOwnedBotClonesSnapshot(
  context: WsDurableContext,
  ws: WebSocket,
): Promise<void> {
  const state = context.ownedBotClones
  if (!state) return
  if (!state.hydrated) {
    await ensureOwnedBotClonesHydrated(context)
  }
  if (typeof ws.readyState === "number" && ws.readyState !== WebSocket.OPEN) return
  const attachment = ws.deserializeAttachment() as ConnectionState
  if (attachment?.type !== "user" || !attachment.authenticated) return
  if (state.byBotId.size === 0) return
  for (const [botId, clones] of state.byBotId) {
    if (clones.length === 0) continue
    const encoded = encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_CLONES_UPDATE,
      botId,
      clones: [...clones],
    })
    if (!encoded.ok) continue
    try {
      ws.send(encoded.body)
    } catch {
      break
    }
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
    }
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
    let state = plan.state
    let terminal: CommunityDeliverySocketResult | null = null
    for (let frameIndex = persisted; frameIndex < plan.frames.length; frameIndex += 1) {
      try {
        plan.ws.send(plan.frames[frameIndex])
      } catch {
        terminal = socketResult(plan, persisted > 0 ? "partial" : "failed", persisted)
        break
      }
      const nextFrameIndex = frameIndex + 1
      let nextState: typeof state
      try {
        nextState = withCommunityDeliveryProgress(state, {
          operationId: bundle.operationId,
          operationDigest: bundle.operationDigest,
          nextFrameIndex,
          frameCount: plan.frames.length,
        })
        plan.ws.serializeAttachment(nextState)
      } catch {
        safeCloseAmbiguousSocket(plan.ws)
        terminal = socketResult(plan, persisted > 0 ? "partial" : "failed", persisted, true)
        break
      }
      state = nextState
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
