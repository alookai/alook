import { SDK_WS_SESSION_PREFIX } from "@alook/shared"
import { createDb, queries, withD1Retry } from "@alook/shared/db"
import { safeCloseWebSocket, type ConnectionState, type UserConnectionState, type WsDurableContext } from "./internal"
import { createPrimaryDb } from "./typing-fanout"

export const USER_SESSION_CHECK_INTERVAL_MS = 60_000

export type SessionRefreshResult = "ok" | "revoked" | "transient-error"

type SessionLookupOutcome =
  | { kind: "ok"; expiresAtMs: number; sdkCanWrite?: boolean }
  | { kind: "revoked" }
  | { kind: "transient-error" }

export interface UserSessionRefreshHooks {
  readonly isCurrentBusinessSocket: (context: WsDurableContext, ws: WebSocket, state: UserConnectionState) => boolean
  readonly deactivateUserSocket: (context: WsDurableContext, ws: WebSocket) => Promise<void>
}

const sessionRefreshInFlightByCtx = new WeakMap<DurableObjectState, Map<string, Promise<SessionLookupOutcome>>>()

function parseExpiryMsOrInfinity(expiresAt: string | null): number {
  if (!expiresAt) return Number.MAX_SAFE_INTEGER
  const parsed = Date.parse(expiresAt)
  return Number.isFinite(parsed) ? parsed : 0
}

export async function loadActiveSdkAccessCode(
  context: WsDurableContext,
  codeId: string,
  userId: string,
  route: string,
) {
  const active = await withD1Retry(
    () => queries.automation.getActiveSdkAccessCode(createPrimaryDb(context.env.DB), codeId, userId),
    { route },
  )
  if (!active || !active.canRead) return null
  const expiresAtMs = parseExpiryMsOrInfinity(active.expiresAt)
  return expiresAtMs > Date.now() ? { ...active, expiresAtMs } : null
}

function lookupSessionSingleFlight(
  context: WsDurableContext,
  userId: string,
  sessionId: string,
): Promise<SessionLookupOutcome> {
  let inFlight = sessionRefreshInFlightByCtx.get(context.ctx)
  if (!inFlight) {
    inFlight = new Map()
    sessionRefreshInFlightByCtx.set(context.ctx, inFlight)
  }
  const key = `${userId}\0${sessionId}`
  const existing = inFlight.get(key)
  if (existing) return existing
  let settled = false
  let registered = false
  const run = async (): Promise<SessionLookupOutcome> => {
    try {
      if (sessionId.startsWith(SDK_WS_SESSION_PREFIX)) {
        const active = await loadActiveSdkAccessCode(
          context,
          sessionId.slice(SDK_WS_SESSION_PREFIX.length),
          userId,
          "ws-do:user-session-refresh",
        )
        if (!active) return { kind: "revoked" }
        return {
          kind: "ok",
          expiresAtMs: active.expiresAtMs,
          sdkCanWrite: active.canWrite,
        }
      }
      const session = await withD1Retry(
        () => queries.session.getValidSessionByIdForUser(createDb(context.env.DB), sessionId, userId),
        { route: "ws-do:user-session-refresh" },
      )
      return session ? { kind: "ok", expiresAtMs: Date.parse(session.expiresAt) } : { kind: "revoked" }
    } catch (error) {
      context.log.warn("user_session_refresh_failed", { userId, error: String(error) })
      return { kind: "transient-error" }
    } finally {
      settled = true
      if (registered && inFlight.get(key) === promise) inFlight.delete(key)
    }
  }
  const promise = run()
  if (!settled) {
    registered = true
    inFlight.set(key, promise)
  }
  return promise
}

async function revokeExpiredSockets(
  context: WsDurableContext,
  sockets: readonly WebSocket[],
  expectedSessionId: string | undefined,
  deactivateUserSocket: UserSessionRefreshHooks["deactivateUserSocket"],
): Promise<void> {
  const deactivations: Promise<void>[] = []
  const toClose: WebSocket[] = []
  for (const ws of sockets) {
    const current = ws.deserializeAttachment() as ConnectionState
    if (current?.type !== "user" || current.sessionId !== expectedSessionId) continue
    toClose.push(ws)
    if (current.sessionId && (!current.targetUserId || current.userId === current.targetUserId)) {
      deactivations.push(deactivateUserSocket(context, ws))
    } else {
      ws.serializeAttachment({ ...current, authenticated: false })
    }
  }
  if (deactivations.length > 0) await Promise.all(deactivations)
  for (const ws of toClose) {
    safeCloseWebSocket(ws, 1008, "Session expired or revoked")
  }
}

export async function refreshSockets(
  context: WsDurableContext,
  candidates: readonly WebSocket[],
  hooks: UserSessionRefreshHooks,
  unverifiedSockets?: Set<WebSocket>,
): Promise<SessionRefreshResult> {
  const now = Date.now()
  const bySession = new Map<string, { userId: string; sessionId: string; sockets: WebSocket[] }>()
  const missingSessionSockets: WebSocket[] = []
  for (const ws of candidates) {
    const state = ws.deserializeAttachment() as ConnectionState
    if (state?.type !== "user" || !state.authenticated) continue
    if (!hooks.isCurrentBusinessSocket(context, ws, state) || (state.sessionValidUntil ?? 0) > now) continue
    if (!state.sessionId) {
      missingSessionSockets.push(ws)
      continue
    }
    const key = `${state.userId}\0${state.sessionId}`
    const group = bySession.get(key)
    if (group) group.sockets.push(ws)
    else bySession.set(key, { userId: state.userId, sessionId: state.sessionId, sockets: [ws] })
  }
  if (missingSessionSockets.length > 0) {
    await revokeExpiredSockets(context, missingSessionSockets, undefined, hooks.deactivateUserSocket)
    if (bySession.size === 0) return "revoked"
  }
  const outcomes = await Promise.all([...bySession.values()].map(async ({ userId, sessionId, sockets }): Promise<SessionRefreshResult> => {
    const outcome = await lookupSessionSingleFlight(context, userId, sessionId)
    if (outcome.kind === "ok") {
      const validUntil = Math.min(Date.now() + USER_SESSION_CHECK_INTERVAL_MS, outcome.expiresAtMs)
      const downgraded: WebSocket[] = []
      for (const ws of sockets) {
        const current = ws.deserializeAttachment() as ConnectionState
        if (current?.type !== "user" || !current.authenticated || current.sessionId !== sessionId) continue
        if (outcome.sdkCanWrite === false && !current.sdkReadOnly) {
          downgraded.push(ws)
        } else {
          ws.serializeAttachment({ ...current, sessionValidUntil: validUntil })
        }
      }
      if (downgraded.length > 0) {
        await revokeExpiredSockets(context, downgraded, sessionId, hooks.deactivateUserSocket)
        if (downgraded.length === sockets.length) return "revoked"
      }
      return "ok"
    }
    if (outcome.kind === "transient-error") {
      if (unverifiedSockets) {
        for (const ws of sockets) {
          const current = ws.deserializeAttachment() as ConnectionState
          if (current?.type === "user" && current.authenticated && current.sessionId === sessionId) {
            unverifiedSockets.add(ws)
          }
        }
      }
      return "transient-error"
    }
    await revokeExpiredSockets(context, sockets, sessionId, hooks.deactivateUserSocket)
    return "revoked"
  }))
  let result: SessionRefreshResult = missingSessionSockets.length > 0 ? "revoked" : "ok"
  for (const outcome of outcomes) {
    if (outcome === "transient-error") return "transient-error"
    if (outcome === "revoked") result = "revoked"
  }
  return result
}
