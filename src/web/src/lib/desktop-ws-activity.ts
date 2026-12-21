import {
  USER_WS_CLIENT_ACTIVITY_EVENT,
  type UserWsClientActivityFrame,
  type UserWsClientKind,
} from "@alook/shared"
import { isDesktop, isMobile } from "@alook/shared/mode"
import { listenNativeWindowLifecycle } from "@/lib/native-window-lifecycle"

export const DESKTOP_ACTIVITY_REFRESH_THROTTLE_MS = 45_000
export const DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS = 120_000

const INTERACTION_EVENTS = ["pointerdown", "keydown", "wheel", "focus"] as const

export type DesktopWsActivityReporter = {
  onAuthenticated: () => void
  onSocketClosed: () => void
  dispose: () => void
}

const NOOP_REPORTER: DesktopWsActivityReporter = {
  onAuthenticated: () => {},
  onSocketClosed: () => {},
  dispose: () => {},
}

export function resolveUserWsClientKind(): UserWsClientKind {
  if (isDesktop()) return "desktop"
  if (isMobile()) return "mobile"
  return "web"
}

export type DesktopWsActivityReporterOptions = {
  clientKind: UserWsClientKind
  getAuthenticatedSocket: () => Pick<WebSocket, "send"> | null
  refreshThrottleMs?: number
  idleTimeoutMs?: number
  listenNativeLifecycle?: typeof listenNativeWindowLifecycle
}

export function createDesktopWsActivityReporter(
  options: DesktopWsActivityReporterOptions,
): DesktopWsActivityReporter {
  if (options.clientKind !== "desktop") return NOOP_REPORTER

  const refreshThrottleMs = options.refreshThrottleMs ?? DESKTOP_ACTIVITY_REFRESH_THROTTLE_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS
  const listenNative = options.listenNativeLifecycle ?? listenNativeWindowLifecycle

  let disposed = false
  let suspended = false
  let activeReported = false
  let lastActiveSentAt = -Infinity
  let idleTimer: ReturnType<typeof setTimeout> | null = null

  const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden"

  const sendActivity = (active: boolean): boolean => {
    const ws = options.getAuthenticatedSocket()
    if (!ws) return false
    const frame: UserWsClientActivityFrame = {
      type: USER_WS_CLIENT_ACTIVITY_EVENT,
      active,
    }
    try {
      ws.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  const scheduleIdleTimer = () => {
    clearIdleTimer()
    if (disposed || suspended || isHidden()) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (disposed || !activeReported) return
      activeReported = false
      lastActiveSentAt = -Infinity
      sendActivity(false)
    }, idleTimeoutMs)
  }

  const reportActive = (force = false) => {
    if (disposed || suspended || isHidden()) return
    const now = Date.now()
    if (force || !activeReported || now - lastActiveSentAt >= refreshThrottleMs) {
      if (sendActivity(true)) {
        activeReported = true
        lastActiveSentAt = now
      }
    }
    if (activeReported) scheduleIdleTimer()
  }

  const reportInactive = () => {
    clearIdleTimer()
    if (disposed || !activeReported) return
    activeReported = false
    lastActiveSentAt = -Infinity
    sendActivity(false)
  }

  const onInteraction = () => reportActive(false)
  const onVisibilityChange = () => {
    if (isHidden()) reportInactive()
    else reportActive(true)
  }
  const onPageHide = () => reportInactive()

  const unlistenNative = listenNative({
    suspended: () => {
      suspended = true
      reportInactive()
    },
    resumed: () => {
      suspended = false
      reportActive(true)
    },
  })

  if (typeof window !== "undefined") {
    for (const event of INTERACTION_EVENTS) {
      window.addEventListener(event, onInteraction, { passive: true })
    }
    window.addEventListener("pagehide", onPageHide)
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange)
  }

  return {
    onAuthenticated: () => reportActive(true),
    onSocketClosed: () => {
      clearIdleTimer()
      activeReported = false
      lastActiveSentAt = -Infinity
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      clearIdleTimer()
      activeReported = false
      lastActiveSentAt = -Infinity
      unlistenNative()
      if (typeof window !== "undefined") {
        for (const event of INTERACTION_EVENTS) {
          window.removeEventListener(event, onInteraction)
        }
        window.removeEventListener("pagehide", onPageHide)
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange)
      }
    },
  }
}
