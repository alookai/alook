import { onlineManager } from "@tanstack/react-query"
import {
  isCommunityEventType,
  type CommunityBrowserEventFailureReason,
} from "@alook/shared"
import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics"
import { reportClientError } from "@/lib/client-errors"
import { analyticsNowMs, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { authClient } from "@/lib/auth-client"

export const WS_RECONNECT_INIT = Number(process.env.NEXT_PUBLIC_WS_RECONNECT_DELAY_MS) || 1000
export const WS_RECONNECT_MAX = Number(process.env.NEXT_PUBLIC_WS_RECONNECT_MAX_DELAY_MS) || 30_000
export const WS_TOKEN_TIMEOUT_MS = Number(process.env.NEXT_PUBLIC_WS_TOKEN_TIMEOUT_MS) || 10_000

export function createWsConnectTelemetry() {
  let attempt: {
    generation: number
    startedAt: number
    surface: "initial" | "reconnect"
    target: "first_attempt" | "backoff_retry"
    reconnectAttempt: number
  } | null = null
  let consecutiveConnectTimeouts = 0
  const clear = () => {
    attempt = null
    consecutiveConnectTimeouts = 0
  }
  const start = (generation: number, reconnect: boolean, reconnectAttempt = 0) => {
    if (reconnectAttempt === 0) consecutiveConnectTimeouts = 0
    attempt = {
      generation,
      startedAt: analyticsNowMs(),
      surface: reconnect ? "reconnect" : "initial",
      target: reconnectAttempt === 0 ? "first_attempt" : "backoff_retry",
      reconnectAttempt,
    }
  }
  const finish = (generation: number, outcome: "ok" | "error" | "timeout", errorCode?: string) => {
    if (!attempt || attempt.generation !== generation) return
    const current = attempt
    attempt = null
    if (outcome === "timeout" && errorCode === "connect_timeout") {
      consecutiveConnectTimeouts += 1
      if (current.reconnectAttempt >= 2 && consecutiveConnectTimeouts >= 2) return
    } else {
      consecutiveConnectTimeouts = 0
    }
    trackAnalyticsEvent({
      kind: "operation",
      name: "ws.connect",
      surface: current.surface,
      target: current.target,
      outcome,
      ...(errorCode ? { errorCode } : {}),
      durationMs: Math.max(0, analyticsNowMs() - current.startedAt),
    })
  }
  const onPreAuthClose = (
    generation: number,
    suppressed: boolean,
    protocolRejection: unknown,
    code: unknown,
  ) => {
    if (suppressed) { clear(); return }
    const closeCode = protocolRejection
      ? "contract_mismatch"
      : Number.isInteger(code) ? `ws_close_${code}` : "ws_closed"
    finish(generation, "error", closeCode)
  }
  return { start, finish, clear, onPreAuthClose }
}

import type { WsNetworkProbeTriggerSource } from "@/lib/ws-network-probe-bridge"

export type WsNetworkProbeSource = WsNetworkProbeTriggerSource
export type WsNetworkProbeSuppressedReason =
  | "suppressed_cooldown"
  | "suppressed_validating"
  | "suppressed_connecting"
  | "suppressed_inactive"

export function createWsNetworkProbeTelemetry(suppressedSummaryMs: number) {
  let suppressedWindowStartedAt: number | null = null
  const suppressedCounts = new Map<
    string,
    { surface: WsNetworkProbeSource; target: WsNetworkProbeSuppressedReason; count: number }
  >()

  const flushSuppressed = (force: boolean) => {
    if (suppressedCounts.size === 0) return
    if (
      !force
      && suppressedWindowStartedAt !== null
      && analyticsNowMs() - suppressedWindowStartedAt < suppressedSummaryMs
    ) {
      return
    }
    for (const entry of suppressedCounts.values()) {
      trackAnalyticsEvent({
        kind: "operation",
        name: "ws.network_probe",
        surface: entry.surface,
        target: entry.target,
        outcome: "ok",
        value: Math.min(entry.count, ANALYTICS_PUBLIC_MAX_VALUE),
      })
    }
    suppressedCounts.clear()
    suppressedWindowStartedAt = null
  }

  const recordSuppressed = (
    surface: WsNetworkProbeSource,
    target: WsNetworkProbeSuppressedReason,
  ) => {
    const now = analyticsNowMs()
    suppressedWindowStartedAt ??= now
    const key = `${surface}:${target}`
    const existing = suppressedCounts.get(key)
    if (existing) existing.count += 1
    else suppressedCounts.set(key, { surface, target, count: 1 })
    if (now - suppressedWindowStartedAt >= suppressedSummaryMs) flushSuppressed(true)
  }

  const recordHealthy = (surface: WsNetworkProbeSource, startedAt: number) => {
    flushSuppressed(false)
    trackAnalyticsEvent({
      kind: "operation",
      name: "ws.network_probe",
      surface,
      target: "healthy",
      outcome: "ok",
      durationMs: Math.max(0, analyticsNowMs() - startedAt),
    })
  }

  const recordDeadSocket = (
    surface: WsNetworkProbeSource,
    startedAt: number,
    reason: "validation_timeout" | "socket_closed",
  ) => {
    flushSuppressed(false)
    trackAnalyticsEvent({
      kind: "operation",
      name: "ws.network_probe",
      surface,
      target: "dead_socket",
      outcome: reason === "validation_timeout" ? "timeout" : "error",
      errorCode: reason,
      durationMs: Math.max(0, analyticsNowMs() - startedAt),
    })
  }

  const recordReconnectTriggered = (surface: WsNetworkProbeSource) => {
    flushSuppressed(false)
    trackAnalyticsEvent({
      kind: "operation",
      name: "ws.network_probe",
      surface,
      target: "reconnect_triggered",
      outcome: "ok",
    })
  }

  return {
    recordSuppressed,
    recordHealthy,
    recordDeadSocket,
    recordReconnectTriggered,
    flush: () => flushSuppressed(true),
  }
}

export function currentSdkWsSession(viewerUserId: string | null | undefined) {
  if (!viewerUserId) return
  const current = authClient.$store.atoms.session.get()
  const data = current.data
  const session = data?.session
  if (
    current.isPending
    || current.error
    || data?.user?.id !== viewerUserId
    || !session
    || session.userId !== viewerUserId
    || !session.id
    || !session.token
  ) {
    return
  }
  const expiresAt = session.expiresAt
  if (
    !(expiresAt instanceof Date)
    || !Number.isFinite(expiresAt.getTime())
    || expiresAt.getTime() <= Date.now()
  ) {
    return
  }
  return data
}

export function isCurrentWsAccount(viewerUserId: string | null | undefined): boolean {
  if (viewerUserId === undefined) return true
  if (!viewerUserId) return false
  const current = authClient.$store.atoms.session.get()
  return current.isPending || Boolean(current.error) || current.data?.user?.id === viewerUserId
}

export function isPageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden"
}

export type BrowserNetworkInformation = {
  type?: string
  effectiveType?: string
  addEventListener?: (type: "change", listener: EventListener) => void
  removeEventListener?: (type: "change", listener: EventListener) => void
}

export function getBrowserNetworkConnection(): BrowserNetworkInformation | null {
  if (typeof navigator === "undefined") return null
  const nav = navigator as Navigator & { connection?: BrowserNetworkInformation }
  const conn = nav.connection
  if (!conn || typeof conn.addEventListener !== "function" || typeof conn.removeEventListener !== "function") {
    return null
  }
  return conn
}

export function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

export function reconcileOnlineManager(): void {
  if (!isBrowserOffline() && !onlineManager.isOnline()) {
    onlineManager.setOnline(true)
    if (typeof navigator !== "undefined" && navigator.onLine === true) {
      reportClientError("Reconciled stuck offline QueryClient onlineManager", {
        kind: "sync_online_reconciled",
        boundary: "use_user_ws",
        code: "online_manager_reconciled",
        noStack: true,
      })
    }
  }
}

export function runLifecycleCallback(
  name:
    | "authenticated"
    | "initial-authenticated"
    | "connection-state"
    | "disconnect"
    | "foreground"
    | "network-change"
    | "reconnect"
    | "validated",
  callback: (() => void | Promise<void>) | undefined,
): void {
  if (!callback) return
  try {
    const result = callback()
    if (result && typeof result.then === "function") {
      void result.catch(() => {
        console.warn("[ws] lifecycle callback rejected", { callback: name })
      })
    }
  } catch {
    console.warn("[ws] lifecycle callback threw", { callback: name })
  }
}

export function reportDroppedFrame(
  reason: CommunityBrowserEventFailureReason,
  value?: Record<string, unknown>,
  byteCount?: number,
): void {
  const rawType = value?.type
  const type = isCommunityEventType(rawType) ? rawType : "unknown"
  const metadata = {
    reason,
    type,
    ...(byteCount === undefined ? {} : { byteCount }),
  }
  console.warn("[ws] frame dropped", { event: "community_ws_frame_dropped", ...metadata })
}
