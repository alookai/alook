import { USER_WS_CLIENT_ACTIVITY_EVENT, type UserWsClientActivityFrame, type UserWsClientKind } from "@alook/shared"
import { isDesktop, isMobile, tauriInvoke } from "@alook/shared/mode"
import { sendUserWsFrame } from "@/lib/owner-auth/egress-stub"

export const DESKTOP_ACTIVITY_REFRESH_THROTTLE_MS = 60_000
export const DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS = 120_000

const OS_POLL_INTERVAL_MS = 30_000
const INTERACTION_EVENTS = ["pointerdown", "keydown", "wheel", "focus"] as const

export type DesktopSystemIdleSnapshot = { idleSeconds: number | null; locked: boolean }

export type DesktopWsActivityReporter = {
  onAuthenticated: () => void
  onSocketClosed: () => void
  setBackground: (background: boolean) => void
  dispose: () => void
}

const noop = () => {}
const NOOP_REPORTER: DesktopWsActivityReporter = {
  onAuthenticated: noop,
  onSocketClosed: noop,
  setBackground: noop,
  dispose: noop,
}

export function resolveUserWsClientKind(): UserWsClientKind {
  if (isDesktop()) return "desktop"
  if (isMobile()) return "mobile"
  return "web"
}

function parseOsIdleSnapshot(raw: unknown): DesktopSystemIdleSnapshot | null {
  if (!raw || typeof raw !== "object") return null
  const { idleSeconds, locked } = raw as Record<string, unknown>
  if (typeof locked !== "boolean") return null
  if (idleSeconds !== null && (typeof idleSeconds !== "number" || !Number.isFinite(idleSeconds) || idleSeconds < 0)) return null
  return { idleSeconds, locked }
}

export function createDesktopWsActivityReporter(options: {
  clientKind: UserWsClientKind
  getAuthenticatedSocket: () => Pick<WebSocket, "send"> | null
  initialBackground?: boolean
  refreshThrottleMs?: number
  idleTimeoutMs?: number
  readOsIdleSnapshot?: () => Promise<DesktopSystemIdleSnapshot>
}): DesktopWsActivityReporter {
  if (options.clientKind !== "desktop") return NOOP_REPORTER

  const refreshThrottleMs = options.refreshThrottleMs ?? DESKTOP_ACTIVITY_REFRESH_THROTTLE_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS
  const readOsIdleSnapshot = options.readOsIdleSnapshot
    ?? (() => tauriInvoke<DesktopSystemIdleSnapshot>("desktop_system_idle_snapshot"))
  let disposed = false
  let authenticated = false
  let background = Boolean(options.initialBackground)
  let activeReported = false
  let lastInteractionAt = background ? -Infinity : Date.now()
  let lastActiveSentAt = -Infinity
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let idleTimerTargetAt = Infinity
  let osPollTimer: ReturnType<typeof setInterval> | null = null
  let osProbeState: "unknown" | "supported" | "unsupported" = "unknown"
  let sessionGeneration = 0
  let inFlightGeneration = -1

  const blockedByBackground = () => background && osProbeState !== "supported"
  const sendActivity = (active: boolean): boolean => {
    const ws = options.getAuthenticatedSocket()
    if (!ws) return false
    try {
      sendUserWsFrame(
        (frame) => ws.send(JSON.stringify(frame)),
        { type: USER_WS_CLIENT_ACTIVITY_EVENT, active } satisfies UserWsClientActivityFrame,
      )
      return true
    } catch {
      return false
    }
  }
  const clearIdleTimer = () => {
    if (idleTimer !== null) clearTimeout(idleTimer)
    idleTimer = null
    idleTimerTargetAt = Infinity
  }
  const stopOsPolling = () => {
    if (osPollTimer !== null) clearInterval(osPollTimer)
    osPollTimer = null
  }
  const resetReported = (notifyInactive: boolean) => {
    clearIdleTimer()
    const wasActive = activeReported
    activeReported = false
    lastActiveSentAt = -Infinity
    if (notifyInactive && !disposed && wasActive) sendActivity(false)
  }
  const endSession = (notifyInactive: boolean) => {
    authenticated = false
    sessionGeneration += 1
    stopOsPolling()
    resetReported(notifyInactive)
  }
  const scheduleIdleTimer = (delayMs: number) => {
    if (disposed || blockedByBackground()) return
    const boundedDelay = Math.max(1, delayMs)
    const targetAt = Date.now() + boundedDelay
    if (idleTimer !== null && targetAt >= idleTimerTargetAt) return
    clearIdleTimer()
    idleTimerTargetAt = targetAt
    idleTimer = setTimeout(() => {
      idleTimer = null
      idleTimerTargetAt = Infinity
      if (disposed || blockedByBackground() || !activeReported) return
      const remaining = idleTimeoutMs - (Date.now() - lastInteractionAt)
      if (remaining > 0) scheduleIdleTimer(remaining)
      else if (osProbeState === "supported") void pollOsIdle()
      else resetReported(true)
    }, boundedDelay)
  }
  const reportActive = (force: boolean) => {
    if (disposed || blockedByBackground()) return
    const now = Date.now()
    const remaining = idleTimeoutMs - (now - lastInteractionAt)
    if (remaining <= 0) return
    if ((force || !activeReported || now - lastActiveSentAt >= refreshThrottleMs) && sendActivity(true)) {
      activeReported = true
      lastActiveSentAt = now
    }
    if (activeReported) scheduleIdleTimer(remaining)
  }
  const pollOsIdle = async () => {
    if (disposed || !authenticated || osProbeState === "unsupported" || inFlightGeneration === sessionGeneration) return
    const generation = sessionGeneration
    inFlightGeneration = generation
    let snapshot: DesktopSystemIdleSnapshot | null = null
    let failed = false
    try {
      snapshot = parseOsIdleSnapshot(await readOsIdleSnapshot())
    } catch {
      failed = true
    } finally {
      if (inFlightGeneration === generation) inFlightGeneration = -1
    }
    if (disposed || generation !== sessionGeneration) return
    if (!snapshot || (snapshot.idleSeconds === null && !snapshot.locked)) {
      osProbeState = "unsupported"
      stopOsPolling()
      if (failed && (background || idleTimeoutMs - (Date.now() - lastInteractionAt) <= 0)) resetReported(true)
      return
    }
    osProbeState = "supported"
    osPollTimer ??= setInterval(() => void pollOsIdle(), OS_POLL_INTERVAL_MS)
    const now = Date.now()
    const idleMs = (snapshot.idleSeconds ?? 0) * 1000
    if (snapshot.locked || (snapshot.idleSeconds !== null && idleMs >= idleTimeoutMs)) {
      lastInteractionAt = snapshot.locked ? -Infinity : now - idleMs
      resetReported(true)
    } else if (snapshot.idleSeconds !== null) {
      lastInteractionAt = now - idleMs
      reportActive(false)
    }
  }
  const onInteraction = () => {
    if (disposed || background) return
    lastInteractionAt = Date.now()
    reportActive(false)
  }
  const onPageHide = () => endSession(true)
  if (typeof window !== "undefined") {
    for (const event of INTERACTION_EVENTS) window.addEventListener(event, onInteraction, { passive: true })
    window.addEventListener("pagehide", onPageHide)
  }

  return {
    onAuthenticated: () => {
      if (disposed) return
      authenticated = true
      sessionGeneration += 1
      clearIdleTimer()
      if (osProbeState === "supported") {
        osPollTimer ??= setInterval(() => void pollOsIdle(), OS_POLL_INTERVAL_MS)
        void pollOsIdle()
      } else {
        reportActive(true)
        if (osProbeState === "unknown") void pollOsIdle()
      }
    },
    onSocketClosed: () => endSession(false),
    setBackground: (nextBackground: boolean) => {
      if (disposed || background === nextBackground) return
      background = nextBackground
      if (background) {
        if (osProbeState !== "supported") resetReported(true)
      } else {
        lastInteractionAt = Date.now()
        reportActive(true)
      }
      if (authenticated && (osProbeState === "supported" || (background && osProbeState === "unknown"))) void pollOsIdle()
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      endSession(false)
      if (typeof window !== "undefined") {
        for (const event of INTERACTION_EVENTS) window.removeEventListener(event, onInteraction)
        window.removeEventListener("pagehide", onPageHide)
      }
    },
  }
}
