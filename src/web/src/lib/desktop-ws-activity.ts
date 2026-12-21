import { USER_WS_CLIENT_ACTIVITY_EVENT, type UserWsClientActivityFrame, type UserWsClientKind } from "@alook/shared"
import { isDesktop, isMobile } from "@alook/shared/mode"

export const DESKTOP_ACTIVITY_REFRESH_THROTTLE_MS = 60_000
export const DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS = 120_000

const INTERACTION_EVENTS = ["pointerdown", "keydown", "wheel", "focus"] as const

export type DesktopWsActivityReporter = {
  onAuthenticated: () => void
  onSocketClosed: () => void
  setBackground: (background: boolean) => void
  dispose: () => void
}

const NOOP_REPORTER: DesktopWsActivityReporter = {
  onAuthenticated: () => {},
  onSocketClosed: () => {},
  setBackground: () => {},
  dispose: () => {},
}

export function resolveUserWsClientKind(): UserWsClientKind {
  if (isDesktop()) return "desktop"
  if (isMobile()) return "mobile"
  return "web"
}

export function createDesktopWsActivityReporter(options: {
  clientKind: UserWsClientKind
  getAuthenticatedSocket: () => Pick<WebSocket, "send"> | null
  initialBackground?: boolean
  refreshThrottleMs?: number
  idleTimeoutMs?: number
}): DesktopWsActivityReporter {
  if (options.clientKind !== "desktop") return NOOP_REPORTER

  const refreshThrottleMs = options.refreshThrottleMs ?? DESKTOP_ACTIVITY_REFRESH_THROTTLE_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS
  let disposed = false
  let background = Boolean(options.initialBackground)
  let activeReported = false
  let lastInteractionAt = background ? -Infinity : Date.now()
  let lastActiveSentAt = -Infinity
  let idleTimer: ReturnType<typeof setTimeout> | null = null

  const sendActivity = (active: boolean): boolean => {
    const ws = options.getAuthenticatedSocket()
    if (!ws) return false
    const frame: UserWsClientActivityFrame = { type: USER_WS_CLIENT_ACTIVITY_EVENT, active }
    try {
      ws.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  const resetReported = (notifyInactive: boolean) => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
    const wasActive = activeReported
    activeReported = false
    lastActiveSentAt = -Infinity
    if (notifyInactive && !disposed && wasActive) sendActivity(false)
  }

  const scheduleIdleTimer = (delayMs: number) => {
    if (idleTimer !== null || disposed || background) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (disposed || background || !activeReported) return
      const remaining = idleTimeoutMs - (Date.now() - lastInteractionAt)
      if (remaining > 0) scheduleIdleTimer(remaining)
      else resetReported(true)
    }, Math.max(1, delayMs))
  }

  const reportActive = (force: boolean) => {
    if (disposed || background) return
    const now = Date.now()
    const remaining = idleTimeoutMs - (now - lastInteractionAt)
    if (remaining <= 0) return
    if ((force || !activeReported || now - lastActiveSentAt >= refreshThrottleMs) && sendActivity(true)) {
      activeReported = true
      lastActiveSentAt = now
    }
    if (activeReported) scheduleIdleTimer(remaining)
  }

  const onInteraction = () => {
    if (disposed || background) return
    lastInteractionAt = Date.now()
    reportActive(false)
  }
  const onPageHide = () => resetReported(true)

  if (typeof window !== "undefined") {
    for (const event of INTERACTION_EVENTS) window.addEventListener(event, onInteraction, { passive: true })
    window.addEventListener("pagehide", onPageHide)
  }

  return {
    onAuthenticated: () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      reportActive(true)
    },
    onSocketClosed: () => resetReported(false),
    setBackground: (nextBackground: boolean) => {
      if (disposed || background === nextBackground) return
      background = nextBackground
      if (background) {
        resetReported(true)
        return
      }
      lastInteractionAt = Date.now()
      reportActive(true)
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      resetReported(false)
      if (typeof window !== "undefined") {
        for (const event of INTERACTION_EVENTS) window.removeEventListener(event, onInteraction)
        window.removeEventListener("pagehide", onPageHide)
      }
    },
  }
}
