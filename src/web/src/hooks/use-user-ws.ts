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
import { WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED, type CommunityWsLifecycleRecoveryTrigger } from "@/lib/community/ws/ws-connection-types"
import { createDesktopWsActivityReporter, resolveUserWsClientKind, type DesktopWsActivityReporter } from "@/lib/desktop-ws-activity"
import { isLocalServiceEnvironment, resolveLocalDefaultWsPort } from "@/lib/utils"
import { websocketUrl } from "@/lib/websocket-url"
import { authClient } from "@/lib/auth-client"
import { listenNativeWindowLifecycle } from "@/lib/native-window-lifecycle"
import {
  createWsConnectTelemetry,
  currentSdkWsSession,
  isBrowserOffline,
  isCurrentWsAccount,
  isPageHidden,
  isWsCredentialRejection,
  reconcileOnlineManager,
  reportDroppedFrame,
  runLifecycleCallback,
  WS_RECONNECT_INIT,
  WS_RECONNECT_MAX,
  WS_TOKEN_TIMEOUT_MS,
  type CredentialRetry,
  type PendingConnectionValidation,
  type PendingTokenAttempt,
} from "./use-user-ws-helpers"

const useLocalServices = isLocalServiceEnvironment()
export const WS_CONNECTION_VALIDATION_TIMEOUT_MS = Number(process.env.NEXT_PUBLIC_WS_CONNECT_TIMEOUT_MS) || 10_000
export const WS_FOREGROUND_VALIDATION_TIMEOUT_MS = 2_500
export const WS_LONG_SUSPEND_RECONNECT_MS = 45_000
export const WS_FOREGROUND_SENTINEL_INTERVAL_MS = 10_000
export const WS_FOREGROUND_SUSPENSION_GAP_MS = 30_000
export const WS_ROOM_RENEW_INTERVAL_MS = 10 * 60 * 1000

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

type UserWsMessageHandler = (
  msg: WsMessageIncoming,
  assertCurrent?: () => void,
  communityContract?: CommunityContract,
) => void | Promise<void>

function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
  if (timer !== null) clearTimeout(timer)
  return null
}

function clearIntervalTimer(timer: ReturnType<typeof setInterval> | null): null {
  if (timer !== null) clearInterval(timer)
  return null
}

function createCredentialRetry(rejectedSessionId: string | null = null): CredentialRetry {
  return { rejectedSessionId, refreshUsed: false, stopped: false, refetchUsed: false }
}

function createUserWsController(
  initialViewerUserId: string | null | undefined,
  onMessageRef: { current: UserWsMessageHandler },
  initialOptions: UseUserWsOptions | undefined,
) {
  let viewerUserId = initialViewerUserId
  let previousViewerUserId = initialViewerUserId
  let wsPort = resolveLocalDefaultWsPort()
  let credentialRetry = createCredentialRetry()
  let socket: WebSocket | null = null
  let reconnectDelay = WS_RECONNECT_INIT
  let currentOptions = initialOptions
  let lastConnectionPhase: UserWsConnectionPhase | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let pendingToken: PendingTokenAttempt | null = null
  let tokenTimeout: ReturnType<typeof setTimeout> | null = null
  let connectTimeout: ReturnType<typeof setTimeout> | null = null
  let connectStartedAt = 0
  const connectTelemetry = createWsConnectTelemetry()
  let hasAuthenticatedBefore = false
  let authenticatedGeneration: number | null = null
  let disconnectedAt: number | null = null
  let lastMessageAt = 0
  let lastRoomRenewPingAt = 0
  let pingInterval: ReturnType<typeof setInterval> | null = null
  let livenessInterval: ReturnType<typeof setInterval> | null = null
  let connectionGeneration = 0
  let connectionValidation: PendingConnectionValidation | null = null
  let connectionValidationNeeded = isPageHidden()
  let suspendedAt: number | null = null
  let frozen = false
  let nativeSuspended = false
  let sentinelInterval: ReturnType<typeof setInterval> | null = null
  let lastSentinelTickAt = 0
  let offline = isBrowserOffline()
  let offlineCleanupApplied = false
  let activityReporter: DesktopWsActivityReporter | null = null

  const isBackground = () => isPageHidden() || nativeSuspended

  const isOffline = () => {
    if (!isBrowserOffline()) return false
    offline = true
    return true
  }

  const isConnectionPaused = () => isBackground() || isOffline() || frozen

  const resolveInactivePhase = (
    offlineFallback: "offline" | "reconnecting" = "reconnecting",
  ): UserWsConnectionPhase => (
    isBackground() || frozen
      ? "suspended"
      : offlineFallback === "offline" || isOffline()
        ? "offline"
        : "reconnecting"
  )

  const invalidateGeneration = () => {
    connectionGeneration += 1
    connectTelemetry.clear()
  }

  const publishConnectionPhase = (phase: UserWsConnectionPhase) => {
    if (lastConnectionPhase === phase) return
    lastConnectionPhase = phase
    runLifecycleCallback("connection-state", () =>
      currentOptions?.onConnectionStateChange?.(phase))
  }

  const ownsConnection = (ws: WebSocket, generation: number) => (
    ws === socket
    && generation === connectionGeneration
    && isCurrentWsAccount(viewerUserId)
  )

  const ownsAuthenticatedConnection = (ws: WebSocket, generation: number) => (
    ownsConnection(ws, generation)
    && authenticatedGeneration === generation
    && ws.readyState === WebSocket.OPEN
  )

  const clearConnectionValidation = () => {
    const pending = connectionValidation
    connectionValidation = null
    if (pending) clearTimeout(pending.timeout)
  }

  const abortPendingToken = () => {
    const attempt = pendingToken
    pendingToken = null
    if (attempt) attempt.controller.abort()
    tokenTimeout = clearTimer(tokenTimeout)
  }

  const stopHeartbeat = () => {
    pingInterval = clearIntervalTimer(pingInterval)
    livenessInterval = clearIntervalTimer(livenessInterval)
  }

  const retireSocket = (reportDisconnect: boolean) => {
    const ws = socket
    const disconnected = reportDisconnect && authenticatedGeneration !== null
    socket = null
    clearConnectionValidation()
    activityReporter?.onSocketClosed()
    if (disconnected) {
      authenticatedGeneration = null
      disconnectedAt ??= Date.now()
    }
    stopHeartbeat()
    connectTimeout = clearTimer(connectTimeout)
    ws?.close()
    if (disconnected) runLifecycleCallback("disconnect", currentOptions?.onDisconnect)
  }

  const stopCredentialRetry = () => {
    credentialRetry.stopped = true
    retireSocket(true)
    if (viewerUserId === undefined || credentialRetry.refetchUsed) return
    credentialRetry.refetchUsed = true
    void authClient.$store.atoms.session.get().refetch({ query: { disableCookieCache: true } }).catch(() => {
      console.warn("[ws] session refetch failed")
    })
  }

  const scheduleReconnect = (generation: number) => {
    if (generation !== connectionGeneration) return
    if (credentialRetry.stopped || !isCurrentWsAccount(viewerUserId)) return
    if (isConnectionPaused()) return
    const windowMs = Math.min(reconnectDelay, WS_RECONNECT_MAX)
    const delayMs = Math.floor(Math.random() * windowMs)
    reconnectDelay = Math.min(windowMs * 2, WS_RECONNECT_MAX)

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (generation !== connectionGeneration || isConnectionPaused()) return
      void connect()
    }, delayMs)
  }

  const recoverTimedOutConnection = (ws: WebSocket, generation: number, immediate = false) => {
    if (!ownsConnection(ws, generation)) return
    retireSocket(true)
    if (generation !== connectionGeneration || !isCurrentWsAccount(viewerUserId)) return
    publishConnectionPhase(isBackground() || frozen ? "suspended" : "reconnecting")
    if (generation !== connectionGeneration || !isCurrentWsAccount(viewerUserId)) return
    if (immediate && !credentialRetry.stopped && !isConnectionPaused()) {
      reconnectDelay = WS_RECONNECT_INIT
      void connect()
      return
    }
    scheduleReconnect(generation)
  }

  const startHeartbeat = (ws: WebSocket, generation: number) => {
    stopHeartbeat()
    if (isConnectionPaused() || !ownsAuthenticatedConnection(ws, generation)) return
    lastMessageAt = Date.now()
    pingInterval = setInterval(() => {
      if (!isConnectionPaused() && ownsAuthenticatedConnection(ws, generation)) {
        const now = Date.now()
        if (now - lastRoomRenewPingAt >= WS_ROOM_RENEW_INTERVAL_MS) {
          lastRoomRenewPingAt = now
          ws.send(JSON.stringify({ type: "connection.ping", nonce: crypto.randomUUID() }))
        } else {
          ws.send("ping")
        }
      }
    }, 25_000)
    livenessInterval = setInterval(() => {
      if (
        !isConnectionPaused()
        && ownsAuthenticatedConnection(ws, generation)
        && Date.now() - lastMessageAt > 30_000
      ) {
        recoverTimedOutConnection(ws, generation)
      }
    }, 5_000)
  }

  const failConnectionValidation = (ws: WebSocket, generation: number, nonce: string) => {
    const pending = connectionValidation
    if (
      !pending
      || pending.ws !== ws
      || pending.generation !== generation
      || pending.nonce !== nonce
      || ws !== socket
      || generation !== connectionGeneration
    ) return
    recoverTimedOutConnection(ws, generation, true)
  }

  const validateCurrentConnection = (ws: WebSocket, generation: number) => {
    if (isConnectionPaused() || !ownsAuthenticatedConnection(ws, generation)) return
    const current = connectionValidation
    if (
      current?.ws === ws
      && current.generation === generation
      && ws === socket
      && generation === connectionGeneration
    ) return
    clearConnectionValidation()
    stopHeartbeat()
    const nonce = crypto.randomUUID()
    connectionValidation = {
      ws,
      generation,
      nonce,
      timeout: setTimeout(() => {
        failConnectionValidation(ws, generation, nonce)
      }, WS_FOREGROUND_VALIDATION_TIMEOUT_MS),
    }
    try {
      ws.send(JSON.stringify({ type: "connection.ping", nonce }))
    } catch {
      failConnectionValidation(ws, generation, nonce)
    }
  }

  const connect = async () => {
    if (credentialRetry.stopped || !isCurrentWsAccount(viewerUserId)) return
    if (isConnectionPaused()) {
      publishConnectionPhase(resolveInactivePhase())
      return
    }
    if (pendingToken) return
    suspendedAt = null
    const previousGeneration = connectionGeneration
    publishConnectionPhase("reconnecting")
    if (
      pendingToken
      || previousGeneration !== connectionGeneration
      || isConnectionPaused()
      || !isCurrentWsAccount(viewerUserId)
    ) return
    const generation = previousGeneration + 1
    connectionGeneration = generation
    connectTelemetry.start(generation, hasAuthenticatedBefore)
    reconnectTimer = clearTimer(reconnectTimer)
    const isStaleGeneration = () => (
      generation !== connectionGeneration
      || isOffline()
      || !isCurrentWsAccount(viewerUserId)
    )
    const currentSession = currentSdkWsSession(viewerUserId)
    const canReuseSession = hasAuthenticatedBefore || !useLocalServices
      || Number(window.location.port) === resolveLocalDefaultWsPort(useLocalServices)
    const sdkSession = canReuseSession
      && currentSession?.session.id !== credentialRetry.rejectedSessionId
      ? currentSession : undefined
    let userId: string
    let authToken: string
    let resolvedWsPort = wsPort
    if (sdkSession) {
      userId = sdkSession.user.id
      authToken = sdkSession.session.token
    } else {
      const tokenController = new AbortController()
      const tokenAttempt: PendingTokenAttempt = {
        controller: tokenController,
        generation,
      }
      pendingToken = tokenAttempt
      let tokenTimedOut = false
      tokenTimeout = setTimeout(() => {
        if (pendingToken !== tokenAttempt) return
        tokenTimedOut = true
        pendingToken = null
        tokenTimeout = null
        tokenController.abort()
        connectTelemetry.finish(generation, "timeout", "token_timeout")
        scheduleReconnect(generation)
      }, WS_TOKEN_TIMEOUT_MS)
      const refresh = Boolean(credentialRetry.rejectedSessionId) && !credentialRetry.refreshUsed
      if (refresh) credentialRetry.refreshUsed = true
      const isStaleTokenAttempt = () => pendingToken !== tokenAttempt || isStaleGeneration()
      try {
        const res = await fetch(refresh ? "/api/ws/token?refresh=1" : "/api/ws/token", {
          signal: tokenController.signal,
        })
        if (isStaleTokenAttempt()) return
        if (!res.ok) {
          console.warn("[ws] token fetch failed:", res.status)
          connectTelemetry.finish(generation, "error", `http_${res.status}`)
          if (viewerUserId !== undefined && (res.status === 401 || res.status === 403)) stopCredentialRetry()
          else scheduleReconnect(generation)
          return
        }
        const body = await res.json() as { userId: string; token: string; wsPort?: number }
        if (isStaleTokenAttempt()) return
        if (viewerUserId !== undefined && body.userId !== viewerUserId) {
          connectTelemetry.finish(generation, "error", "viewer_mismatch")
          stopCredentialRetry()
          return
        }
        userId = body.userId
        authToken = body.token
        if (body.wsPort) resolvedWsPort = body.wsPort
        wsPort = resolvedWsPort
      } catch (err) {
        if (isStaleTokenAttempt()) return
        if (tokenController.signal.aborted || tokenTimedOut) return
        console.warn("[ws] token fetch error:", err)
        connectTelemetry.finish(generation, "error", "token_fetch_failed")
        scheduleReconnect(generation)
        return
      } finally {
        if (pendingToken === tokenAttempt) {
          tokenTimeout = clearTimer(tokenTimeout)
          pendingToken = null
        }
      }
    }

    if (isStaleGeneration()) return

    const wsBaseUrl = useLocalServices
      ? websocketUrl("user", { local: true, port: resolvedWsPort })
      : websocketUrl("user", { local: false, origin: location.origin })
    const url = `${wsBaseUrl}?userId=${userId}`

    let protocolRejection: "reconnect" | "stop" | undefined
    let communityContract: CommunityContract = COMMUNITY_CONTRACT_VERSION
    const requestedCommunityContract = currentOptions?.communityContract ?? COMMUNITY_CONTRACT_VERSION
    let communityAdmission = Promise.resolve()
    let pendingAdmissions = 0
    let ws: WebSocket
    try {
      if (isStaleGeneration()) return
      retireSocket(true)
      if (isStaleGeneration()) return
      ws = new WebSocket(url)
    } catch (err) {
      if (generation !== connectionGeneration) return

      console.warn("[ws] WebSocket creation failed:", err)
      connectTelemetry.finish(generation, "error", "ws_create_failed")
      scheduleReconnect(generation)
      return
    }
    socket = ws
    connectStartedAt = Date.now()
    connectTimeout = setTimeout(() => {
      if (!ownsConnection(ws, generation)) return
      connectTelemetry.finish(generation, "timeout", "connect_timeout")
      recoverTimedOutConnection(ws, generation)
    }, WS_CONNECTION_VALIDATION_TIMEOUT_MS)

    const rejectCommunityContract = (version: unknown) => {
      const peerVersion = typeof version === "number" && Number.isSafeInteger(version) && version > 0
        ? version
        : undefined
      protocolRejection = peerVersion !== undefined && peerVersion < COMMUNITY_CONTRACT_VERSION ? "reconnect" : "stop"
      if (peerVersion !== undefined && peerVersion > COMMUNITY_CONTRACT_VERSION) {
        requestBusinessSchemaUpdate(peerVersion)
      }
      ws.close()
    }

    ws.onopen = () => {
      if (!ownsConnection(ws, generation)) return
      if (isOffline()) {
        ws.close()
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
        ws.close()
      }
    }

    ws.onmessage = (e) => {
      if (!ownsConnection(ws, generation) || isOffline()) return
      lastMessageAt = Date.now()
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
        const pending = connectionValidation
        if (
          isUserWsConnectionPong(msg)
          && pending?.ws === ws
          && pending.generation === generation
          && pending.nonce === msg.nonce
          && authenticatedGeneration === generation
        ) {
          const prevDisconnectedAt = disconnectedAt
          clearConnectionValidation()
          publishConnectionPhase("authenticated")
          if (isOffline() || !ownsAuthenticatedConnection(ws, generation)) return
          reconcileOnlineManager()
          if (prevDisconnectedAt !== null) {
            disconnectedAt = null
            runLifecycleCallback("reconnect", () =>
              currentOptions?.onReconnect?.({
                reconnectDurationMs: Math.max(0, Date.now() - prevDisconnectedAt),
              }))
            if (isOffline() || !ownsAuthenticatedConnection(ws, generation)) return
          }
          startHeartbeat(ws, generation)
        }
        return
      }
      if (msg.type === "auth.ok") {
        if (authenticatedGeneration === generation) {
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

        authenticatedGeneration = generation
        connectTelemetry.finish(generation, "ok")
        connectTimeout = clearTimer(connectTimeout)
        const isReconnect = hasAuthenticatedBefore
        hasAuthenticatedBefore = true
        const reconnectDurationMs = disconnectedAt === null
          ? 0
          : Math.max(0, Date.now() - disconnectedAt)
        disconnectedAt = null
        publishConnectionPhase("authenticated")
        if (!ownsAuthenticatedConnection(ws, generation) || isOffline()) return
        reconcileOnlineManager()
        runLifecycleCallback("authenticated", currentOptions?.onAuthenticated)
        if (!ownsAuthenticatedConnection(ws, generation) || isOffline()) return
        if (isReconnect) {
          runLifecycleCallback("reconnect", () =>
            currentOptions?.onReconnect?.({ reconnectDurationMs }))
        } else {
          runLifecycleCallback("initial-authenticated", currentOptions?.onInitialAuthenticated)
        }
        if (!ownsAuthenticatedConnection(ws, generation) || isOffline()) return
        reconnectDelay = WS_RECONNECT_INIT
        lastRoomRenewPingAt = Date.now()
        startHeartbeat(ws, generation)
        activityReporter?.onAuthenticated()
        return
      }
      if (authenticatedGeneration !== generation) {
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
        const rawVersion = isCommunityBatch
          ? (Number(/^community:events\.batch\.v(\d+)$/.exec(msg.type)?.[1]) || msg.schemaVersion)
          : msg.schemaVersion
        rejectCommunityContract(rawVersion)
        return
      }

      const callback = onMessageRef.current
      const isAdmissionRetired = () => (
        !ownsAuthenticatedConnection(ws, generation)
        || isOffline()
        || callback !== onMessageRef.current
      )
      const assertAdmissionCurrent = () => {
        if (isAdmissionRetired()) {
          throw new DOMException("Retired WebSocket admission", "AbortError")
        }
      }
      if (isCommunityBatch || pendingAdmissions > 0) {
        if (pendingAdmissions >= 32) {
          ws.close(WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED, "Community admission overloaded")
          return
        }
        pendingAdmissions++
        communityAdmission = communityAdmission.then(async () => {
          if (isAdmissionRetired()) return
          await callback(msg as WsMessageIncoming, assertAdmissionCurrent, communityContract)
        }).catch(() => {
          reportDroppedFrame("invalid-payload", msg)
        }).finally(() => {
          pendingAdmissions--
        })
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
      const validation = connectionValidation
      const failedValidation = Boolean(validation?.ws === ws && validation.generation === generation)
      if (failedValidation) clearConnectionValidation()
      const wasAuthenticated = authenticatedGeneration === generation
      socket = null
      if (wasAuthenticated) {
        authenticatedGeneration = null
        activityReporter?.onSocketClosed()
        disconnectedAt ??= Date.now()
        runLifecycleCallback("disconnect", currentOptions?.onDisconnect)
        if (generation !== connectionGeneration) return
      }
      stopHeartbeat()
      connectTimeout = clearTimer(connectTimeout)
      if (!wasAuthenticated) {
        connectTelemetry.onPreAuthClose(
          generation,
          isBackground() || frozen || isOffline(),
          protocolRejection,
          event?.code,
        )
      }
      if (!wasAuthenticated && viewerUserId !== undefined && !protocolRejection && isWsCredentialRejection(event)) {
        if (sdkSession) credentialRetry.rejectedSessionId = sdkSession.session.id
        else stopCredentialRetry()
      }
      publishConnectionPhase(resolveInactivePhase())
      if (generation !== connectionGeneration) return
      if (protocolRejection === "stop") {
        credentialRetry.stopped = true
        return
      }
      if (failedValidation && !isConnectionPaused()) {
        reconnectDelay = WS_RECONNECT_INIT
        void connect()
      } else {
        scheduleReconnect(generation)
      }
    }
  }

  const suspendConnection = (retireAuthenticatedSocket: boolean) => {
    connectionValidationNeeded = true
    suspendedAt ??= Date.now()
    clearConnectionValidation()
    stopHeartbeat()
    publishConnectionPhase("suspended")
    reconnectTimer = clearTimer(reconnectTimer)

    const authenticated = authenticatedGeneration === connectionGeneration
    if (!retireAuthenticatedSocket && authenticated && socket?.readyState === WebSocket.OPEN) return

    invalidateGeneration()
    abortPendingToken()
    retireSocket(retireAuthenticatedSocket)
  }

  const suspendForOffline = () => {
    offline = true
    if (offlineCleanupApplied) return
    offlineCleanupApplied = true
    connectionValidationNeeded = true
    clearConnectionValidation()
    stopHeartbeat()
    reconnectTimer = clearTimer(reconnectTimer)
    abortPendingToken()

    const retainAuthenticatedSocket = socket
      ? ownsAuthenticatedConnection(socket, connectionGeneration)
      : false
    if (retainAuthenticatedSocket) {
      disconnectedAt ??= Date.now()
    } else {
      invalidateGeneration()
      retireSocket(true)
    }
    publishConnectionPhase(resolveInactivePhase("offline"))
  }

  const consumeOfflineRecoveryEdge = () => {
    if (isBrowserOffline()) {
      suspendForOffline()
      return false
    }
    if (!offline && !offlineCleanupApplied) return false
    offline = false
    offlineCleanupApplied = false
    connectionValidationNeeded = true
    reconcileOnlineManager()
    return true
  }

  const requestForegroundRecovery = (
    trigger: CommunityWsLifecycleRecoveryTrigger,
    forceValidation: boolean,
    observedSuspendMs?: number,
  ) => {
    consumeOfflineRecoveryEdge()
    if (isOffline()) {
      connectionValidationNeeded = true
      publishConnectionPhase(resolveInactivePhase("offline"))
      return
    }
    if (isBackground()) {
      suspendConnection(false)
      return
    }

    frozen = false
    const recoveryNeeded = forceValidation || connectionValidationNeeded
    if (!recoveryNeeded || connectionValidation) return

    recordClientErrorBreadcrumb(`ws:fg:${trigger}`)
    const sinceSuspendMs = suspendedAt === null ? 0 : Math.max(0, Date.now() - suspendedAt)
    const suspendedDurationMs = Math.max(sinceSuspendMs, observedSuspendMs ?? 0)
    const isLongSuspend = suspendedDurationMs >= WS_LONG_SUSPEND_RECONNECT_MS
    const willReconnect = !pendingToken
      && authenticatedGeneration === connectionGeneration
      && socket?.readyState === WebSocket.OPEN
      && isLongSuspend
    if (trigger !== "focus" || connectionValidationNeeded) {
      const cb = currentOptions?.onForeground
      runLifecycleCallback("foreground", cb ? () => cb(willReconnect ? { willReconnect: true } : undefined) : undefined)
    }
    if (isOffline() || isBackground() || pendingToken) return
    suspendedAt = null

    const ws = socket
    const generation = connectionGeneration
    const authenticated = authenticatedGeneration === generation
    const awaitingAuthentication = (
      ws?.readyState === WebSocket.CONNECTING
      || ws?.readyState === WebSocket.OPEN
    )
      && !authenticated
      && Date.now() - connectStartedAt <= WS_CONNECTION_VALIDATION_TIMEOUT_MS
    if (authenticated && ws?.readyState === WebSocket.OPEN && !isLongSuspend) {
      connectionValidationNeeded = false
      validateCurrentConnection(ws, generation)
      return
    }
    if (awaitingAuthentication) return

    connectionValidationNeeded = false
    reconnectTimer = clearTimer(reconnectTimer)
    if (isLongSuspend) reconnectDelay = WS_RECONNECT_INIT
    retireSocket(true)
    if (
      generation !== connectionGeneration
      || isConnectionPaused()
      || (authenticated && !isCurrentWsAccount(viewerUserId))
    ) return

    void connect()
  }

  const syncOptions = (next: UseUserWsOptions | undefined) => {
    currentOptions = next
  }

  const syncViewer = (nextViewerUserId: string | null | undefined) => {
    viewerUserId = nextViewerUserId
    if (previousViewerUserId !== nextViewerUserId) {
      previousViewerUserId = nextViewerUserId
      credentialRetry = createCredentialRetry()
      wsPort = resolveLocalDefaultWsPort()
      hasAuthenticatedBefore = false
      authenticatedGeneration = null
      disconnectedAt = null
      suspendedAt = null
      reconnectDelay = WS_RECONNECT_INIT
    }
    if (!nextViewerUserId) return
    return authClient.$store.atoms.session.listen((current, previous) => {
      if (current.isPending || current.error) return
      const sameOwner = current.data?.user?.id === nextViewerUserId
      const previousSession = previous?.data?.session
      const session = current.data?.session
      const changed = previousSession?.id !== session?.id || previousSession?.token !== session?.token
      if (sameOwner && !changed) return
      if (sameOwner) {
        credentialRetry = createCredentialRetry()
        if (!previousSession && (socket || pendingToken)) return
      } else {
        credentialRetry.stopped = true
      }
      invalidateGeneration()
      abortPendingToken()
      reconnectTimer = clearTimer(reconnectTimer)
      retireSocket(true)
      if (sameOwner) void connect()
    })
  }

  const tryRecoverFromOfflineEdge = () => {
    if (!consumeOfflineRecoveryEdge()) return false
    if (!isBackground() && !frozen) requestForegroundRecovery("online", true)
    return true
  }

  const mountLifecycle = () => {
    const mountedAt = Date.now()
    lastSentinelTickAt = mountedAt
    if (isPageHidden()) suspendedAt ??= mountedAt
    const reporter = createDesktopWsActivityReporter({
      clientKind: resolveUserWsClientKind(),
      initialBackground: isBackground(),
      getAuthenticatedSocket: () => (
        socket && ownsAuthenticatedConnection(socket, connectionGeneration) && !isOffline() ? socket : null
      ),
    })
    activityReporter = reporter
    const unlistenNative = listenNativeWindowLifecycle({
      suspended: () => {
        nativeSuspended = true
        reporter.setBackground(true)
        suspendConnection(false)
      },
      resumed: () => {
        nativeSuspended = false
        reporter.setBackground(isBackground())
        requestForegroundRecovery("resume", true)
      },
    })
    void connect()
    const onVisibilityChange = () => {
      reporter.setBackground(isBackground())
      if (isBackground()) {
        suspendConnection(false)
        return
      }
      requestForegroundRecovery("visibility", false)
    }
    const onFreeze = () => {
      frozen = true
      suspendConnection(true)
    }
    const onResume = () => requestForegroundRecovery("resume", true)
    const onPageShow = (event: Event) => {
      const persisted = (event as PageTransitionEvent)?.persisted
      recordClientErrorBreadcrumb(persisted ? "vis:pageshow:bf" : "vis:pageshow")
      requestForegroundRecovery("pageshow", Boolean(persisted))
    }
    const onWindowFocus = (event: Event) => {
      if (event.target !== window) return
      requestForegroundRecovery("focus", true)
    }
    const onOnline = () => {
      if (tryRecoverFromOfflineEdge() || isConnectionPaused() || pendingToken) return
      if (socket && ownsAuthenticatedConnection(socket, connectionGeneration)) {
        reconcileOnlineManager()
        validateCurrentConnection(socket, connectionGeneration)
      }
    }
    const onOffline = () => suspendForOffline()
    const docListeners: ReadonlyArray<readonly [string, EventListener]> = [
      ["visibilitychange", onVisibilityChange],
      ["freeze", onFreeze],
      ["resume", onResume],
    ]
    const winListeners: ReadonlyArray<readonly [string, EventListener]> = [
      ["pageshow", onPageShow],
      ["focus", onWindowFocus],
      ["online", onOnline],
      ["offline", onOffline],
    ]
    const toggleListeners = (op: "addEventListener" | "removeEventListener") => {
      if (typeof document !== "undefined") {
        for (const [type, listener] of docListeners) document[op](type, listener)
      }
      if (typeof window !== "undefined") {
        for (const [type, listener] of winListeners) window[op](type, listener)
      }
    }
    toggleListeners("addEventListener")
    sentinelInterval = setInterval(() => {
      const now = Date.now()
      const elapsedMs = Math.max(0, now - lastSentinelTickAt)
      lastSentinelTickAt = now
      if (tryRecoverFromOfflineEdge()) return
      if (isBackground() || isOffline() || elapsedMs < WS_FOREGROUND_SUSPENSION_GAP_MS) return
      requestForegroundRecovery("sentinel", true, elapsedMs)
    }, WS_FOREGROUND_SENTINEL_INTERVAL_MS)
    return () => {
      reporter.dispose()
      activityReporter = null
      unlistenNative()
      nativeSuspended = false
      suspendedAt = null
      toggleListeners("removeEventListener")
      sentinelInterval = clearIntervalTimer(sentinelInterval)
      invalidateGeneration()
      clearConnectionValidation()
      abortPendingToken()
      reconnectTimer = clearTimer(reconnectTimer)
      connectTimeout = clearTimer(connectTimeout)
      stopHeartbeat()
      retireSocket(false)
    }
  }

  const send = (msg: object) => {
    if (!isOffline() && isCurrentWsAccount(viewerUserId) && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(
        isCommunityEventCandidate(msg) ? { ...msg, schemaVersion: COMMUNITY_CONTRACT_VERSION } : msg,
      ))
    }
  }

  const reconnectNow = () => {
    credentialRetry = createCredentialRetry(credentialRetry.rejectedSessionId)
    clearConnectionValidation()
    reconnectTimer = clearTimer(reconnectTimer)
    abortPendingToken()
    consumeOfflineRecoveryEdge()
    if (isOffline()) {
      connectionValidationNeeded = true
      stopHeartbeat()
      publishConnectionPhase(resolveInactivePhase("offline"))
      return
    }
    retireSocket(true)
    if (isBackground() || frozen) {
      connectionGeneration += 1
      publishConnectionPhase("suspended")
      return
    }
    connectionValidationNeeded = false
    void connect()
  }

  return { syncOptions, syncViewer, mountLifecycle, send, reconnectNow }
}

export function useUserWs(
  onMessage: (
    msg: WsMessageIncoming,
    assertCurrent?: () => void,
    communityContract?: CommunityContract,
  ) => void | Promise<void>,
  options?: UseUserWsOptions,
): { send: (msg: object) => void; reconnectNow: () => void } {
  const viewerUserId = options?.viewerUserId
  const onMessageRef = useRef(onMessage)
  const controllerRef = useRef<ReturnType<typeof createUserWsController> | null>(null)
  controllerRef.current ??= createUserWsController(viewerUserId, onMessageRef, options)

  useEffect(() => {
    onMessageRef.current = onMessage
    controllerRef.current!.syncOptions(options)
  }, [onMessage, options])

  useEffect(() => controllerRef.current!.syncViewer(viewerUserId), [viewerUserId])

  useEffect(() => controllerRef.current!.mountLifecycle(), [viewerUserId])

  const send = useCallback((msg: object) => {
    controllerRef.current!.send(msg)
  }, [])

  const reconnectNow = useCallback(() => {
    controllerRef.current!.reconnectNow()
  }, [])

  return { send, reconnectNow }
}
