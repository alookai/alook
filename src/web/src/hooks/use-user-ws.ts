"use client"
import { useCallback, useEffect, useRef } from "react"
import { createWebWsController, WEB_WS_DEFAULTS, type WebWsPhase } from "@alook/sdk/internal/web-ws"
import type { CommunityWsEvent } from "@alook/shared"
import { COMMUNITY_CONTRACT_VERSION, type CommunityContract } from "@alook/shared/community-contract"
import {
  dispatchIncomingOwnerDeviceFrame,
  dispatchIncomingOwnerSecurityBlockFrame,
  dispatchIncomingOwnerSecurityChangedFrame,
  isOwnerSecurityChangedFrame,
  setActiveOwnerWsSender,
  wrapUserWsSender,
} from "@/lib/owner-auth/egress-stub"
import { webSdk } from "@/lib/alook-sdk"
import { analyticsNowMs } from "@/lib/analytics-foundation"
import { authClient } from "@/lib/auth-client"
import { requestBusinessSchemaUpdate } from "@/lib/business-schema-lifecycle"
import { recordClientErrorBreadcrumb } from "@/lib/client-errors"
import type { CommunityWsLifecycleRecoveryTrigger } from "@/lib/community/ws/ws-connection-types"
import {
  createDesktopWsActivityReporter,
  resolveUserWsClientKind,
  type DesktopWsActivityReporter,
} from "@/lib/desktop-ws-activity"
import {
  registerActiveUserWsNetworkProbe,
  triggerActiveUserWsNetworkProbe,
} from "@/lib/ws-network-probe-bridge"
import { listenNativeWindowLifecycle } from "@/lib/native-window-lifecycle"
import { isLocalServiceEnvironment, resolveLocalDefaultWsPort } from "@/lib/utils"
import { websocketUrl } from "@/lib/websocket-url"
import {
  createWsConnectTelemetry,
  createWsNetworkProbeTelemetry,
  currentSdkWsSession,
  getBrowserNetworkConnection,
  isBrowserOffline,
  isCurrentWsAccount,
  isPageHidden,
  reconcileOnlineManager,
  reportDroppedFrame,
  runLifecycleCallback,
  WS_RECONNECT_INIT,
  WS_RECONNECT_MAX,
  WS_TOKEN_TIMEOUT_MS,
  type WsNetworkProbeSource,
} from "./use-user-ws-helpers"

const COOKIE_UPGRADE_SESSION_TAG = "__cookie_upgrade__"

export const WS_CONNECTION_VALIDATION_TIMEOUT_MS = Number(process.env.NEXT_PUBLIC_WS_CONNECT_TIMEOUT_MS) || 10_000
export const WS_RECONNECT_CONNECT_TIMEOUT_MS = WEB_WS_DEFAULTS.reconnectConnectTimeoutMs
export const WS_FOREGROUND_VALIDATION_TIMEOUT_MS = WEB_WS_DEFAULTS.validationTimeoutMs
export const WS_LONG_SUSPEND_RECONNECT_MS = 45_000
export const WS_FOREGROUND_SENTINEL_INTERVAL_MS = 10_000
export const WS_FOREGROUND_SUSPENSION_GAP_MS = 30_000
export const WS_ROOM_RENEW_INTERVAL_MS = WEB_WS_DEFAULTS.roomRenewIntervalMs
export const WS_NETWORK_CHANGE_DEBOUNCE_MS = 500
const WS_NETWORK_CONNECT_GRACE_MS = 4_500
export const WS_NETWORK_PROBE_HEALTHY_COOLDOWN_MS = 10_000
export const WS_NETWORK_UNAUTH_RECONNECT_COOLDOWN_MS = 10_000
export const WS_NETWORK_PROBE_SUPPRESSED_SUMMARY_MS = 60_000

export type WsMessageIncoming = CommunityWsEvent & { [key: string]: unknown }
export type UserWsConnectionPhase = WebWsPhase

export type UseUserWsOptions = {
  viewerUserId?: string | null
  communityContract?: CommunityContract
  onReconnect?: (info: { reconnectDurationMs: number }) => void | Promise<void>
  onDisconnect?: () => void | Promise<void>
  onAuthenticated?: () => void | Promise<void>
  onInitialAuthenticated?: () => void | Promise<void>
  onForeground?: (info?: { willReconnect?: boolean }) => void | Promise<void>
  onNetworkChange?: (info?: { willReconnect?: boolean }) => void | Promise<void>
  onValidated?: () => void | Promise<void>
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
  const useLocalServices = isLocalServiceEnvironment()
  let viewerUserId = initialViewerUserId
  let previousViewerUserId = initialViewerUserId
  let wsPort = resolveLocalDefaultWsPort(useLocalServices)
  let refetchUsed = false
  let currentOptions = initialOptions
  const telemetry = createWsConnectTelemetry()
  const networkProbeTelemetry = createWsNetworkProbeTelemetry(WS_NETWORK_PROBE_SUPPRESSED_SUMMARY_MS)
  let validationNeeded = isPageHidden()
  let suspendedAt: number | null = null
  let frozen = false
  let nativeSuspended = false
  let sentinelInterval: ReturnType<typeof setInterval> | null = null
  let lastSentinelTickAt = 0
  let lastHealthyNetworkProbeAt: number | null = null
  let lastUnauthNetworkRecoveryAt: number | null = null
  let connectAttemptStartedAt: number | null = null
  let pendingNetworkValidation: {
    source: WsNetworkProbeSource
    startedAt: number
    generation: number
  } | null = null
  let closingSocketGeneration: number | null = null
  let foregroundReconnectGeneration: number | null = null
  let pendingNativeNetworkChange = false
  let networkChangeDebounceTimer: ReturnType<typeof setTimeout> | null = null
  let offline = isBrowserOffline()
  let offlineCleanupApplied = false
  let pendingOnlineValidation = false
  let activityReporter: DesktopWsActivityReporter | null = null

  const isBackground = () => isPageHidden() || nativeSuspended
  const isOffline = () => {
    if (!isBrowserOffline()) return false
    offline = true
    return true
  }
  const isPaused = () => isBackground() || isOffline() || frozen
  const inactivePhase = (
    fallback: "offline" | "reconnecting" = "reconnecting",
  ): Exclude<UserWsConnectionPhase, "authenticated"> => (
    isBackground() || frozen ? "suspended" : fallback === "offline" || isOffline() ? "offline" : "reconnecting"
  )

  const stream = createWebWsController({
    transport: webSdk.transport,
    getCommunityContract: () => currentOptions?.communityContract ?? COMMUNITY_CONTRACT_VERSION,
    clientKind: resolveUserWsClientKind,
    tokenTimeoutMs: WS_TOKEN_TIMEOUT_MS,
    connectTimeoutMs: WS_CONNECTION_VALIDATION_TIMEOUT_MS,
    reconnectConnectTimeoutMs: WS_RECONNECT_CONNECT_TIMEOUT_MS,
    reconnectInitMs: WS_RECONNECT_INIT,
    reconnectMaxMs: WS_RECONNECT_MAX,
    isPaused: () => isBackground() || frozen,
    isOffline,
    isActive: () => isCurrentWsAccount(viewerUserId),
    stopOnCredentialError: () => viewerUserId !== undefined,
    resolveInactivePhase: () => inactivePhase(),
    resolveCredentials: ({ hasAuthenticatedBefore, rejectedSessionTag, upgradeAuthUnavailable }) => {
      const cur = currentSdkWsSession(viewerUserId)
      const reuse = hasAuthenticatedBefore
        || !useLocalServices
        || Number(window.location.port) === resolveLocalDefaultWsPort(useLocalServices)
      if (
        reuse
        && cur
        && cur.session.id !== rejectedSessionTag
        && rejectedSessionTag !== COOKIE_UPGRADE_SESSION_TAG
      ) {
        return { userId: cur.user.id, token: cur.session.token, sessionTag: cur.session.id }
      }
      if (!useLocalServices && viewerUserId && rejectedSessionTag === null && !upgradeAuthUnavailable) {
        return { userId: viewerUserId, token: "", sessionTag: COOKIE_UPGRADE_SESSION_TAG }
      }
      return undefined
    },
    acceptCredentials: (creds) => {
      if (viewerUserId !== undefined && creds.userId !== viewerUserId) return false
      if (creds.wsPort) wsPort = creds.wsPort
      return true
    },
    resolveUrl: (creds) => {
      const base = useLocalServices
        ? websocketUrl("user", { local: true, port: creds.wsPort ?? wsPort })
        : websocketUrl("user", { local: false, origin: window.location.origin })
      const params = new URLSearchParams({ userId: creds.userId })
      if (!useLocalServices) {
        params.set("communityContract", String(currentOptions?.communityContract ?? COMMUNITY_CONTRACT_VERSION))
        const kind = resolveUserWsClientKind()
        if (kind) params.set("clientKind", kind)
      }
      return `${base}?${params.toString()}`
    },
    onMessage: (msg, assertCurrent, contract) => {
      if (dispatchIncomingOwnerDeviceFrame(msg)) return
      if (dispatchIncomingOwnerSecurityBlockFrame(msg)) return
      const callback = onMessageRef.current
      const assertLatest = assertCurrent && (() => {
        assertCurrent()
        if (callback !== onMessageRef.current) throw new DOMException("Retired WebSocket admission", "AbortError")
      })
      if (isOwnerSecurityChangedFrame(msg)) {
        try { assertCurrent?.() } catch { return }
        dispatchIncomingOwnerSecurityChangedFrame(msg, viewerUserId)
        return
      }
      return callback(msg as WsMessageIncoming, assertLatest, contract)
    },
    onPhaseChange: (phase) =>
      runLifecycleCallback("connection-state", () => currentOptions?.onConnectionStateChange?.(phase)),
    onAuthenticated: ({ isReconnect, reconnectDurationMs }) => {
      pendingOnlineValidation = false
      pendingNetworkValidation = null
      closingSocketGeneration = null
      foregroundReconnectGeneration = null
      connectAttemptStartedAt = null
      lastHealthyNetworkProbeAt = null
      lastUnauthNetworkRecoveryAt = null
      reconcileOnlineManager()
      setActiveOwnerWsSender(sendGated)
      runLifecycleCallback("authenticated", currentOptions?.onAuthenticated)
      if (!stream.isAuthenticated()) return
      if (isReconnect) runLifecycleCallback("reconnect", () => currentOptions?.onReconnect?.({ reconnectDurationMs }))
      else runLifecycleCallback("initial-authenticated", currentOptions?.onInitialAuthenticated)
      if (stream.isAuthenticated()) activityReporter?.onAuthenticated()
    },
    onValidated: ({ reconnectDurationMs }) => {
      const fromOnline = pendingOnlineValidation
      const netProbe = pendingNetworkValidation
      pendingOnlineValidation = false
      pendingNetworkValidation = null
      reconcileOnlineManager()
      if (netProbe && reconnectDurationMs === null) {
        lastHealthyNetworkProbeAt = Date.now()
        networkProbeTelemetry.recordHealthy(netProbe.source, netProbe.startedAt)
      }
      if (reconnectDurationMs !== null) {
        runLifecycleCallback("reconnect", () => currentOptions?.onReconnect?.({ reconnectDurationMs }))
      } else if (fromOnline) {
        runLifecycleCallback("validated", currentOptions?.onValidated)
      }
    },
    onDisconnect: () => {
      const netProbe = pendingNetworkValidation
      const closedByRemote = netProbe !== null && closingSocketGeneration === netProbe.generation
      closingSocketGeneration = null
      pendingNetworkValidation = null
      pendingOnlineValidation = false
      runLifecycleCallback("disconnect", currentOptions?.onDisconnect)
      if (netProbe && !isOffline() && !isBackground() && !frozen) {
        lastUnauthNetworkRecoveryAt = Date.now()
        networkProbeTelemetry.recordDeadSocket(
          netProbe.source,
          netProbe.startedAt,
          closedByRemote ? "socket_closed" : "validation_timeout",
        )
        const cb = currentOptions?.onNetworkChange
        runLifecycleCallback("network-change", cb ? () => cb({ willReconnect: true }) : undefined)
      }
    },
    onSocketClosed: () => {
      setActiveOwnerWsSender(null)
      activityReporter?.onSocketClosed()
    },
    onClose: ({ code, wasAuthenticated, generation }) => {
      if (wasAuthenticated) closingSocketGeneration = generation
      if (Number.isInteger(code)) recordClientErrorBreadcrumb(`ws:close:${code}`)
    },
    onCredentialRejected: () => {
      if (viewerUserId === undefined || refetchUsed) return
      refetchUsed = true
      void authClient.$store.atoms.session.get().refetch({ query: { disableCookieCache: true } }).catch(() => {
        console.warn("[ws] session refetch failed")
      })
    },
    onContractMismatch: requestBusinessSchemaUpdate,
    onDroppedFrame: ({ reason, frame, byteCount }) => reportDroppedFrame(reason, frame, byteCount),
    onError: (err, ctx) => {
      if (ctx.phase === "token") {
        if (ctx.status !== undefined) console.warn("[ws] token fetch failed:", ctx.status)
        else console.warn("[ws] token fetch error:", err)
      } else if (ctx.phase === "socket") {
        console.warn("[ws] WebSocket creation failed:", err)
      } else if (ctx.phase === "listener") {
        if (ctx.async) reportDroppedFrame("invalid-payload", ctx.frame)
        else console.warn("[ws] message callback threw", { type: ctx.eventType ?? "unknown" })
      }
    },
    onConnectAttemptStart: ({ generation, isReconnect, reconnectAttempt }) => {
      suspendedAt = null
      connectAttemptStartedAt = Date.now()
      telemetry.start(generation, isReconnect, reconnectAttempt)
    },
    onConnectAttemptFinish: ({ generation, outcome, errorCode }) => {
      connectAttemptStartedAt = null
      telemetry.finish(generation, outcome, errorCode)
    },
    onConnectAttemptClear: () => {
      connectAttemptStartedAt = null
      telemetry.clear()
    },
    onPreAuthClose: ({ generation, protocolRejection, code }) => {
      connectAttemptStartedAt = null
      telemetry.onPreAuthClose(generation, isBackground() || frozen || isOffline(), protocolRejection, code)
    },
  })

  const suspend = (retireSocket: boolean) => {
    pendingOnlineValidation = false
    pendingNetworkValidation = null
    pendingNativeNetworkChange = false
    closingSocketGeneration = null
    validationNeeded = true
    suspendedAt ??= Date.now()
    stream.pause({ retireSocket, phase: "suspended" })
  }

  const suspendOffline = () => {
    pendingOnlineValidation = false
    pendingNetworkValidation = null
    pendingNativeNetworkChange = false
    closingSocketGeneration = null
    offline = true
    if (offlineCleanupApplied) return
    offlineCleanupApplied = true
    validationNeeded = true
    stream.pause({ markDisconnected: true, phase: inactivePhase("offline") })
  }

  const consumeOfflineRecovery = () => {
    if (isBrowserOffline()) {
      suspendOffline()
      return false
    }
    if (!offline && !offlineCleanupApplied) return false
    offline = false
    offlineCleanupApplied = false
    validationNeeded = true
    reconcileOnlineManager()
    return true
  }

  const recoverForeground = (
    trigger: CommunityWsLifecycleRecoveryTrigger,
    forceValidation: boolean,
    observedSuspendMs?: number,
    retireAwaitingAuth = false,
  ) => {
    consumeOfflineRecovery()
    if (isOffline()) {
      validationNeeded = true
      stream.publishPhase(inactivePhase("offline"))
      return
    }
    if (isBackground()) {
      suspend(false)
      return
    }

    frozen = false
    const status = stream.getStatus()
    if (!(forceValidation || validationNeeded) || status.isValidating) return
    const awaitingBeforeForeground = status.isAwaitingAuth && !status.hasPendingToken

    recordClientErrorBreadcrumb(`ws:fg:${trigger}`)
    const sinceSuspend = suspendedAt === null ? 0 : Math.max(0, Date.now() - suspendedAt)
    const isLongSuspend = Math.max(sinceSuspend, observedSuspendMs ?? 0) >= WS_LONG_SUSPEND_RECONNECT_MS
    const willReconnect = !status.hasPendingToken && status.isAuthenticated && isLongSuspend
    if (trigger !== "focus" || validationNeeded) {
      const cb = currentOptions?.onForeground
      runLifecycleCallback("foreground", cb ? () => cb(willReconnect ? { willReconnect: true } : undefined) : undefined)
    }
    if (isOffline() || isBackground() || stream.getStatus().hasPendingToken) return
    suspendedAt = null

    const next = stream.getStatus()
    if (next.isAuthenticated && !isLongSuspend) {
      validationNeeded = false
      stream.validateConnection()
      return
    }
    const wakeRecovery = isLongSuspend || trigger === "sentinel" || retireAwaitingAuth
    const sameAwaitingSocket = awaitingBeforeForeground && next.generation === status.generation
    if (next.isAwaitingAuth && !(wakeRecovery && sameAwaitingSocket)) return

    validationNeeded = false
    stream.reconnect({ resetBackoff: wakeRecovery })
    foregroundReconnectGeneration = stream.getStatus().generation
  }

  const recoverNetworkChange = (source: WsNetworkProbeSource) => {
    consumeOfflineRecovery()
    if (isOffline() || isBackground() || frozen) {
      networkProbeTelemetry.recordSuppressed(source, "suppressed_inactive")
      return
    }
    reconcileOnlineManager()
    const status = stream.getStatus()
    const now = Date.now()

    if (status.isAuthenticated) {
      if (status.isValidating) {
        if (pendingNetworkValidation === null) {
          recordClientErrorBreadcrumb(`ws:network_changed:${source}`)
          validationNeeded = false
          pendingNetworkValidation = {
            source,
            startedAt: analyticsNowMs(),
            generation: status.generation,
          }
          return
        }
        networkProbeTelemetry.recordSuppressed(source, "suppressed_validating")
        return
      }
      if (
        lastHealthyNetworkProbeAt !== null
        && now - lastHealthyNetworkProbeAt < WS_NETWORK_PROBE_HEALTHY_COOLDOWN_MS
      ) {
        networkProbeTelemetry.recordSuppressed(source, "suppressed_cooldown")
        return
      }
      const trigger: CommunityWsLifecycleRecoveryTrigger = "network_changed"
      recordClientErrorBreadcrumb(`ws:${trigger}:${source}`)
      validationNeeded = false
      pendingNetworkValidation = {
        source,
        startedAt: analyticsNowMs(),
        generation: status.generation,
      }
      stream.validateConnection()
      return
    }

    const isFreshConnecting = (status.hasPendingToken || status.isAwaitingAuth)
      && connectAttemptStartedAt !== null
      && now - connectAttemptStartedAt < WS_NETWORK_CONNECT_GRACE_MS
    if (isFreshConnecting) {
      if (source === "native" && foregroundReconnectGeneration === status.generation) {
        foregroundReconnectGeneration = null
        recordClientErrorBreadcrumb(`ws:network_changed:${source}`)
        networkProbeTelemetry.recordSuppressed(source, "suppressed_connecting")
        const cb = currentOptions?.onNetworkChange
        runLifecycleCallback("network-change", cb ? () => cb({ willReconnect: true }) : undefined)
        return
      }
      networkProbeTelemetry.recordSuppressed(source, "suppressed_connecting")
      return
    }
    if (
      lastUnauthNetworkRecoveryAt !== null
      && now - lastUnauthNetworkRecoveryAt < WS_NETWORK_UNAUTH_RECONNECT_COOLDOWN_MS
    ) {
      networkProbeTelemetry.recordSuppressed(source, "suppressed_cooldown")
      return
    }

    lastUnauthNetworkRecoveryAt = now
    const trigger: CommunityWsLifecycleRecoveryTrigger = "network_changed"
    recordClientErrorBreadcrumb(`ws:${trigger}:${source}`)
    networkProbeTelemetry.recordReconnectTriggered(source)
    validationNeeded = false
    stream.reconnect({ resetBackoff: true })
    if (isOffline() || isBackground() || frozen) return
    const cb = currentOptions?.onNetworkChange
    runLifecycleCallback("network-change", cb ? () => cb({ willReconnect: true }) : undefined)
  }

  const recoverFromOfflineEdge = () => {
    if (!consumeOfflineRecovery()) return false
    if (!isBackground() && !frozen) recoverForeground("online", true)
    return true
  }

  const syncViewer = (nextViewerUserId: string | null | undefined) => {
    viewerUserId = nextViewerUserId
    if (previousViewerUserId !== nextViewerUserId) {
      previousViewerUserId = nextViewerUserId
      refetchUsed = false
      pendingOnlineValidation = false
      pendingNetworkValidation = null
      pendingNativeNetworkChange = false
      closingSocketGeneration = null
      foregroundReconnectGeneration = null
      lastHealthyNetworkProbeAt = null
      lastUnauthNetworkRecoveryAt = null
      connectAttemptStartedAt = null
      networkProbeTelemetry.flush()
      wsPort = resolveLocalDefaultWsPort(useLocalServices)
      suspendedAt = null
      stream.resetAccount()
    }
    if (!nextViewerUserId) return
    return authClient.$store.atoms.session.listen((current, previous) => {
      if (current.isPending || current.error) return
      const sameOwner = current.data?.user?.id === nextViewerUserId
      const prevSess = previous?.data?.session
      const sess = current.data?.session
      if (sameOwner && prevSess?.id === sess?.id && prevSess?.token === sess?.token) return
      if (sameOwner) {
        refetchUsed = false
        stream.resetCredentials()
        const s = stream.getStatus()
        if (!prevSess && (s.hasActiveSocket || s.hasPendingToken)) return
      } else {
        stream.resetCredentials({ stopped: true })
      }
      stream.invalidateAndRetire(true)
      if (sameOwner) stream.start()
    })
  }

  const mountLifecycle = () => {
    const mountedAt = Date.now()
    lastSentinelTickAt = mountedAt
    if (isPageHidden()) suspendedAt ??= mountedAt
    const reporter = createDesktopWsActivityReporter({
      clientKind: resolveUserWsClientKind(),
      initialBackground: isBackground(),
      getAuthenticatedSocket: () => (
        stream.isAuthenticated()
          ? { send: (data) => { if (typeof data === "string") stream.sendRaw(data) } }
          : null
      ),
    })
    activityReporter = reporter
    const connection = getBrowserNetworkConnection()
    const readNetworkFingerprint = (): string | null => {
      if (!connection) return null
      const type = typeof connection.type === "string" ? connection.type : ""
      const effectiveType = typeof connection.effectiveType === "string" ? connection.effectiveType : ""
      if (!type && !effectiveType) return null
      return `${type}|${effectiveType}`
    }
    let lastNetworkFingerprint = readNetworkFingerprint()
    const clearNetworkDebounce = () => {
      if (networkChangeDebounceTimer === null) return
      clearTimeout(networkChangeDebounceTimer)
      networkChangeDebounceTimer = null
    }
    const onBrowserNetworkChange = () => {
      if (isBackground() || isOffline() || frozen) return
      const nextFingerprint = readNetworkFingerprint()
      if (
        nextFingerprint !== null
        && lastNetworkFingerprint !== null
        && nextFingerprint === lastNetworkFingerprint
      ) {
        return
      }
      lastNetworkFingerprint = nextFingerprint
      clearNetworkDebounce()
      networkChangeDebounceTimer = setTimeout(() => {
        networkChangeDebounceTimer = null
        recoverNetworkChange("browser")
      }, WS_NETWORK_CHANGE_DEBOUNCE_MS)
    }
    connection?.addEventListener?.("change", onBrowserNetworkChange)

    const unregisterProbe = viewerUserId !== null
      ? registerActiveUserWsNetworkProbe((source) => recoverNetworkChange(source))
      : () => undefined
    const unlistenNative = listenNativeWindowLifecycle({
      suspended: () => {
        nativeSuspended = true
        reporter.setBackground(true)
        suspend(false)
      },
      resumed: () => {
        nativeSuspended = false
        reporter.setBackground(isBackground())
        recoverForeground("resume", true, undefined, true)
        if (!isBackground() && pendingNativeNetworkChange) {
          pendingNativeNetworkChange = false
          recoverNetworkChange("native")
        }
      },
      networkChanged: () => {
        lastNetworkFingerprint = readNetworkFingerprint()
        clearNetworkDebounce()
        if (isBackground() && !nativeSuspended) {
          pendingNativeNetworkChange = true
          networkProbeTelemetry.recordSuppressed("native", "suppressed_inactive")
          return
        }
        recoverNetworkChange("native")
      },
    })
    stream.start()

    const docEvents: ReadonlyArray<readonly [string, EventListener]> = [
      ["visibilitychange", () => {
        reporter.setBackground(isBackground())
        if (isBackground()) {
          suspend(false)
          return
        }
        recoverForeground("visibility", false)
        if (pendingNativeNetworkChange) {
          pendingNativeNetworkChange = false
          recoverNetworkChange("native")
        }
      }],
      ["freeze", () => {
        frozen = true
        suspend(true)
      }],
      ["resume", () => recoverForeground("resume", true)],
    ]
    const winEvents: ReadonlyArray<readonly [string, EventListener]> = [
      ["pageshow", (event) => {
        const persisted = (event as PageTransitionEvent)?.persisted
        recordClientErrorBreadcrumb(persisted ? "vis:pageshow:bf" : "vis:pageshow")
        recoverForeground("pageshow", Boolean(persisted))
      }],
      ["focus", (event) => { if (event.target === window) recoverForeground("focus", true) }],
      ["online", () => {
        if (recoverFromOfflineEdge() || isPaused() || stream.getStatus().hasPendingToken) return
        if (!stream.isAuthenticated()) return
        pendingOnlineValidation = true
        reconcileOnlineManager()
        stream.validateConnection()
      }],
      ["offline", suspendOffline],
    ]
    const toggle = (op: "addEventListener" | "removeEventListener") => {
      if (typeof document !== "undefined") for (const [t, fn] of docEvents) document[op](t, fn)
      if (typeof window !== "undefined") for (const [t, fn] of winEvents) window[op](t, fn)
    }
    toggle("addEventListener")

    sentinelInterval = setInterval(() => {
      const now = Date.now()
      const elapsedMs = Math.max(0, now - lastSentinelTickAt)
      lastSentinelTickAt = now
      if (recoverFromOfflineEdge()) return
      if (!isBackground() && !isOffline() && elapsedMs >= WS_FOREGROUND_SUSPENSION_GAP_MS) {
        recoverForeground("sentinel", true, elapsedMs)
      }
    }, WS_FOREGROUND_SENTINEL_INTERVAL_MS)

    return () => {
      unregisterProbe()
      setActiveOwnerWsSender(null)
      reporter.dispose()
      activityReporter = null
      unlistenNative()
      clearNetworkDebounce()
      connection?.removeEventListener?.("change", onBrowserNetworkChange)
      lastHealthyNetworkProbeAt = null
      lastUnauthNetworkRecoveryAt = null
      connectAttemptStartedAt = null
      pendingNetworkValidation = null
      pendingNativeNetworkChange = false
      closingSocketGeneration = null
      foregroundReconnectGeneration = null
      pendingOnlineValidation = false
      networkProbeTelemetry.flush()
      nativeSuspended = false
      suspendedAt = null
      toggle("removeEventListener")
      if (sentinelInterval !== null) clearInterval(sentinelInterval)
      sentinelInterval = null
      stream.close()
    }
  }

  const sendGated = wrapUserWsSender((frame) => stream.send(frame))

  return {
    syncOptions: (next: UseUserWsOptions | undefined) => { currentOptions = next },
    syncViewer,
    mountLifecycle,
    send: sendGated,
    reconnectNow: () => {
      refetchUsed = false
      telemetry.clear()
      consumeOfflineRecovery()
      if (isOffline()) {
        validationNeeded = true
        stream.resetCredentials({ keepRejected: true })
        stream.pause({ markDisconnected: true, phase: inactivePhase("offline") })
        return
      }
      if (!isBackground() && !frozen) validationNeeded = false
      stream.reconnect({ keepRejectedCredential: true })
    },
  }
}

export { triggerActiveUserWsNetworkProbe }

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

  const send = useCallback((msg: object) => { controllerRef.current!.send(msg) }, [])
  const reconnectNow = useCallback(() => { controllerRef.current!.reconnectNow() }, [])
  return { send, reconnectNow }
}
