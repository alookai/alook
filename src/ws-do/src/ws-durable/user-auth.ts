import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
  DESKTOP_ACTIVE_TTL_MS,
  SDK_WS_SESSION_PREFIX,
  SDK_WS_TICKET_PREFIX,
  isUserWsClientActivityFrame,
  isUserWsClientKind,
  isUserWsConnectionPing,
  isUserWsDesktopRoleFrame,
  utf8ByteLength,
  verifySdkWsTicket,
  verifyWsUpgradeAuth,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { handleUserAgentInterrupt } from "./agent-interrupt"
import { recordWsAuthAnalytics } from "./analytics"
import {
  isWebSocketOpen,
  safeCloseWebSocket,
  safeSendWebSocket,
  type CommunityMachineConnectionState,
  type ConnectionState,
  type WsDurableContext,
} from "./internal"
import { getPendingLiveStatusAlarmAt } from "./live-status-push"
import { sendOwnedBotRuntimeSnapshot } from "./owned-bot-runtime"
import { sendOwnerSecurityBlocksSnapshot } from "./owner-security-blocks"
import { cleanupPendingOwnerDeviceRequestsForSocket, handleOwnerDeviceWsFrame } from "./owner-device-pairing"
import {
  FOCUS_RENEW_INTERVAL_MS,
  enqueueUserPresenceTransition,
  handleClientFocusSet,
  handleClientTypingStart,
  handleClientTypingStop,
  renewSocketRoomsIfDue,
  sendPresenceSnapshot,
  unregisterSocketFocus,
} from "./presence-typing"
import { loadDirectPresencePeerSnapshot } from "./room-presence-broadcast"
import { createPrimaryDb } from "./typing-fanout"
import {
  USER_SESSION_CHECK_INTERVAL_MS,
  loadActiveSdkAccessCode,
  refreshSockets,
} from "./user-session-refresh"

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

export async function deactivateUserSocket(context: WsDurableContext, ws: WebSocket): Promise<void> {
  const state = ws.deserializeAttachment() as ConnectionState
  if (state?.type !== "user" || !state.authenticated) return
  ws.serializeAttachment({ ...state, authenticated: false } as ConnectionState)
  await cleanupPendingOwnerDeviceRequestsForSocket(context, ws, state.userId, state.sessionId)
  // Drain in-flight focus updates before emitting offline presence so an
  // in-flight `focus({ markOnline: true })` cannot re-insert the closed user.
  await unregisterSocketFocus(context, ws, state).catch(() => { })
  if (!hasOtherAuthenticatedUserConnection(context, ws, state.userId)) {
    await enqueueUserPresenceTransition(context, state.userId, false).catch(() => { })
  }
}

export function isCurrentBusinessSocket(
  context: WsDurableContext,
  ws: WebSocket,
  state: Extract<ConnectionState, { type: "user" }>,
): boolean {
  if (state.communityContract === BUSINESS_SCHEMA_VERSION) return true
  retainBackground(context, deactivateUserSocket(context, ws))
  const error = "Unsupported community contract"
  safeSendWebSocket(ws, JSON.stringify({ type: "auth.error", error, communityContract: BUSINESS_SCHEMA_VERSION }))
  safeCloseWebSocket(ws, 1008, error)
  return false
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
  const liveStatusAlarmAt = await getPendingLiveStatusAlarmAt(context)
  if (liveStatusAlarmAt !== null && (nextDeadline === null || liveStatusAlarmAt < nextDeadline)) {
    nextDeadline = liveStatusAlarmAt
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
      safeCloseWebSocket(ws, 1008, "Auth timeout")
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

function openAcceptedUserSocket(context: WsDurableContext, onAccept: (server: WebSocket) => void): Response {
  const pair = new WebSocketPair()
  const [client, server] = Object.values(pair)
  context.ctx.acceptWebSocket(server)
  context.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))
  onAccept(server)
  return new Response(null, { status: 101, webSocket: client })
}

function finalizeAuthenticatedUserSocket(
  context: WsDurableContext,
  ws: WebSocket,
  identity: NonNullable<Awaited<ReturnType<typeof validateToken>>>,
  targetUserId: string,
  rawClientKind: unknown,
  isPreAuthUser: boolean,
  authStartedAt: number,
): void {
  if (!isWebSocketOpen(ws)) {
    if (isPreAuthUser) retainBackground(context, syncUserAuthAlarm(context, ws))
    return
  }
  if (isPreAuthUser) {
    const current = ws.deserializeAttachment() as ConnectionState | null | undefined
    if (current?.type === "user" && current.authenticated) return
  }
  const { userId, name, discriminator } = identity
  const now = Date.now()
  const hasFreshOnlineConnection = hasFreshAuthenticatedUserConnection(context, userId, now)
  const communityContract = BUSINESS_SCHEMA_VERSION
  const isSdkSocket = identity.sessionId.startsWith(SDK_WS_SESSION_PREFIX)
  const clientKind = !isSdkSocket && isUserWsClientKind(rawClientKind) ? rawClientKind : undefined
  if (!safeSendWebSocket(ws, JSON.stringify({ type: "auth.ok", communityContract }))) {
    if (isPreAuthUser) retainBackground(context, syncUserAuthAlarm(context, ws))
    return
  }
  try {
    ws.serializeAttachment({
      type: "user",
      userId,
      targetUserId,
      authenticated: true,
      sessionId: identity.sessionId,
      sessionValidUntil: Math.min(now + USER_SESSION_CHECK_INTERVAL_MS, identity.expiresAtMs),
      name,
      discriminator,
      communityContract,
      focusRenewedAt: now,
      ...(identity.sdkReadOnly ? { sdkReadOnly: true } : {}),
      ...(clientKind ? { clientKind } : {}),
    } as ConnectionState)
  } catch {
    if (isPreAuthUser) retainBackground(context, syncUserAuthAlarm(context, ws))
    return
  }
  recordWsAuthAnalytics(context.env, "ok", {
    actorId: userId,
    target: clientKind ?? "web",
    durationMs: Date.now() - authStartedAt,
  })
  context.log.debug("websocket authenticated", { userId })
  if (isPreAuthUser) retainBackground(context, syncUserAuthAlarm(context))
  const sharedDirectPeersPromise = !hasFreshOnlineConnection
    ? withD1Retry(
        () => loadDirectPresencePeerSnapshot(createPrimaryDb(context.env.DB), userId),
        { route: "ws-do:auth-direct-peers" },
      )
    : undefined
  sharedDirectPeersPromise?.catch(() => { })
  if (!hasFreshOnlineConnection) {
    retainBackground(context, enqueueUserPresenceTransition(context, userId, true, ws, sharedDirectPeersPromise))
  }
  retainBackground(context, sendPresenceSnapshot(context, ws, userId, sharedDirectPeersPromise))
  retainBackground(context, sendOwnedBotRuntimeSnapshot(context, ws, userId, { source: "auth" }))
  if (!isSdkSocket) {
    retainBackground(context, sendOwnerSecurityBlocksSnapshot(context, ws, userId))
  }
}

export interface UserWsUpgradeAuthInput {
  readonly upgradeAuth?: string
  readonly communityContractRaw?: string
  readonly clientKind?: string
}

async function tryAcceptUpgradedUserWebSocket(
  context: WsDurableContext,
  targetUserId: string | undefined,
  upgradeAuth: UserWsUpgradeAuthInput | undefined,
): Promise<Response | null> {
  const contract = upgradeAuth?.communityContractRaw
  if (!targetUserId || !upgradeAuth?.upgradeAuth || contract !== String(BUSINESS_SCHEMA_VERSION)) return null
  const sessionToken = await verifyWsUpgradeAuth(
    upgradeAuth.upgradeAuth, targetUserId, contract, context.env.ALOOK_INTERNAL_TOKEN,
  )
  if (!sessionToken) return null
  const authStartedAt = Date.now()
  let identity: Awaited<ReturnType<typeof validateSessionToken>>
  try {
    identity = await validateSessionToken(context, sessionToken)
  } catch (err) {
    context.log.warn("websocket upgrade auth lookup failed", { err: String(err) })
    return new Response("websocket auth unavailable", { status: 503, headers: { "Retry-After": "1" } })
  }
  if (!identity || identity.userId !== targetUserId) return null
  const { clientKind } = upgradeAuth
  return openAcceptedUserSocket(context, (server) => {
    finalizeAuthenticatedUserSocket(context, server, identity, targetUserId, clientKind, false, authStartedAt)
  })
}

export async function acceptUserWebSocket(
  context: WsDurableContext,
  targetUserId?: string,
  clientIpKey?: string,
  upgradeAuth?: UserWsUpgradeAuthInput,
): Promise<Response> {
  if (context.userAuthAlarm) context.userAuthAlarm.isUserDo = true
  const upgraded = await tryAcceptUpgradedUserWebSocket(context, targetUserId, upgradeAuth)
  if (upgraded) return upgraded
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
    recordWsAuthAnalytics(context.env, "error", { errorCode: "rate_limited" })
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
    safeCloseWebSocket(victim.ws, 1008, "Pre-auth slot reclaimed")
  }

  return openAcceptedUserSocket(context, (server) => {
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
  })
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
    if (isPreAuthUser) safeCloseWebSocket(ws, 1008, "Not authenticated")
    return
  }
  if (!isMachine) {
    const limit = isPreAuthUser ? MAX_UNAUTH_USER_FRAME_BYTES : MAX_AUTH_USER_FRAME_BYTES
    if (message.length > limit || (message.length * 3 > limit && utf8ByteLength(message) > limit)) {
      safeCloseWebSocket(ws, 1009, "Message too big")
      return
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(message)
  } catch {
    safeCloseWebSocket(ws, 1008, "Invalid JSON")
    return
  }

  if (isPreAuthUser) {
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || (parsed as Record<string, unknown>).type !== "auth") {
      safeCloseWebSocket(ws, 1008, "Not authenticated")
      return
    }
  }

  if (originalState?.type === "user" && originalState.authenticated && !isCurrentBusinessSocket(context, ws, originalState)) return
  if (originalState?.type === "user" && originalState.authenticated && isUserWsClientActivityFrame(parsed)) {
    if (originalState.clientKind === "desktop" && !originalState.sessionId?.startsWith(SDK_WS_SESSION_PREFIX)) {
      const nextState: ConnectionState = { ...originalState }
      if (parsed.active) nextState.desktopActiveUntil = Date.now() + DESKTOP_ACTIVE_TTL_MS
      else delete nextState.desktopActiveUntil
      ws.serializeAttachment(nextState)
    }
    return
  }
  if (originalState?.type === "user" && originalState.authenticated && isUserWsDesktopRoleFrame(parsed)) {
    if (originalState.clientKind === "desktop" && !originalState.sessionId?.startsWith(SDK_WS_SESSION_PREFIX)) {
      ws.serializeAttachment({ ...originalState, desktopOwnerRole: parsed.role } as ConnectionState)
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
      safeCloseWebSocket(ws, 1008, "Not authenticated")
      return
    }
    if (state.type === "user" && isUserWsConnectionPing(parsed)) {
      if (
        safeSendWebSocket(ws, JSON.stringify({ type: "connection.pong", nonce: parsed.nonce }))
        && sessionRefresh === "ok"
      ) {
        retainBackground(context, renewSocketRoomsIfDue(context, ws, state))
      }
    }
    return
  }

  if (state?.type === "community-machine") {
    if (!state.authenticated) return
    await handleCommunityMachineMessage(parsed)
    return
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || typeof (parsed as Record<string, unknown>).type !== "string") return

  const msg = parsed as { type: string; token?: string; communityContract?: unknown; clientKind?: unknown }

  if (msg.type === "auth") {
    if (state?.type === "user" && state.authenticated) {
      if (!state.targetUserId || state.userId !== state.targetUserId) {
        ws.serializeAttachment({ ...state, authenticated: false } as ConnectionState)
        safeCloseWebSocket(ws, 1008, "Unauthorized")
      }
      return
    }
    if (!msg.token) {
      recordWsAuthAnalytics(context.env, "error", { errorCode: "missing_token" })
      safeCloseWebSocket(ws, 1008, "Unauthorized")
      return
    }
    const authStartedAt = Date.now()
    const identity = await validateToken(context, msg.token)
    if (!identity) {
      recordWsAuthAnalytics(context.env, "error", { errorCode: "invalid_token", durationMs: Date.now() - authStartedAt })
      context.log.warn("websocket auth failed")
      safeCloseWebSocket(ws, 1008, "Unauthorized")
      return
    }
    const { userId } = identity
    const targetUserId = state?.type === "user" ? state.targetUserId : undefined
    if (!targetUserId || userId !== targetUserId) {
      recordWsAuthAnalytics(context.env, "error", { actorId: userId, errorCode: "target_mismatch", durationMs: Date.now() - authStartedAt })
      context.log.warn("user websocket target mismatch", {
        source: "auth",
        targetUserId: targetUserId ?? null,
        authenticatedUserId: userId,
      })
      safeCloseWebSocket(ws, 1008, "Unauthorized")
      return
    }
    if (msg.communityContract !== BUSINESS_SCHEMA_VERSION) {
      recordWsAuthAnalytics(context.env, "error", {
        actorId: userId,
        errorCode: "contract_mismatch",
        durationMs: Date.now() - authStartedAt,
      })
      safeSendWebSocket(ws, JSON.stringify({
        type: "auth.error",
        error: "Unsupported community contract",
        communityContract: BUSINESS_SCHEMA_VERSION,
      }))
      safeCloseWebSocket(ws, 1008, "Unsupported community contract")
      return
    }
    finalizeAuthenticatedUserSocket(context, ws, identity, targetUserId, msg.clientKind, isPreAuthUser, authStartedAt)
    return
  }

  if (!state.authenticated) {
    safeCloseWebSocket(ws, 1008, "Not authenticated")
    return
  }

  if (sessionRefresh === "transient-error") return

  if (state.type === "user" && !isCurrentBusinessSocket(context, ws, state)) return
  if (state.type === "user" && msg.type.startsWith("community:") && (parsed as Record<string, unknown>).schemaVersion !== BUSINESS_SCHEMA_VERSION) {
    safeCloseWebSocket(ws, 1008, "Unsupported community contract")
    return
  }
  if (state.type === "user") {
    if (await handleOwnerDeviceWsFrame(context, ws, state, parsed as Record<string, unknown>, message)) return
    if (await handleUserAgentInterrupt(context, state, parsed, ws)) return
    if (msg.type === COMMUNITY_BOT_RUNTIME_RESYNC_EVENT) {
      retainBackground(context, sendOwnedBotRuntimeSnapshot(context, ws, state.userId, { source: "resync" }))
      return
    }
    const focusSet = handleClientFocusSet(context, ws, state, parsed)
    if (focusSet) {
      await focusSet
      return
    }
    if (state.sdkReadOnly) return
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
    try { ws.serializeAttachment({ ...state, authenticated: false }) } catch { }
    await handleCommunityMachineClose(state)
  }
}

export async function handleWebSocketError(
  context: WsDurableContext,
  ws: WebSocket,
  error: unknown,
  handleCommunityMachineClose: (state: CommunityMachineConnectionState) => Promise<void>,
): Promise<void> {
  context.log.error("websocket error", { err: error instanceof Error ? error : String(error) })
  const state = ws.deserializeAttachment() as ConnectionState | null | undefined
  const isAuthenticatedMachine = state?.type === "community-machine" && state.authenticated
  if (isAuthenticatedMachine) {
    try { ws.serializeAttachment({ ...state, authenticated: false }) } catch { }
  }
  if (state?.type === "user") {
    await deactivateUserSocket(context, ws)
    if (!state.authenticated) {
      await syncUserAuthAlarm(context, ws).catch(() => { })
    }
  }
  safeCloseWebSocket(ws, 1011, "Internal error")
  if (isAuthenticatedMachine) {
    await handleCommunityMachineClose(state)
  }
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

async function validateSessionToken(context: WsDurableContext, token: string) {
  const session = await withD1Retry(
    () => queries.session.getValidSessionWithIdentity(createPrimaryDb(context.env.DB), token),
    { route: "ws-do:user-auth-session" },
  )
  return session ? { ...session, expiresAtMs: Date.parse(session.expiresAt), sdkReadOnly: false } : null
}

async function validateToken(context: WsDurableContext, token: string) {
  if (!token.startsWith(SDK_WS_TICKET_PREFIX)) return validateSessionToken(context, token)
  const claims = await verifySdkWsTicket(token, context.env.ALOOK_INTERNAL_TOKEN)
  if (!claims) return null
  const active = await loadActiveSdkAccessCode(context, claims.codeId, claims.userId, "ws-do:user-auth-sdk")
  if (!active || (claims.canWrite && !active.canWrite)) return null
  return {
    userId: active.userId,
    name: active.name,
    discriminator: active.discriminator,
    sessionId: `${SDK_WS_SESSION_PREFIX}${active.codeId}`,
    expiresAtMs: active.expiresAtMs,
    sdkReadOnly: !claims.canWrite,
  }
}
