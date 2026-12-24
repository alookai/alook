"use client"
import { requestBusinessSchemaUpdate } from "@/lib/business-schema-lifecycle"
import { useEffect, useRef, useCallback } from "react"
import {
  COMMUNITY_CONTRACT_VERSION,
  COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES,
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  communityBrowserEventBatchType,
  isCommunityBrowserEventBatchCandidate,
  isCommunityEventCandidate,
  isUserWsConnectionPong,
  type CommunityContract,
  type CommunityWsEvent,
} from "@alook/shared"
import { recordClientErrorBreadcrumb } from "@/lib/client-errors"
import { analyticsNowMs, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED, type CommunityWsLifecycleRecoveryTrigger } from "@/lib/community/ws/ws-connection-types"
import { createDesktopWsActivityReporter, resolveUserWsClientKind, type DesktopWsActivityReporter } from "@/lib/desktop-ws-activity"
import { isLocalServiceEnvironment, resolveLocalDefaultWsPort } from "@/lib/utils"
import { websocketUrl } from "@/lib/websocket-url"
import { authClient } from "@/lib/auth-client"
import { listenNativeWindowLifecycle } from "@/lib/native-window-lifecycle"
import {
  currentSdkWsSession,
  isBrowserOffline,
  isCurrentWsAccount,
  isPageHidden,
  isWsCredentialRejection,
  reconcileOnlineManager,
  reportDroppedFrame,
  runLifecycleCallback,
} from "./use-user-ws-helpers"

const useLocalServices = isLocalServiceEnvironment()
const WS_RECONNECT_INIT = Number(process.env.NEXT_PUBLIC_WS_RECONNECT_DELAY_MS) || 1000
const WS_RECONNECT_MAX = Number(process.env.NEXT_PUBLIC_WS_RECONNECT_MAX_DELAY_MS) || 30_000
const WS_TOKEN_TIMEOUT_MS = Number(process.env.NEXT_PUBLIC_WS_TOKEN_TIMEOUT_MS) || 10_000
export const WS_CONNECTION_VALIDATION_TIMEOUT_MS = Number(process.env.NEXT_PUBLIC_WS_CONNECT_TIMEOUT_MS) || 10_000
export const WS_FOREGROUND_VALIDATION_TIMEOUT_MS = 2_500
export const WS_LONG_SUSPEND_RECONNECT_MS = 45_000
export const WS_FOREGROUND_SENTINEL_INTERVAL_MS = 10_000
export const WS_FOREGROUND_SUSPENSION_GAP_MS = 30_000
export const WS_ROOM_RENEW_INTERVAL_MS = 10 * 60 * 1000

type PendingConnectionValidation = {
  ws: WebSocket
  generation: number
  nonce: string
  timeout: ReturnType<typeof setTimeout>
}

type PendingTokenAttempt = {
  controller: AbortController
  generation: number
}

type CredentialRetry = {
  rejectedSessionId: string | null
  refreshUsed: boolean
  stopped: boolean
  refetchUsed: boolean
}

export type WsMessageIncoming = CommunityWsEvent & { [key: string]: unknown }

export type UserWsConnectionPhase = "authenticated" | "reconnecting" | "suspended" | "offline"

export type UseUserWsOptions = {
  viewerUserId?: string | null
  communityContract?: CommunityContract
  onReconnect?: (info: { reconnectDurationMs: number }) => void | Promise<void>
  onDisconnect?: () => void | Promise<void>
  onAuthenticated?: () => void | Promise<void>
  onInitialAuthenticated?: () => void | Promise<void>
  onForeground?: (info?: { willReconnect?: boolean }) => void | Promise<void>
  onConnectionStateChange?: (phase: UserWsConnectionPhase) => void | Promise<void>
}

export function useUserWs(
  onMessage: (msg: WsMessageIncoming, assertCurrent?: () => void, communityContract?: CommunityContract) => void | Promise<void>,
  options?: UseUserWsOptions,
): { send: (msg: object) => void; reconnectNow: () => void } {
  const viewerUserId = options?.viewerUserId
  const previousViewerRef = useRef(viewerUserId)
  const wsPortRef = useRef(resolveLocalDefaultWsPort())
  const credentialRetryRef = useRef<CredentialRetry>({
    rejectedSessionId: null, refreshUsed: false, stopped: false, refetchUsed: false,
  })
  const wsRef = useRef<WebSocket | null>(null)
  const reconnectDelay = useRef(WS_RECONNECT_INIT)
  const reconnectAttemptRef = useRef(0)
  const onMessageRef = useRef(onMessage)
  const requestedCommunityContractRef = useRef(options?.communityContract ?? COMMUNITY_CONTRACT_VERSION)
  const onReconnectRef = useRef(options?.onReconnect)
  const onDisconnectRef = useRef(options?.onDisconnect)
  const onAuthenticatedRef = useRef(options?.onAuthenticated)
  const onInitialAuthenticatedRef = useRef(options?.onInitialAuthenticated)
  const onForegroundRef = useRef(options?.onForeground)
  const onConnectionStateChangeRef = useRef(options?.onConnectionStateChange)
  const lastConnectionPhaseRef = useRef<UserWsConnectionPhase | null>(null)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingTokenRef = useRef<PendingTokenAttempt | null>(null)
  const tokenTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const connectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const connectStartedAtRef = useRef(0)
  const connectTelemetryRef = useRef<{ generation: number; startedAt: number; surface: "initial" | "reconnect" } | null>(null)
  const hasAuthenticatedBeforeRef = useRef(false)
  const authenticatedGenerationRef = useRef<number | null>(null)
  const disconnectedAtRef = useRef<number | null>(null)
  const lastMessageAtRef = useRef(0)
  const lastRoomRenewPingAtRef = useRef(0)
  const pingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const livenessIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const connectionGenerationRef = useRef(0)
  const connectionValidationRef = useRef<PendingConnectionValidation | null>(null)
  const connectionValidationNeededRef = useRef(isPageHidden())
  const suspendedAtRef = useRef<number | null>(null)
  const frozenRef = useRef(false)
  const nativeSuspendedRef = useRef(false)
  const isBackground = useCallback(() => isPageHidden() || nativeSuspendedRef.current, [])
  const sentinelIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const lastSentinelTickAtRef = useRef(0)
  const offlineRef = useRef(isBrowserOffline())
  const offlineCleanupAppliedRef = useRef(false)
  const isOffline = useCallback(() => {
    if (!isBrowserOffline()) return false
    offlineRef.current = true
    return true
  }, [])

  useEffect(() => {
    onMessageRef.current = onMessage
    requestedCommunityContractRef.current = options?.communityContract ?? COMMUNITY_CONTRACT_VERSION
  }, [onMessage, options?.communityContract])

  useEffect(() => {
    onReconnectRef.current = options?.onReconnect
  }, [options?.onReconnect])

  useEffect(() => {
    onDisconnectRef.current = options?.onDisconnect
    onAuthenticatedRef.current = options?.onAuthenticated
    onInitialAuthenticatedRef.current = options?.onInitialAuthenticated
    onForegroundRef.current = options?.onForeground
    onConnectionStateChangeRef.current = options?.onConnectionStateChange
  }, [
    options?.onAuthenticated, options?.onInitialAuthenticated, options?.onForeground,
    options?.onConnectionStateChange, options?.onDisconnect,
  ])

  const connectRef = useRef<(() => Promise<void>) | null>(null)
  const activityReporterRef = useRef<DesktopWsActivityReporter | null>(null)

  const publishConnectionPhase = useCallback((phase: UserWsConnectionPhase) => {
    if (lastConnectionPhaseRef.current === phase) return
    lastConnectionPhaseRef.current = phase
    runLifecycleCallback("connection-state", () =>
      onConnectionStateChangeRef.current?.(phase))
  }, [])

  const ownsConnection = useCallback((ws: WebSocket, generation: number) => (
    ws === wsRef.current && generation === connectionGenerationRef.current
    && isCurrentWsAccount(viewerUserId)
  ), [viewerUserId])

  const ownsAuthenticatedConnection = useCallback((ws: WebSocket, generation: number) => (
    ownsConnection(ws, generation)
    && authenticatedGenerationRef.current === generation
    && ws.readyState === WebSocket.OPEN
  ), [ownsConnection])

  const clearConnectionValidation = useCallback(() => {
    const pending = connectionValidationRef.current
    connectionValidationRef.current = null
    if (pending) clearTimeout(pending.timeout)
  }, [])

  const abortPendingToken = useCallback(() => {
    const attempt = pendingTokenRef.current
    pendingTokenRef.current = null
    if (attempt) {
      attempt.controller.abort()
    }
    if (tokenTimeoutRef.current !== null) {
      clearTimeout(tokenTimeoutRef.current)
      tokenTimeoutRef.current = null
    }
  }, [])

  const clearWsConnectTelemetry = useCallback(() => {
    connectTelemetryRef.current = null
  }, [])

  const finishWsConnectTelemetry = useCallback((
    generation: number,
    outcome: "ok" | "error" | "timeout",
    errorCode?: string,
  ) => {
    const attempt = connectTelemetryRef.current
    if (!attempt || attempt.generation !== generation) return
    connectTelemetryRef.current = null
    trackAnalyticsEvent({
      kind: "operation",
      name: "ws.connect",
      surface: attempt.surface,
      outcome,
      ...(errorCode ? { errorCode } : {}),
      durationMs: Math.max(0, analyticsNowMs() - attempt.startedAt),
    })
  }, [])

  const closeSocket = useCallback((ws: WebSocket) => {
    ws.close()
  }, [])

  const stopHeartbeat = useCallback(() => {
    if (pingIntervalRef.current) { clearInterval(pingIntervalRef.current); pingIntervalRef.current = null }
    if (livenessIntervalRef.current) { clearInterval(livenessIntervalRef.current); livenessIntervalRef.current = null }
  }, [])

  const retireSocket = useCallback((reportDisconnect: boolean) => {
    const ws = wsRef.current
    const disconnected = reportDisconnect && authenticatedGenerationRef.current !== null
    wsRef.current = null
    clearConnectionValidation()
    activityReporterRef.current?.onSocketClosed()
    if (disconnected) {
      authenticatedGenerationRef.current = null
      disconnectedAtRef.current ??= Date.now()
    }
    stopHeartbeat()
    if (connectTimeoutRef.current !== null) { clearTimeout(connectTimeoutRef.current); connectTimeoutRef.current = null }
    if (ws) closeSocket(ws)
    if (disconnected) runLifecycleCallback("disconnect", onDisconnectRef.current)
  }, [clearConnectionValidation, closeSocket, stopHeartbeat])

  const stopCredentialRetry = useCallback(() => {
    const retry = credentialRetryRef.current
    retry.stopped = true
    retireSocket(true)
    if (viewerUserId === undefined || retry.refetchUsed) return
    retry.refetchUsed = true
    void authClient.$store.atoms.session.get().refetch({ query: { disableCookieCache: true } }).catch(() => {
      console.warn("[ws] session refetch failed")
    })
  }, [retireSocket, viewerUserId])

  const scheduleReconnect = useCallback((generation: number) => {
    if (generation !== connectionGenerationRef.current) return
    if (credentialRetryRef.current.stopped || !isCurrentWsAccount(viewerUserId)) return
    if (isBackground() || isOffline() || frozenRef.current) return
    const windowMs = Math.min(reconnectDelay.current, WS_RECONNECT_MAX)
    const delayMs = Math.floor(Math.random() * windowMs)
    const attempt = reconnectAttemptRef.current + 1
    reconnectAttemptRef.current = attempt
    reconnectDelay.current = Math.min(windowMs * 2, WS_RECONNECT_MAX)

    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null
      if (
        generation !== connectionGenerationRef.current
        || isBackground()
        || isOffline()
        || frozenRef.current
      ) return
      void connectRef.current?.()
    }, delayMs)
  }, [isBackground, isOffline, viewerUserId])

  const recoverTimedOutConnection = useCallback((
    ws: WebSocket,
    generation: number,
    immediate = false,
  ) => {
    if (!ownsConnection(ws, generation)) return
    retireSocket(true)
    if (generation !== connectionGenerationRef.current || !isCurrentWsAccount(viewerUserId)) return
    publishConnectionPhase(isBackground() || frozenRef.current ? "suspended" : "reconnecting")
    if (generation !== connectionGenerationRef.current || !isCurrentWsAccount(viewerUserId)) return
    if (
      immediate
      && !credentialRetryRef.current.stopped
      && !isBackground()
      && !isOffline()
      && !frozenRef.current
    ) {
      reconnectDelay.current = WS_RECONNECT_INIT
      reconnectAttemptRef.current = 0
      void connectRef.current?.()
      return
    }
    scheduleReconnect(generation)
  }, [isBackground, isOffline, ownsConnection, publishConnectionPhase, retireSocket, scheduleReconnect, viewerUserId])

  const startHeartbeat = useCallback((ws: WebSocket, generation: number) => {
    stopHeartbeat()
    if (
      isBackground()
      || isOffline()
      || frozenRef.current
      || !ownsAuthenticatedConnection(ws, generation)
    ) return
    lastMessageAtRef.current = Date.now()
    pingIntervalRef.current = setInterval(() => {
      if (
        !isOffline()
        && !isBackground()
        && !frozenRef.current
        && ownsAuthenticatedConnection(ws, generation)
      ) {
        const now = Date.now()
        if (now - lastRoomRenewPingAtRef.current >= WS_ROOM_RENEW_INTERVAL_MS) {
          lastRoomRenewPingAtRef.current = now
          ws.send(JSON.stringify({ type: "connection.ping", nonce: crypto.randomUUID() }))
        } else {
          ws.send("ping")
        }
      }
    }, 25_000)
    livenessIntervalRef.current = setInterval(() => {
      if (
        !isOffline()
        && !isBackground()
        && !frozenRef.current
        && ownsAuthenticatedConnection(ws, generation)
        && Date.now() - lastMessageAtRef.current > 30_000
      ) recoverTimedOutConnection(ws, generation)
    }, 5_000)
  }, [isBackground, isOffline, ownsAuthenticatedConnection, recoverTimedOutConnection, stopHeartbeat])

  const failConnectionValidation = useCallback((
    ws: WebSocket,
    generation: number,
    nonce: string,
  ) => {
    const pending = connectionValidationRef.current
    if (
      !pending
      || pending.ws !== ws
      || pending.generation !== generation
      || pending.nonce !== nonce
      || ws !== wsRef.current
      || generation !== connectionGenerationRef.current
    ) return
    recoverTimedOutConnection(ws, generation, true)
  }, [recoverTimedOutConnection])

  const validateCurrentConnection = useCallback((ws: WebSocket, generation: number) => {
    if (
      isOffline()
      || isBackground()
      || frozenRef.current
      || !ownsAuthenticatedConnection(ws, generation)
    ) return
    const current = connectionValidationRef.current
    if (
      current?.ws === ws
      && current.generation === generation
      && ws === wsRef.current
      && generation === connectionGenerationRef.current
    ) return
    clearConnectionValidation()
    stopHeartbeat()
    const nonce = crypto.randomUUID()
    const pending: PendingConnectionValidation = {
      ws,
      generation,
      nonce,
      timeout: setTimeout(() => {
        failConnectionValidation(ws, generation, nonce)
      }, WS_FOREGROUND_VALIDATION_TIMEOUT_MS),
    }
    connectionValidationRef.current = pending
    try {
      ws.send(JSON.stringify({ type: "connection.ping", nonce }))
    } catch {
      failConnectionValidation(ws, generation, nonce)
    }
  }, [
    clearConnectionValidation,
    failConnectionValidation,
    isBackground,
    isOffline,
    ownsAuthenticatedConnection,
    stopHeartbeat,
  ])

  const connect = useCallback(async () => {
    if (credentialRetryRef.current.stopped || !isCurrentWsAccount(viewerUserId)) return
    if (isBackground() || isOffline() || frozenRef.current) {
      publishConnectionPhase(
        isBackground() || frozenRef.current
          ? "suspended"
          : isOffline()
            ? "offline"
            : "reconnecting",
      )
      return
    }
    if (pendingTokenRef.current) return
    suspendedAtRef.current = null
    const previousGeneration = connectionGenerationRef.current
    publishConnectionPhase("reconnecting")
    if (
      pendingTokenRef.current
      || previousGeneration !== connectionGenerationRef.current
      || isBackground()
      || isOffline()
      || frozenRef.current
      || !isCurrentWsAccount(viewerUserId)
    ) return
    const generation = previousGeneration + 1
    connectionGenerationRef.current = generation
    connectTelemetryRef.current = {
      generation,
      startedAt: analyticsNowMs(),
      surface: hasAuthenticatedBeforeRef.current ? "reconnect" : "initial",
    }
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    const currentSession = currentSdkWsSession(viewerUserId)
    const canReuseSession = hasAuthenticatedBeforeRef.current || !useLocalServices
      || Number(window.location.port) === resolveLocalDefaultWsPort(useLocalServices)
    const sdkSession = canReuseSession
      && currentSession?.session.id !== credentialRetryRef.current.rejectedSessionId
      ? currentSession : undefined
    let userId: string
    let authToken: string
    let wsPort = wsPortRef.current
    if (sdkSession) {
      userId = sdkSession.user.id
      authToken = sdkSession.session.token
    } else {
      const tokenController = new AbortController()
      const tokenAttempt: PendingTokenAttempt = {
        controller: tokenController,
        generation,
      }
      pendingTokenRef.current = tokenAttempt
      let tokenTimedOut = false
      tokenTimeoutRef.current = setTimeout(() => {
        if (pendingTokenRef.current !== tokenAttempt) return
        tokenTimedOut = true
        pendingTokenRef.current = null
        tokenTimeoutRef.current = null
        tokenController.abort()
        finishWsConnectTelemetry(generation, "timeout", "token_timeout")
        scheduleReconnect(generation)
      }, WS_TOKEN_TIMEOUT_MS)
      const retry = credentialRetryRef.current
      const refresh = Boolean(retry.rejectedSessionId) && !retry.refreshUsed
      if (refresh) retry.refreshUsed = true
      try {
        const res = await fetch(refresh ? "/api/ws/token?refresh=1" : "/api/ws/token", { signal: tokenController.signal })
        if (
          pendingTokenRef.current !== tokenAttempt
          || generation !== connectionGenerationRef.current
          || isOffline()
          || !isCurrentWsAccount(viewerUserId)
        ) return
        if (!res.ok) {
          console.warn("[ws] token fetch failed:", res.status)
          finishWsConnectTelemetry(generation, "error", `http_${res.status}`)
          if (viewerUserId !== undefined && (res.status === 401 || res.status === 403)) stopCredentialRetry()
          else scheduleReconnect(generation)
          return
        }
        const body = await res.json() as { userId: string; token: string; wsPort?: number }
        if (
          pendingTokenRef.current !== tokenAttempt
          || generation !== connectionGenerationRef.current
          || isOffline()
          || !isCurrentWsAccount(viewerUserId)
        ) return
        if (viewerUserId !== undefined && body.userId !== viewerUserId) {
          finishWsConnectTelemetry(generation, "error", "viewer_mismatch")
          stopCredentialRetry()
          return
        }
        userId = body.userId
        authToken = body.token
        if (body.wsPort) wsPort = body.wsPort
        wsPortRef.current = wsPort
      } catch (err) {
        if (
          pendingTokenRef.current !== tokenAttempt
          || generation !== connectionGenerationRef.current
          || isOffline()
          || !isCurrentWsAccount(viewerUserId)
        ) return
        if (tokenController.signal.aborted || tokenTimedOut) return
        console.warn("[ws] token fetch error:", err)
        finishWsConnectTelemetry(generation, "error", "token_fetch_failed")
        scheduleReconnect(generation)
        return
      } finally {
        if (pendingTokenRef.current === tokenAttempt) {
          if (tokenTimeoutRef.current !== null) {
            clearTimeout(tokenTimeoutRef.current)
            tokenTimeoutRef.current = null
          }
          pendingTokenRef.current = null
        }
      }
    }

    if (generation !== connectionGenerationRef.current || isOffline() || !isCurrentWsAccount(viewerUserId)) return

    const wsBaseUrl = useLocalServices
      ? websocketUrl("user", { local: true, port: wsPort })
      : websocketUrl("user", { local: false, origin: location.origin })
    const url = `${wsBaseUrl}?userId=${userId}`

    let protocolRejection: "reconnect" | "stop" | undefined

    let communityContract: CommunityContract = COMMUNITY_CONTRACT_VERSION
    const requestedCommunityContract = requestedCommunityContractRef.current
    let communityAdmission = Promise.resolve()
    let pendingAdmissions = 0
    let ws: WebSocket
    try {
      if (generation !== connectionGenerationRef.current || isOffline() || !isCurrentWsAccount(viewerUserId)) return
      retireSocket(true)
      if (generation !== connectionGenerationRef.current || isOffline() || !isCurrentWsAccount(viewerUserId)) return
      ws = new WebSocket(url)
    } catch (err) {
      if (generation !== connectionGenerationRef.current) return

      console.warn("[ws] WebSocket creation failed:", err)
      finishWsConnectTelemetry(generation, "error", "ws_create_failed")
      scheduleReconnect(generation)
      return
    }
    wsRef.current = ws
    connectStartedAtRef.current = Date.now()
    connectTimeoutRef.current = setTimeout(() => {
      if (!ownsConnection(ws, generation)) return
      finishWsConnectTelemetry(generation, "timeout", "connect_timeout")
      recoverTimedOutConnection(ws, generation)
    }, WS_CONNECTION_VALIDATION_TIMEOUT_MS)

    const rejectCommunityContract = (version: unknown) => {
      const peerVersion = typeof version === "number" && Number.isSafeInteger(version) && version > 0 ? version : undefined
      protocolRejection = peerVersion !== undefined && peerVersion < COMMUNITY_CONTRACT_VERSION ? "reconnect" : "stop"
      if (peerVersion !== undefined && peerVersion > COMMUNITY_CONTRACT_VERSION) requestBusinessSchemaUpdate(peerVersion)
      ws.close()
    }

    ws.onopen = () => {
      if (!ownsConnection(ws, generation)) return
      if (isOffline()) {
        closeSocket(ws)
        return
      }

      try {
        ws.send(JSON.stringify({
          type: "auth",
          token: authToken,
          communityContract: requestedCommunityContract,
          clientKind: resolveUserWsClientKind(),
        }))
      } catch {
        closeSocket(ws)
      }
    }

    ws.onmessage = (e) => {
      if (!ownsConnection(ws, generation) || isOffline()) return
      lastMessageAtRef.current = Date.now()
      if (typeof e.data !== "string") {
        reportDroppedFrame("invalid-json")
        return
      }
      if (e.data === "pong") return
      let parsed: unknown
      try {
        parsed = JSON.parse(e.data)
      } catch {
        reportDroppedFrame("invalid-json")
        return
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        reportDroppedFrame("non-object")
        return
      }
      const msg = parsed as Record<string, unknown>
      if (msg.type === "auth.error") {
        rejectCommunityContract(msg.communityContract)
        return
      }
      if (typeof msg.type !== "string" || msg.type.length === 0) {
        reportDroppedFrame("missing-type", msg)
        return
      }
      if (msg.type === "connection.pong") {
        const pending = connectionValidationRef.current
        if (
          isUserWsConnectionPong(msg)
          && pending?.ws === ws
          && pending.generation === generation
          && pending.nonce === msg.nonce
          && authenticatedGenerationRef.current === generation
        ) {
          const disconnectedAt = disconnectedAtRef.current
          clearConnectionValidation()
          publishConnectionPhase("authenticated")
          if (
            isOffline()
            || !ownsAuthenticatedConnection(ws, generation)
          ) return
          reconcileOnlineManager()
          if (disconnectedAt !== null) {
            disconnectedAtRef.current = null
            runLifecycleCallback("reconnect", () =>
              onReconnectRef.current?.({
                reconnectDurationMs: Math.max(0, Date.now() - disconnectedAt),
              }))
            if (isOffline() || !ownsAuthenticatedConnection(ws, generation)) return
          }
          startHeartbeat(ws, generation)
        }
        return
      }
      if (msg.type === "auth.ok") {
        if (authenticatedGenerationRef.current === generation) {
          reportDroppedFrame("duplicate-auth-ok", msg)
          return
        }
        const confirmed = msg.communityContract
        if (confirmed !== COMMUNITY_CONTRACT_VERSION || confirmed !== requestedCommunityContract) {
          reportDroppedFrame("invalid-payload", msg)
          rejectCommunityContract(confirmed)
          return
        }
        communityContract = confirmed

        authenticatedGenerationRef.current = generation
        finishWsConnectTelemetry(generation, "ok")
        if (connectTimeoutRef.current !== null) {
          clearTimeout(connectTimeoutRef.current)
          connectTimeoutRef.current = null
        }
        const isReconnect = hasAuthenticatedBeforeRef.current
        hasAuthenticatedBeforeRef.current = true
        const reconnectDurationMs = disconnectedAtRef.current === null
          ? 0
          : Math.max(0, Date.now() - disconnectedAtRef.current)
        disconnectedAtRef.current = null
        publishConnectionPhase("authenticated")
        if (!ownsAuthenticatedConnection(ws, generation) || isOffline()) return
        reconcileOnlineManager()
        runLifecycleCallback("authenticated", onAuthenticatedRef.current)
        if (!ownsAuthenticatedConnection(ws, generation) || isOffline()) return
        if (isReconnect) {
          runLifecycleCallback("reconnect", () =>
            onReconnectRef.current?.({ reconnectDurationMs }))
        } else {
          runLifecycleCallback("initial-authenticated", onInitialAuthenticatedRef.current)
        }
        if (!ownsAuthenticatedConnection(ws, generation) || isOffline()) return
        reconnectDelay.current = WS_RECONNECT_INIT
        reconnectAttemptRef.current = 0
        lastRoomRenewPingAtRef.current = Date.now()
        startHeartbeat(ws, generation)
        activityReporterRef.current?.onAuthenticated()
        return
      }
      if (authenticatedGenerationRef.current !== generation) {
        reportDroppedFrame("pre-auth-frame", msg)
        return
      }
      const isCommunityBatch = isCommunityBrowserEventBatchCandidate(msg)
      if (isCommunityEventCandidate(msg) || isCommunityBatch) {
        const maxBytes = isCommunityBatch ? COMMUNITY_BROWSER_EVENT_BATCH_MAX_BYTES : COMMUNITY_BROWSER_EVENT_MAX_BYTES
        const byteCount = typeof e.data === "string" && e.data.length * 3 <= maxBytes
          ? e.data.length
          : new TextEncoder().encode(e.data).byteLength
        if (byteCount > maxBytes) {
          reportDroppedFrame("oversized", msg, byteCount)
          return
        }
      }
      if ((isCommunityBatch && msg.type !== communityBrowserEventBatchType(communityContract))
        || (isCommunityEventCandidate(msg) && !isCommunityBatch && msg.schemaVersion !== communityContract)) {
        reportDroppedFrame("invalid-payload", msg)
        rejectCommunityContract(isCommunityBatch ? (Number(/^community:events\.batch\.v(\d+)$/.exec(msg.type)?.[1]) || msg.schemaVersion) : msg.schemaVersion)
        return
      }

      const callback = onMessageRef.current
      const assertAdmissionCurrent = () => {
        if (!ownsAuthenticatedConnection(ws, generation) || isOffline() || callback !== onMessageRef.current) throw new DOMException("Retired WebSocket admission", "AbortError")
      }
      if (isCommunityBatch || pendingAdmissions > 0) {
        if (pendingAdmissions >= 32) { ws.close(WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED, "Community admission overloaded"); return }
        pendingAdmissions++
        communityAdmission = communityAdmission.then(async () => {
          if (!ownsAuthenticatedConnection(ws, generation) || isOffline() || callback !== onMessageRef.current) return
          await callback(msg as WsMessageIncoming, assertAdmissionCurrent, communityContract)
        }).catch(() => { reportDroppedFrame("invalid-payload", msg) }).finally(() => { pendingAdmissions-- })
        return
      }
      try {
        const callbackResult = callback(msg as WsMessageIncoming, undefined, communityContract)
        if (callbackResult) void callbackResult.catch(() => reportDroppedFrame("invalid-payload", msg))
      } catch {
        console.warn("[ws] message callback threw", {
          type: /^[a-z0-9_.:-]+$/i.test(msg.type) && msg.type.length <= 96 ? msg.type : "unknown",
        })
      }
    }

    ws.onerror = () => {}

    ws.onclose = (event) => {
      if (!ownsConnection(ws, generation)) return
      if (Number.isInteger(event?.code)) recordClientErrorBreadcrumb(`ws:close:${event.code}`)
      const validation = connectionValidationRef.current
      const failedValidation = Boolean(validation?.ws === ws
        && validation.generation === generation)
      if (failedValidation) clearConnectionValidation()
      const wasAuthenticated = authenticatedGenerationRef.current === generation
      wsRef.current = null
      if (wasAuthenticated) {
        authenticatedGenerationRef.current = null
        activityReporterRef.current?.onSocketClosed()
        disconnectedAtRef.current ??= Date.now()
        runLifecycleCallback("disconnect", onDisconnectRef.current)
        if (generation !== connectionGenerationRef.current) return
      }
      stopHeartbeat()
      if (connectTimeoutRef.current !== null) { clearTimeout(connectTimeoutRef.current); connectTimeoutRef.current = null }
      if (!wasAuthenticated) {
        if (isBackground() || frozenRef.current || isOffline()) {
          clearWsConnectTelemetry()
        } else {
          const closeCode = protocolRejection
            ? "contract_mismatch"
            : Number.isInteger(event?.code)
              ? `ws_close_${event.code}`
              : "ws_closed"
          finishWsConnectTelemetry(generation, "error", closeCode)
        }
      }
      if (!wasAuthenticated && viewerUserId !== undefined && !protocolRejection && isWsCredentialRejection(event)) {
        if (sdkSession) credentialRetryRef.current.rejectedSessionId = sdkSession.session.id
        else stopCredentialRetry()
      }
      publishConnectionPhase(
        isBackground() || frozenRef.current
          ? "suspended"
          : isOffline()
            ? "offline"
            : "reconnecting",
      )
      if (generation !== connectionGenerationRef.current) return
      if (protocolRejection === "stop") { credentialRetryRef.current.stopped = true; return }
      if (failedValidation && !isBackground() && !isOffline() && !frozenRef.current) {
        reconnectDelay.current = WS_RECONNECT_INIT
        reconnectAttemptRef.current = 0
        void connectRef.current?.()
      } else {
        scheduleReconnect(generation)
      }
    }
  }, [
    clearConnectionValidation, clearWsConnectTelemetry, closeSocket, finishWsConnectTelemetry,
    isBackground, isOffline, ownsAuthenticatedConnection, ownsConnection, publishConnectionPhase,
    retireSocket, recoverTimedOutConnection, scheduleReconnect, startHeartbeat, stopCredentialRetry,
    stopHeartbeat, viewerUserId,
  ])

  useEffect(() => {
    connectRef.current = connect
  }, [connect])

  const suspendConnection = useCallback((retireAuthenticatedSocket: boolean) => {
    connectionValidationNeededRef.current = true
    suspendedAtRef.current ??= Date.now()
    clearConnectionValidation()
    stopHeartbeat()
    publishConnectionPhase("suspended")
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }

    const generation = connectionGenerationRef.current
    const ws = wsRef.current
    const authenticated = authenticatedGenerationRef.current === generation
    if (!retireAuthenticatedSocket && authenticated && ws?.readyState === WebSocket.OPEN) return

    connectionGenerationRef.current += 1
    clearWsConnectTelemetry()
    abortPendingToken()
    retireSocket(retireAuthenticatedSocket)
  }, [abortPendingToken, clearConnectionValidation, clearWsConnectTelemetry, publishConnectionPhase, retireSocket, stopHeartbeat])

  const suspendForOffline = useCallback(() => {
    offlineRef.current = true
    if (offlineCleanupAppliedRef.current) return
    offlineCleanupAppliedRef.current = true
    connectionValidationNeededRef.current = true
    clearConnectionValidation()
    stopHeartbeat()
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    abortPendingToken()

    const ws = wsRef.current
    const generation = connectionGenerationRef.current
    const retainAuthenticatedSocket = ws
      ? ownsAuthenticatedConnection(ws, generation)
      : false
    if (retainAuthenticatedSocket) {
      disconnectedAtRef.current ??= Date.now()
    } else {
      connectionGenerationRef.current += 1
      clearWsConnectTelemetry()
      retireSocket(true)
    }
    publishConnectionPhase(isBackground() || frozenRef.current ? "suspended" : "offline")
  }, [
    abortPendingToken,
    clearConnectionValidation,
    clearWsConnectTelemetry,
    isBackground,
    ownsAuthenticatedConnection,
    publishConnectionPhase,
    retireSocket,
    stopHeartbeat,
  ])

  const consumeOfflineRecoveryEdge = useCallback(() => {
    if (isBrowserOffline()) {
      suspendForOffline()
      return false
    }
    if (!offlineRef.current && !offlineCleanupAppliedRef.current) return false
    offlineRef.current = false
    offlineCleanupAppliedRef.current = false
    connectionValidationNeededRef.current = true
    reconcileOnlineManager()
    return true
  }, [suspendForOffline])

  const requestForegroundRecovery = useCallback((
    trigger: CommunityWsLifecycleRecoveryTrigger,
    forceValidation: boolean,
    observedSuspendMs?: number,
  ) => {
    consumeOfflineRecoveryEdge()
    if (isOffline()) {
      connectionValidationNeededRef.current = true
      publishConnectionPhase(isBackground() || frozenRef.current ? "suspended" : "offline")
      return
    }
    if (isBackground()) {
      suspendConnection(false)
      return
    }

    frozenRef.current = false
    const recoveryNeeded = forceValidation || connectionValidationNeededRef.current
    if (!recoveryNeeded) return

    if (connectionValidationRef.current) return
    recordClientErrorBreadcrumb(`ws:fg:${trigger}`)
    const suspendedDurationMs = Math.max(suspendedAtRef.current === null ? 0 : Math.max(0, Date.now() - suspendedAtRef.current), observedSuspendMs ?? 0)
    const willReconnect = !pendingTokenRef.current && authenticatedGenerationRef.current === connectionGenerationRef.current && wsRef.current?.readyState === WebSocket.OPEN && suspendedDurationMs >= WS_LONG_SUSPEND_RECONNECT_MS
    if (trigger !== "focus" || connectionValidationNeededRef.current) {
      const cb = onForegroundRef.current
      runLifecycleCallback("foreground", cb ? () => cb(willReconnect ? { willReconnect: true } : undefined) : undefined)
    }
    if (isOffline() || isBackground()) return
    if (pendingTokenRef.current) return
    suspendedAtRef.current = null

    const ws = wsRef.current
    const generation = connectionGenerationRef.current
    const authenticated = authenticatedGenerationRef.current === generation
    const awaitingAuthentication = (
      ws?.readyState === WebSocket.CONNECTING
      || ws?.readyState === WebSocket.OPEN
    )
      && !authenticated
      && Date.now() - connectStartedAtRef.current <= WS_CONNECTION_VALIDATION_TIMEOUT_MS
    if (authenticated && ws?.readyState === WebSocket.OPEN) {
      connectionValidationNeededRef.current = false

      if (suspendedDurationMs >= WS_LONG_SUSPEND_RECONNECT_MS) {
        if (reconnectTimerRef.current !== null) {
          clearTimeout(reconnectTimerRef.current)
          reconnectTimerRef.current = null
        }
        reconnectDelay.current = WS_RECONNECT_INIT
        reconnectAttemptRef.current = 0
        retireSocket(true)
        if (
          generation !== connectionGenerationRef.current
          || isOffline()
          || isBackground()
          || frozenRef.current
          || !isCurrentWsAccount(viewerUserId)
        ) return
        void connectRef.current?.()
        return
      }

      validateCurrentConnection(ws, generation)
      return
    }
    if (awaitingAuthentication) return

    connectionValidationNeededRef.current = false
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    if (suspendedDurationMs >= WS_LONG_SUSPEND_RECONNECT_MS) {
      reconnectDelay.current = WS_RECONNECT_INIT
      reconnectAttemptRef.current = 0
    }
    retireSocket(true)
    if (generation !== connectionGenerationRef.current || isOffline()) return

    void connectRef.current?.()
  }, [
    consumeOfflineRecoveryEdge,
    isBackground,
    isOffline,
    publishConnectionPhase,
    retireSocket,
    suspendConnection,
    validateCurrentConnection,
    viewerUserId,
  ])

  useEffect(() => {
    if (previousViewerRef.current !== viewerUserId) {
      previousViewerRef.current = viewerUserId
      credentialRetryRef.current = { rejectedSessionId: null, refreshUsed: false, stopped: false, refetchUsed: false }
      wsPortRef.current = resolveLocalDefaultWsPort()
      hasAuthenticatedBeforeRef.current = false
      authenticatedGenerationRef.current = null
      disconnectedAtRef.current = null
      suspendedAtRef.current = null
      reconnectDelay.current = WS_RECONNECT_INIT
      reconnectAttemptRef.current = 0
    }
    if (!viewerUserId) return
    return authClient.$store.atoms.session.listen((current, previous) => {
      if (current.isPending || current.error) return
      const sameOwner = current.data?.user?.id === viewerUserId
      const previousSession = previous?.data?.session
      const session = current.data?.session
      const changed = previousSession?.id !== session?.id || previousSession?.token !== session?.token
      if (sameOwner && !changed) return
      if (sameOwner) {
        credentialRetryRef.current = { rejectedSessionId: null, refreshUsed: false, stopped: false, refetchUsed: false }
        if (!previousSession && (wsRef.current || pendingTokenRef.current)) return
      } else credentialRetryRef.current.stopped = true
      connectionGenerationRef.current += 1
      clearWsConnectTelemetry()
      abortPendingToken()
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      retireSocket(true)
      if (sameOwner) void connectRef.current?.()
    })
  }, [abortPendingToken, clearWsConnectTelemetry, retireSocket, viewerUserId])

  useEffect(() => {
    const mountedAt = Date.now()
    lastSentinelTickAtRef.current = mountedAt
    if (isPageHidden()) suspendedAtRef.current ??= mountedAt
    const activityReporter = createDesktopWsActivityReporter({
      clientKind: resolveUserWsClientKind(),
      initialBackground: isBackground(),
      getAuthenticatedSocket: () => {
        const ws = wsRef.current
        return ws && ownsAuthenticatedConnection(ws, connectionGenerationRef.current) && !isOffline() ? ws : null
      },
    })
    activityReporterRef.current = activityReporter
    const unlistenNative = listenNativeWindowLifecycle({
      suspended: () => {
        nativeSuspendedRef.current = true
        activityReporter.setBackground(true)
        suspendConnection(false)
      },
      resumed: () => {
        nativeSuspendedRef.current = false
        activityReporter.setBackground(isBackground())
        requestForegroundRecovery("resume", true)
      },
    })
    void connect()
    const onVisibilityChange = () => {
      activityReporter.setBackground(isBackground())
      if (isBackground()) {
        suspendConnection(false)
        return
      }
      requestForegroundRecovery("visibility", false)
    }
    const onFreeze = () => {
      frozenRef.current = true
      suspendConnection(true)
    }
    const onResume = () => requestForegroundRecovery("resume", true)
    const onPageShow = (event: PageTransitionEvent) => {
      recordClientErrorBreadcrumb(event?.persisted ? "vis:pageshow:bf" : "vis:pageshow")
      requestForegroundRecovery("pageshow", event.persisted)
    }
    const onWindowFocus = (event: FocusEvent) => {
      if (event.target !== window) return
      requestForegroundRecovery("focus", true)
    }
    const onOnline = () => {
      if (consumeOfflineRecoveryEdge()) {
        if (!isBackground() && !frozenRef.current) requestForegroundRecovery("online", true)
        return
      }
      if (isOffline() || isBackground() || frozenRef.current || pendingTokenRef.current) return
      const ws = wsRef.current
      const generation = connectionGenerationRef.current
      if (ws && ownsAuthenticatedConnection(ws, generation)) {
        reconcileOnlineManager()
        validateCurrentConnection(ws, generation)
      }
    }
    const onOffline = () => suspendForOffline()
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange)
      document.addEventListener("freeze", onFreeze)
      document.addEventListener("resume", onResume)
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pageshow", onPageShow)
      window.addEventListener("focus", onWindowFocus)
      window.addEventListener("online", onOnline)
      window.addEventListener("offline", onOffline)
    }
    sentinelIntervalRef.current = setInterval(() => {
      const now = Date.now()
      const elapsedMs = Math.max(0, now - lastSentinelTickAtRef.current)
      lastSentinelTickAtRef.current = now
      if (consumeOfflineRecoveryEdge()) {
        if (!isBackground() && !frozenRef.current) requestForegroundRecovery("online", true)
        return
      }
      if (
        isBackground()
        || isOffline()
        || elapsedMs < WS_FOREGROUND_SUSPENSION_GAP_MS
      ) return
      requestForegroundRecovery("sentinel", true, elapsedMs)
    }, WS_FOREGROUND_SENTINEL_INTERVAL_MS)
    return () => {
      activityReporter.dispose()
      activityReporterRef.current = null
      unlistenNative()
      nativeSuspendedRef.current = false
      suspendedAtRef.current = null
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange)
        document.removeEventListener("freeze", onFreeze)
        document.removeEventListener("resume", onResume)
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pageshow", onPageShow)
        window.removeEventListener("focus", onWindowFocus)
        window.removeEventListener("online", onOnline)
        window.removeEventListener("offline", onOffline)
      }
      if (sentinelIntervalRef.current !== null) {
        clearInterval(sentinelIntervalRef.current)
        sentinelIntervalRef.current = null
      }
      connectionGenerationRef.current += 1
      clearWsConnectTelemetry()
      clearConnectionValidation()
      abortPendingToken()
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      if (connectTimeoutRef.current !== null) { clearTimeout(connectTimeoutRef.current); connectTimeoutRef.current = null }
      stopHeartbeat()
      retireSocket(false)
    }
  }, [
    abortPendingToken, clearConnectionValidation, clearWsConnectTelemetry, connect,
    consumeOfflineRecoveryEdge, isBackground, isOffline, ownsAuthenticatedConnection,
    requestForegroundRecovery, retireSocket, stopHeartbeat, suspendConnection,
    suspendForOffline, validateCurrentConnection,
  ])

  const send = useCallback((msg: object) => {
    const ws = wsRef.current
    if (!isOffline() && isCurrentWsAccount(viewerUserId) && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(isCommunityEventCandidate(msg) ? { ...msg, schemaVersion: COMMUNITY_CONTRACT_VERSION } : msg))
    }
  }, [isOffline, viewerUserId])

  const reconnectNow = useCallback(() => {
    credentialRetryRef.current = {
      rejectedSessionId: credentialRetryRef.current.rejectedSessionId,
      refreshUsed: false, stopped: false, refetchUsed: false,
    }
    clearConnectionValidation()
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    abortPendingToken()
    consumeOfflineRecoveryEdge()
    if (isOffline()) {
      connectionValidationNeededRef.current = true
      stopHeartbeat()
      publishConnectionPhase(isBackground() || frozenRef.current ? "suspended" : "offline")
      return
    }
    retireSocket(true)
    if (isBackground() || frozenRef.current) {
      connectionGenerationRef.current += 1
      publishConnectionPhase("suspended")
      return
    }
    connectionValidationNeededRef.current = false
    void connectRef.current?.()
  }, [
    abortPendingToken,
    clearConnectionValidation,
    consumeOfflineRecoveryEdge,
    isBackground,
    isOffline,
    publishConnectionPhase,
    retireSocket,
    stopHeartbeat,
  ])

  return { send, reconnectNow }
}
