"use client"
import { useCallback, useEffect, useRef } from "react"
import { createAlookStream, type AlookStreamMessageListener, type AlookStreamPhase } from "@alook/sdk/stream"
import { cookieAuth, createAlookTransport } from "@alook/sdk/transport"
import type { CommunityWsEvent } from "@alook/shared"
import type { CommunityContract } from "@alook/shared/community-contract"
import { authClient } from "@/lib/auth-client"
import { requestBusinessSchemaUpdate } from "@/lib/business-schema-lifecycle"
import { recordClientErrorBreadcrumb } from "@/lib/client-errors"
import type { CommunityWsLifecycleRecoveryTrigger } from "@/lib/community/ws/ws-connection-types"
import {
  createDesktopWsActivityReporter,
  resolveUserWsClientKind,
  type DesktopWsActivityReporter,
} from "@/lib/desktop-ws-activity"
import { listenNativeWindowLifecycle } from "@/lib/native-window-lifecycle"
import { isLocalServiceEnvironment, resolveLocalDefaultWsPort } from "@/lib/utils"
import { websocketUrl } from "@/lib/websocket-url"
import {
  createWsConnectTelemetry,
  currentSdkWsSession,
  isBrowserOffline,
  isCurrentWsAccount,
  isPageHidden,
  reconcileOnlineManager,
  reportDroppedFrame,
  runLifecycleCallback,
  WS_RECONNECT_INIT,
  WS_RECONNECT_MAX,
  WS_TOKEN_TIMEOUT_MS,
} from "./use-user-ws-helpers"

const useLocalServices = isLocalServiceEnvironment()
const wsTokenTransport = createAlookTransport({ baseUrl: "", auth: cookieAuth() })

export const WS_CONNECTION_VALIDATION_TIMEOUT_MS = Number(process.env.NEXT_PUBLIC_WS_CONNECT_TIMEOUT_MS) || 10_000
export const WS_FOREGROUND_VALIDATION_TIMEOUT_MS = 2_500
export const WS_LONG_SUSPEND_RECONNECT_MS = 45_000
export const WS_FOREGROUND_SENTINEL_INTERVAL_MS = 10_000
export const WS_FOREGROUND_SUSPENSION_GAP_MS = 30_000
export const WS_ROOM_RENEW_INTERVAL_MS = 10 * 60 * 1000

export type WsMessageIncoming = CommunityWsEvent & { [key: string]: unknown }

export type UserWsConnectionPhase = AlookStreamPhase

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

function createUserWsController(
  initialViewerUserId: string | null | undefined,
  onMessageRef: { current: UserWsMessageHandler },
  initialOptions: UseUserWsOptions | undefined,
) {
  let viewerUserId = initialViewerUserId
  let previousViewerUserId = initialViewerUserId
  let wsPort = resolveLocalDefaultWsPort()
  let refetchUsed = false
  let currentOptions = initialOptions
  const connectTelemetry = createWsConnectTelemetry()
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
  ): Exclude<UserWsConnectionPhase, "authenticated"> => (
    isBackground() || frozen
      ? "suspended"
      : offlineFallback === "offline" || isOffline()
        ? "offline"
        : "reconnecting"
  )

  const stream = createAlookStream({
    transport: wsTokenTransport,
    communityContract: initialOptions?.communityContract,
    clientKind: resolveUserWsClientKind,
    tokenTimeoutMs: WS_TOKEN_TIMEOUT_MS,
    connectTimeoutMs: WS_CONNECTION_VALIDATION_TIMEOUT_MS,
    validationTimeoutMs: WS_FOREGROUND_VALIDATION_TIMEOUT_MS,
    reconnectInitMs: WS_RECONNECT_INIT,
    reconnectMaxMs: WS_RECONNECT_MAX,
    roomRenewIntervalMs: WS_ROOM_RENEW_INTERVAL_MS,
    isPaused: () => isBackground() || frozen,
    isOffline,
    isActive: () => isCurrentWsAccount(viewerUserId),
    stopOnCredentialError: () => viewerUserId !== undefined,
    resolveInactivePhase: () => resolveInactivePhase(),
    resolveCredentials: ({ hasAuthenticatedBefore, rejectedCredentialId }) => {
      const currentSession = currentSdkWsSession(viewerUserId)
      const canReuse = hasAuthenticatedBefore
        || !useLocalServices
        || Number(window.location.port) === resolveLocalDefaultWsPort(useLocalServices)
      if (!canReuse || !currentSession || currentSession.session.id === rejectedCredentialId) return undefined
      return {
        userId: currentSession.user.id,
        token: currentSession.session.token,
        credentialId: currentSession.session.id,
      }
    },
    acceptCredentials: (creds) => {
      if (viewerUserId !== undefined && creds.userId !== viewerUserId) return false
      if (creds.wsPort) wsPort = creds.wsPort
      return true
    },
    resolveUrl: (creds) => {
      const resolvedPort = creds.wsPort ?? wsPort
      const wsBaseUrl = useLocalServices
        ? websocketUrl("user", { local: true, port: resolvedPort })
        : websocketUrl("user", { local: false, origin: location.origin })
      return `${wsBaseUrl}?userId=${creds.userId}`
    },
    getOnMessage: () => onMessageRef.current as AlookStreamMessageListener,
    onPhaseChange: (phase) => {
      runLifecycleCallback("connection-state", () => currentOptions?.onConnectionStateChange?.(phase))
    },
    onAuthenticated: ({ isReconnect, reconnectDurationMs }) => {
      reconcileOnlineManager()
      runLifecycleCallback("authenticated", currentOptions?.onAuthenticated)
      if (!stream.isAuthenticated()) return
      if (isReconnect) {
        runLifecycleCallback("reconnect", () => currentOptions?.onReconnect?.({ reconnectDurationMs }))
      } else {
        runLifecycleCallback("initial-authenticated", currentOptions?.onInitialAuthenticated)
      }
      if (!stream.isAuthenticated()) return
      activityReporter?.onAuthenticated()
    },
    onValidated: ({ reconnectDurationMs }) => {
      reconcileOnlineManager()
      if (reconnectDurationMs !== null) {
        runLifecycleCallback("reconnect", () => currentOptions?.onReconnect?.({ reconnectDurationMs }))
      }
    },
    onDisconnect: () => {
      activityReporter?.onSocketClosed()
      runLifecycleCallback("disconnect", currentOptions?.onDisconnect)
    },
    onClose: ({ code, wasAuthenticated }) => {
      if (Number.isInteger(code)) recordClientErrorBreadcrumb(`ws:close:${code}`)
      if (wasAuthenticated) activityReporter?.onSocketClosed()
    },
    onCredentialRejected: () => {
      activityReporter?.onSocketClosed()
      if (viewerUserId === undefined || refetchUsed) return
      refetchUsed = true
      void authClient.$store.atoms.session.get().refetch({ query: { disableCookieCache: true } }).catch(() => {
        console.warn("[ws] session refetch failed")
      })
    },
    onContractMismatch: (peerVersion) => requestBusinessSchemaUpdate(peerVersion),
    onDroppedFrame: ({ reason, frame, byteCount }) => reportDroppedFrame(reason, frame, byteCount),
    onConnectAttemptStart: ({ generation, isReconnect }) => connectTelemetry.start(generation, isReconnect),
    onConnectAttemptFinish: ({ generation, outcome, errorCode }) =>
      connectTelemetry.finish(generation, outcome, errorCode),
    onConnectAttemptClear: () => connectTelemetry.clear(),
    onPreAuthClose: ({ generation, protocolRejection, code }) =>
      connectTelemetry.onPreAuthClose(generation, isBackground() || frozen || isOffline(), protocolRejection, code),
  })

  const suspendConnection = (retireSocket: boolean) => {
    connectionValidationNeeded = true
    suspendedAt ??= Date.now()
    if (retireSocket) activityReporter?.onSocketClosed()
    stream.pause({ retireSocket, phase: "suspended" })
  }

  const suspendForOffline = () => {
    offline = true
    if (offlineCleanupApplied) return
    offlineCleanupApplied = true
    connectionValidationNeeded = true
    stream.pause({ markDisconnected: true, phase: resolveInactivePhase("offline") })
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
      stream.publishPhase(resolveInactivePhase("offline"))
      return
    }
    if (isBackground()) {
      suspendConnection(false)
      return
    }

    frozen = false
    const status = stream.getStatus()
    if (!(forceValidation || connectionValidationNeeded) || status.isValidating) return

    recordClientErrorBreadcrumb(`ws:fg:${trigger}`)
    const sinceSuspendMs = suspendedAt === null ? 0 : Math.max(0, Date.now() - suspendedAt)
    const suspendedDurationMs = Math.max(sinceSuspendMs, observedSuspendMs ?? 0)
    const isLongSuspend = suspendedDurationMs >= WS_LONG_SUSPEND_RECONNECT_MS
    const willReconnect = !status.hasPendingToken && status.isAuthenticated && isLongSuspend
    if (trigger !== "focus" || connectionValidationNeeded) {
      const cb = currentOptions?.onForeground
      runLifecycleCallback("foreground", cb ? () => cb(willReconnect ? { willReconnect: true } : undefined) : undefined)
    }
    if (isOffline() || isBackground() || stream.getStatus().hasPendingToken) return
    suspendedAt = null

    const next = stream.getStatus()
    if (next.isAuthenticated && !isLongSuspend) {
      connectionValidationNeeded = false
      stream.validateConnection()
      return
    }
    if (next.isAwaitingAuth) return

    connectionValidationNeeded = false
    activityReporter?.onSocketClosed()
    stream.reconnect({ resetBackoff: isLongSuspend })
  }

  const syncOptions = (next: UseUserWsOptions | undefined) => {
    currentOptions = next
    stream.setOptions({ communityContract: next?.communityContract })
  }

  const syncViewer = (nextViewerUserId: string | null | undefined) => {
    viewerUserId = nextViewerUserId
    if (previousViewerUserId !== nextViewerUserId) {
      previousViewerUserId = nextViewerUserId
      refetchUsed = false
      wsPort = resolveLocalDefaultWsPort()
      suspendedAt = null
      stream.reset()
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
        refetchUsed = false
        stream.resetCredentialState()
        const s = stream.getStatus()
        if (!previousSession && (s.hasActiveSocket || s.hasPendingToken)) return
      } else {
        stream.resetCredentialState({ stopped: true })
      }
      activityReporter?.onSocketClosed()
      stream.invalidateAndRetire(true)
      if (sameOwner) stream.start()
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
      getAuthenticatedSocket: () => (stream.isAuthenticated() ? { send: (data) => { stream.send(data) } } : null),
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
    if (!isConnectionPaused()) suspendedAt = null
    stream.start()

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
      if (tryRecoverFromOfflineEdge() || isConnectionPaused() || stream.getStatus().hasPendingToken) return
      if (stream.isAuthenticated()) {
        reconcileOnlineManager()
        stream.validateConnection()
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
      if (sentinelInterval !== null) {
        clearInterval(sentinelInterval)
        sentinelInterval = null
      }
      stream.close()
    }
  }

  const send = (msg: object) => {
    stream.send(msg)
  }

  const reconnectNow = () => {
    refetchUsed = false
    consumeOfflineRecoveryEdge()
    if (isOffline()) {
      connectionValidationNeeded = true
      stream.resetCredentialState({ keepRejected: true })
      stream.pause({ markDisconnected: true, phase: resolveInactivePhase("offline") })
      return
    }
    if (!isBackground() && !frozen) connectionValidationNeeded = false
    activityReporter?.onSocketClosed()
    stream.reconnect({ keepRejectedCredential: true })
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
