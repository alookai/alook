"use client"

import { Component, Suspense, lazy, useCallback, useEffect, useRef, type ErrorInfo, type ReactNode } from "react"
import { usePathname } from "next/navigation"
import * as m from "#paraglide/messages"
import { useSelector } from "@tanstack/react-store"
import { isMobile, isTauri } from "@alook/shared/mode"
import {
  attachDocumentUpdateSignals,
  businessSchemaLifecycle,
  discoverDocumentUpdate,
  maybeAutoUpdateHiddenDocument,
  noteNativeLifecycleState,
  notePageLifecycleFreeze,
  notePageLifecycleResume,
  reloadBusinessSchemaUpdate,
  rememberBusinessUpdateAttempt,
  retryBusinessSchemaUpdate,
} from "@/lib/business-schema-lifecycle"
import {
  armPushActivationLock,
  armShareInLock,
  isDocumentCleanForAutoUpdate,
  releasePushActivationLock,
  releaseShareInLock,
  subscribeAutoReloadBlockerChanges,
} from "@/lib/service-worker/auto-reload-guard"
import {
  WORKER_VERSION_PROBE,
  isBusinessDocumentPath,
  isCurrentBusinessDocument,
  probeBusinessIdentity,
  stripBusinessUpdateParams,
} from "@/lib/service-worker/business-upgrade"
import { WEB_BUILD_ID } from "@/lib/web-build"
import { listenNativeWindowLifecycle } from "@/lib/native-window-lifecycle"
import { useBlockingNativeBack } from "@/hooks/use-blocking-native-back"
import { useBusinessRouteEntryCheck, useClientErrorTelemetry } from "@/hooks/use-auto-reload-blocker"
import { reportClientError } from "@alook/shared/client-errors/collector"
import { publicTid } from "@/lib/public-testids"

const VISIBLE_UPDATE_CHECK_INTERVAL_MS = 600_000
const SW_UPDATE_COOLDOWN_MS = 60_000
const SW_WAITING_STUCK_TIMEOUT_MS = 15_000
const SW_LIFECYCLE_DEADLINE_MS = 5_000
const SW_REGISTER_TIMEOUT_RETRY_DELAYS_MS = [1_500, 3_000] as const
const SW_STALE_UPDATE_RETRY_DELAYS_MS = [1_500, 3_000] as const
const SW_WAITING_RECOVERY_TIMEOUT_MS = 6_000
const SW_UNREGISTER_RECOVERY_TIMEOUT_MS = 4_000
const SW_HANDOVER_DEFER_TTL_MS = 3_000
const SW_HANDOVER_RECOVERY_STORAGE_KEY = "alook:sw-handover-recovery"
let waitingStuckReported = false
let registerFailedReported = false

function withSwDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ timedOut: true })
    }, timeoutMs)
    work.then(
      value => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ timedOut: false, value })
      },
      error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function hasHandoverRecoveryAttempted(): boolean {
  try {
    return sessionStorage.getItem(SW_HANDOVER_RECOVERY_STORAGE_KEY) === WEB_BUILD_ID
  } catch {
    return true
  }
}

function markHandoverRecoveryAttempted(): boolean {
  try {
    if (sessionStorage.getItem(SW_HANDOVER_RECOVERY_STORAGE_KEY) === WEB_BUILD_ID) return false
    sessionStorage.setItem(SW_HANDOVER_RECOVERY_STORAGE_KEY, WEB_BUILD_ID)
    return sessionStorage.getItem(SW_HANDOVER_RECOVERY_STORAGE_KEY) === WEB_BUILD_ID
  } catch {
    return false
  }
}

function buildCleanCurrentBusinessHref(): string | null {
  try {
    const url = new URL(window.location.href)
    if (!isBusinessDocumentPath(url.pathname)) return null
    stripBusinessUpdateParams(url)
    return url.href
  } catch {
    return null
  }
}

const LazyBusinessSchemaUpdateOverlayContent = lazy(() =>
  import("./business-schema-update-overlay").then((module) => ({
    default: module.BusinessSchemaUpdateOverlayContent,
  })),
)

class UpdateOverlayErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    reportClientError(error, {
      defaultKind: "react_boundary",
      boundary: "update_overlay_boundary",
      componentStack: errorInfo.componentStack,
    })
  }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

function renderOverlayFallback(phase: "updating" | "failed", showReload: boolean): ReactNode {
  const buttonClass =
    "relative inline-flex h-10 items-center justify-center rounded-full border border-input "
    + "bg-background px-6 text-sm font-medium alook-btn-touch max-sm:after:absolute max-sm:after:content-['']"
  if (phase === "failed") {
    return (
      <>
        <p className="text-sm font-medium">{m.errors_update_failed()}</p>
        <button type="button" className={buttonClass} onClick={retryBusinessSchemaUpdate}>
          {m.common_action_try_again()}
        </button>
      </>
    )
  }
  return (
    <>
      <p className="text-sm font-medium text-muted-foreground">{m.errors_updating()}</p>
      {showReload && (
        <button type="button" className={buttonClass} onClick={reloadBusinessSchemaUpdate}>
          {m.errors_reload_now()}
        </button>
      )}
    </>
  )
}

export function ServiceWorkerRegistration() {
  const pathname = usePathname()
  const update = useSelector(businessSchemaLifecycle, state => state)
  const phase = update.phase
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const lastSwUpdateAtRef = useRef(Number.NEGATIVE_INFINITY)
  const didInitialCheckRef = useRef(false)
  const pendingForceRegisterRef = useRef(false)
  const isBusinessRoute = pathname !== null ? isBusinessDocumentPath(pathname) : isCurrentBusinessDocument()
  const overlayVisible = phase !== "current"
    && isCurrentBusinessDocument()
    && (pathname === null || isBusinessDocumentPath(pathname))
  const getOverlayElement = useCallback(() => (overlayVisible ? overlayRef.current : null), [overlayVisible])
  useBlockingNativeBack(getOverlayElement, overlayVisible)
  useBusinessRouteEntryCheck(pathname)
  useClientErrorTelemetry(pathname)

  useEffect(() => {
    if (typeof window !== "undefined") {
      (window as Window & { __ALOOK_HYDRATED__?: number }).__ALOOK_HYDRATED__ = 1
    }
    if (rememberBusinessUpdateAttempt()) pendingForceRegisterRef.current = true
    if (process.env.NODE_ENV !== "production") return
    let disposed = false
    let pageFrozen = false
    let nativeSuspended = false
    let registrationPromise: Promise<void> | null = null
    let periodicTimer: ReturnType<typeof setInterval> | undefined
    let trackedRegistration: ServiceWorkerRegistration | null = null
    let trackedInstalling: ServiceWorker | null = null
    let trackedWaiting: ServiceWorker | null = null
    let waitingStuckTimer: ReturnType<typeof setTimeout> | undefined
    let waitingRecoveryTimer: ReturnType<typeof setTimeout> | undefined
    let registerRetryTimer: ReturnType<typeof setTimeout> | undefined
    let registerRetryAttempt = 0
    let staleRetryTimer: ReturnType<typeof setTimeout> | undefined
    let staleCheckSeq = 0
    let staleCheckActive = false
    let handoverEscalationInFlight = false
    let pendingHandoverRegistration: ServiceWorkerRegistration | null = null
    let pendingHandoverTimer: ReturnType<typeof setTimeout> | undefined
    let unsubscribeHandoverBlocker: (() => void) | null = null
    const swDebug = {
      lastStage: "init",
      timeouts: 0,
      retriesScheduled: 0,
      handoverDeferred: 0,
      handoverEscalated: 0,
    }
    const updateSwDebug = (patch?: Partial<typeof swDebug>) => {
      if (disposed) return
      if (patch) Object.assign(swDebug, patch)
      if (typeof window !== "undefined") {
        (window as Window & { __ALOOK_SW_DEBUG__?: Readonly<typeof swDebug> }).__ALOOK_SW_DEBUG__ =
          Object.freeze({ ...swDebug })
      }
    }
    updateSwDebug()

    const isWaitingWatchActive = () => !disposed && document.visibilityState !== "hidden" && !pageFrozen && !nativeSuspended
    const isHandoverRecoveryActive = () =>
      isBusinessRoute
      && isWaitingWatchActive()
      && navigator.onLine !== false
      && isCurrentBusinessDocument()
    const canEscalateCleanReload = () => isHandoverRecoveryActive() && isDocumentCleanForAutoUpdate()

    if (isBusinessRoute && isTauri()) {
      armPushActivationLock()
      if (isMobile()) armShareInLock()
    }

    const onWaitingStateChange = () => {
      if (!trackedWaiting || trackedWaiting.state !== "installed") clearWaitingStuck()
    }

    const clearWaitingStuck = () => {
      if (waitingStuckTimer !== undefined) {
        clearTimeout(waitingStuckTimer)
        waitingStuckTimer = undefined
      }
      if (waitingRecoveryTimer !== undefined) {
        clearTimeout(waitingRecoveryTimer)
        waitingRecoveryTimer = undefined
      }
      if (trackedWaiting) {
        trackedWaiting.removeEventListener?.("statechange", onWaitingStateChange)
        trackedWaiting = null
      }
    }

    const clearStaleControllerRetry = () => {
      staleCheckSeq += 1
      staleCheckActive = false
      if (staleRetryTimer !== undefined) {
        clearTimeout(staleRetryTimer)
        staleRetryTimer = undefined
      }
    }

    const clearRegisterTimeoutRetry = (resetAttempts = false) => {
      if (registerRetryTimer !== undefined) {
        clearTimeout(registerRetryTimer)
        registerRetryTimer = undefined
      }
      if (resetAttempts) registerRetryAttempt = 0
    }

    const clearPendingHandover = () => {
      pendingHandoverRegistration = null
      if (pendingHandoverTimer !== undefined) {
        clearTimeout(pendingHandoverTimer)
        pendingHandoverTimer = undefined
      }
      if (unsubscribeHandoverBlocker) {
        unsubscribeHandoverBlocker()
        unsubscribeHandoverBlocker = null
      }
    }

    const clearRecoveryTimers = (includeWaiting = true) => {
      if (includeWaiting) clearWaitingStuck()
      clearStaleControllerRetry()
      clearRegisterTimeoutRetry(true)
      clearPendingHandover()
    }

    const clearInstallingListener = () => {
      if (trackedInstalling) {
        trackedInstalling.removeEventListener?.("statechange", onInstallingStateChange)
        trackedInstalling = null
      }
    }

    const clearRegistrationListener = () => {
      if (trackedRegistration) {
        trackedRegistration.removeEventListener?.("updatefound", onUpdateFound)
        trackedRegistration = null
      }
    }

    const getSwContainer = (): ServiceWorkerContainer | undefined => {
      if (!("serviceWorker" in navigator)) return undefined
      try { return navigator.serviceWorker } catch {
        console.warn("Public asset service worker registration unavailable")
        return undefined
      }
    }

    const hasStaleController = async (): Promise<boolean> => {
      if (!isHandoverRecoveryActive()) return false
      const controller = getSwContainer()?.controller
      if (!controller || typeof controller.postMessage !== "function") return false
      let identity: Awaited<ReturnType<typeof probeBusinessIdentity>>
      try {
        identity = await probeBusinessIdentity(controller, WORKER_VERSION_PROBE)
      } catch {
        return false
      }
      if (!isHandoverRecoveryActive()) return false
      if (getSwContainer()?.controller !== controller) return false
      return Boolean(identity?.buildId && identity.buildId !== WEB_BUILD_ID)
    }

    const reregisterSwAfterAbortedEscalation = () => {
      const container = getSwContainer()
      if (!container || typeof container.register !== "function") return
      void Promise.resolve(container.register("/sw.js", { scope: "/", updateViaCache: "none" })).catch(() => {})
    }

    const deferHandoverUntilClean = (registration: ServiceWorkerRegistration) => {
      if (!isHandoverRecoveryActive() || hasHandoverRecoveryAttempted() || registration.installing) return
      pendingHandoverRegistration = registration
      updateSwDebug({ lastStage: "handover_deferred", handoverDeferred: swDebug.handoverDeferred + 1 })
      if (pendingHandoverTimer !== undefined) clearTimeout(pendingHandoverTimer)
      pendingHandoverTimer = setTimeout(() => {
        pendingHandoverTimer = undefined
        clearPendingHandover()
      }, SW_HANDOVER_DEFER_TTL_MS)
      if (unsubscribeHandoverBlocker) return
      unsubscribeHandoverBlocker = subscribeAutoReloadBlockerChanges(() => {
        const pendingReg = pendingHandoverRegistration
        if (!pendingReg || !isHandoverRecoveryActive() || hasHandoverRecoveryAttempted() || pendingReg.installing) {
          clearPendingHandover()
          return
        }
        if (!isDocumentCleanForAutoUpdate()) return
        clearPendingHandover()
        void escalateStaleControllerHandover(pendingReg)
      })
    }

    const escalateStaleControllerHandover = async (registration: ServiceWorkerRegistration) => {
      if (handoverEscalationInFlight) return
      if (!isHandoverRecoveryActive() || hasHandoverRecoveryAttempted() || registration.installing) return
      if (typeof registration.unregister !== "function") return
      if (!buildCleanCurrentBusinessHref()) return

      handoverEscalationInFlight = true
      try {
        if (!(await hasStaleController())) return
        if (!isHandoverRecoveryActive() || hasHandoverRecoveryAttempted() || registration.installing) return
        if (!isDocumentCleanForAutoUpdate()) {
          deferHandoverUntilClean(registration)
          return
        }
        clearPendingHandover()
        if (!markHandoverRecoveryAttempted()) return
        updateSwDebug({ lastStage: "handover_escalated", handoverEscalated: swDebug.handoverEscalated + 1 })

        let unregisterResult: { timedOut: true } | { timedOut: false; value: boolean }
        try {
          unregisterResult = await withSwDeadline(
            Promise.resolve(registration.unregister()),
            SW_UNREGISTER_RECOVERY_TIMEOUT_MS,
          )
        } catch {
          return
        }

        if (unregisterResult.timedOut) {
          reregisterSwAfterAbortedEscalation()
          return
        }
        if (unregisterResult.value !== true) return

        // Re-check liveness and draft cleanliness after awaiting unregister(); if state flipped
        // dirty, hidden, frozen, suspended, offline, or disposed, re-register /sw.js instead of reloading.
        if (disposed || !canEscalateCleanReload()) {
          reregisterSwAfterAbortedEscalation()
          return
        }
        const finalHref = buildCleanCurrentBusinessHref()
        if (!finalHref) {
          reregisterSwAfterAbortedEscalation()
          return
        }
        window.location.replace(finalHref)
      } finally {
        handoverEscalationInFlight = false
      }
    }

    const watchWaitingWorker = (registration: ServiceWorkerRegistration, worker: ServiceWorker) => {
      if (disposed) return
      try { worker.postMessage?.({ type: "SKIP_WAITING" }) } catch {}
      if (!isWaitingWatchActive() || worker.state !== "installed") {
        clearWaitingStuck()
        return
      }
      if (trackedWaiting === worker && waitingStuckTimer !== undefined) return
      clearWaitingStuck()
      trackedWaiting = worker
      worker.addEventListener?.("statechange", onWaitingStateChange)
      const watchStartedAt = Date.now()
      if (isBusinessRoute) {
        waitingRecoveryTimer = setTimeout(() => {
          waitingRecoveryTimer = undefined
          if (!isHandoverRecoveryActive()) return
          if (registration.waiting !== worker || worker.state !== "installed") return
          void escalateStaleControllerHandover(registration)
        }, SW_WAITING_RECOVERY_TIMEOUT_MS)
      }
      waitingStuckTimer = setTimeout(() => {
        waitingStuckTimer = undefined
        const stillStuck = isWaitingWatchActive() && registration.waiting === worker && worker.state === "installed"
        clearWaitingStuck()
        if (stillStuck && !waitingStuckReported) {
          waitingStuckReported = true
          reportClientError("Service worker waiting activation timed out", {
            kind: "sw_update_failed",
            boundary: "service_worker_registration",
            code: "sw_waiting_stuck",
            noStack: true,
            state: {
              elapsedMs: Math.max(SW_WAITING_STUCK_TIMEOUT_MS, Math.round(Date.now() - watchStartedAt)),
              stallStage: "sw_waiting",
            },
            force: true,
          })
        }
      }, SW_WAITING_STUCK_TIMEOUT_MS)
    }

    const onInstallingStateChange = () => {
      if (disposed || !trackedRegistration || !trackedInstalling) return
      const worker = trackedInstalling
      if (worker.state === "installed") {
        clearInstallingListener()
        const waiting = trackedRegistration.waiting ?? worker
        if (waiting) watchWaitingWorker(trackedRegistration, waiting)
      } else if (worker.state === "redundant" || worker.state === "activated") {
        clearInstallingListener()
      }
    }

    const onUpdateFound = () => {
      if (disposed || !trackedRegistration) return
      clearStaleControllerRetry()
      clearPendingHandover()
      pokeWaitingWorker(trackedRegistration)
    }

    const pokeWaitingWorker = (registration: ServiceWorkerRegistration | undefined | null) => {
      if (disposed || !registration) return
      if (trackedRegistration !== registration) {
        clearRegistrationListener()
        clearInstallingListener()
        clearWaitingStuck()
        trackedRegistration = registration
        registration.addEventListener?.("updatefound", onUpdateFound)
      }
      if (registration.waiting) {
        clearStaleControllerRetry()
        if (trackedWaiting !== registration.waiting) clearPendingHandover()
        clearInstallingListener()
        watchWaitingWorker(registration, registration.waiting)
        return
      }
      if (registration.installing && trackedInstalling !== registration.installing) {
        clearStaleControllerRetry()
        clearPendingHandover()
        clearInstallingListener()
        trackedInstalling = registration.installing
        trackedInstalling.addEventListener?.("statechange", onInstallingStateChange)
        if (trackedInstalling.state === "installed") onInstallingStateChange()
      }
    }

    const scheduleStaleControllerCheck = (registration: ServiceWorkerRegistration | undefined | null) => {
      if (!registration || !isHandoverRecoveryActive()) return
      if (registration.installing || registration.waiting) {
        clearStaleControllerRetry()
        return
      }
      if (staleCheckActive || handoverEscalationInFlight) return
      const controller = getSwContainer()?.controller
      if (!controller || typeof controller.postMessage !== "function") return

      const seq = ++staleCheckSeq
      staleCheckActive = true
      void (async () => {
        if (!(await hasStaleController())) {
          if (seq === staleCheckSeq) staleCheckActive = false
          return
        }
        if (seq !== staleCheckSeq || !isHandoverRecoveryActive() || registration.installing || registration.waiting) {
          if (seq === staleCheckSeq) staleCheckActive = false
          return
        }

        const runRetryStep = (attemptIndex: number) => {
          if (seq !== staleCheckSeq || !isHandoverRecoveryActive() || registration.installing || registration.waiting) {
            if (seq === staleCheckSeq) staleCheckActive = false
            return
          }
          if (attemptIndex >= SW_STALE_UPDATE_RETRY_DELAYS_MS.length) {
            staleCheckActive = false
            void escalateStaleControllerHandover(registration)
            return
          }

          const delayMs = SW_STALE_UPDATE_RETRY_DELAYS_MS[attemptIndex]!
          staleRetryTimer = setTimeout(() => {
            staleRetryTimer = undefined
            if (seq !== staleCheckSeq || !isHandoverRecoveryActive() || registration.installing || registration.waiting) {
              if (seq === staleCheckSeq) staleCheckActive = false
              return
            }
            void (async () => {
              if (typeof registration.update === "function") {
                try {
                  const updateResult = await withSwDeadline(
                    Promise.resolve(registration.update()),
                    SW_LIFECYCLE_DEADLINE_MS,
                  )
                  if (!updateResult.timedOut) lastSwUpdateAtRef.current = Date.now()
                } catch {}
              }
              if (seq !== staleCheckSeq || !isHandoverRecoveryActive()) {
                if (seq === staleCheckSeq) staleCheckActive = false
                return
              }
              if (registration.installing || registration.waiting) {
                staleCheckActive = false
                pokeWaitingWorker(registration)
                return
              }
              if (!(await hasStaleController())) {
                if (seq === staleCheckSeq) staleCheckActive = false
                return
              }
              if (seq !== staleCheckSeq || !isHandoverRecoveryActive()) {
                if (seq === staleCheckSeq) staleCheckActive = false
                return
              }
              if (registration.installing || registration.waiting) {
                staleCheckActive = false
                pokeWaitingWorker(registration)
                return
              }
              runRetryStep(attemptIndex + 1)
            })()
          }, delayMs)
        }

        runRetryStep(0)
      })()
    }

    const scheduleRegisterTimeoutRetry = (stage: "get_reg_timeout" | "register_timeout") => {
      updateSwDebug({ lastStage: stage, timeouts: swDebug.timeouts + 1 })
      if (!isHandoverRecoveryActive() || registerRetryTimer !== undefined) return
      if (registerRetryAttempt >= SW_REGISTER_TIMEOUT_RETRY_DELAYS_MS.length) return
      const delayMs = SW_REGISTER_TIMEOUT_RETRY_DELAYS_MS[registerRetryAttempt]!
      registerRetryAttempt += 1
      updateSwDebug({ retriesScheduled: swDebug.retriesScheduled + 1 })
      registerRetryTimer = setTimeout(() => {
        registerRetryTimer = undefined
        if (!isHandoverRecoveryActive()) return
        ensureRegistered()
      }, delayMs)
    }

    const ensureRegistered = () => {
      if (disposed || registrationPromise) return
      const container = getSwContainer()
      if (!container || typeof container.register !== "function") return
      clearRegisterTimeoutRetry(false)
      const shouldForceRegister = pendingForceRegisterRef.current
      const pending = (async () => {
        if (!shouldForceRegister && typeof container.getRegistration === "function") {
          const existingResult = await withSwDeadline(
            Promise.resolve(container.getRegistration("/")),
            SW_LIFECYCLE_DEADLINE_MS,
          ).catch(() => ({ timedOut: false as const, value: undefined }))
          if (disposed) return
          if (existingResult.timedOut) {
            scheduleRegisterTimeoutRetry("get_reg_timeout")
            return
          }
          const existing = existingResult.value
          if (existing) {
            pokeWaitingWorker(existing)
            const now = Date.now()
            if (document.visibilityState !== "hidden" && typeof existing.update === "function"
              && (now < lastSwUpdateAtRef.current || now - lastSwUpdateAtRef.current >= SW_UPDATE_COOLDOWN_MS)) {
              try {
                const updateResult = await withSwDeadline(
                  Promise.resolve(existing.update()),
                  SW_LIFECYCLE_DEADLINE_MS,
                )
                if (disposed) return
                if (!updateResult.timedOut) {
                  lastSwUpdateAtRef.current = Date.now()
                  pokeWaitingWorker(existing)
                  updateSwDebug({ lastStage: "updated" })
                } else {
                  updateSwDebug({ lastStage: "update_timeout", timeouts: swDebug.timeouts + 1 })
                }
                clearRegisterTimeoutRetry(true)
                scheduleStaleControllerCheck(existing)
                return
              } catch {
                // An uninstalling registration still resolves from getRegistration("/") while
                // update() rejects per W3C SW spec; fall through to register() to recover /sw.js.
              }
            } else {
              updateSwDebug({ lastStage: "registered" })
              clearRegisterTimeoutRetry(true)
              scheduleStaleControllerCheck(existing)
              return
            }
          }
        }
        if (disposed) return
        const registerResult = await withSwDeadline(
          Promise.resolve(container.register("/sw.js", { scope: "/", updateViaCache: "none" })),
          SW_LIFECYCLE_DEADLINE_MS,
        )
        if (disposed) return
        if (registerResult.timedOut) {
          scheduleRegisterTimeoutRetry("register_timeout")
          return
        }
        clearRegisterTimeoutRetry(true)
        const registration = registerResult.value
        pendingForceRegisterRef.current = false
        pokeWaitingWorker(registration)
        if (
          shouldForceRegister
          && registration
          && !registration.installing
          && typeof registration.update === "function"
        ) {
          // Per W3C SW Register Step 6, re-registering an identical scope/scriptURL can resurrect
          // an uninstalling registration without triggering Update; run an explicit update check
          // even when a stale waiting worker is present so newer /sw.js can supersede it.
          let updateOutcome: "updated" | "timeout" | "rejected" = "rejected"
          try {
            const updateResult = await withSwDeadline(
              Promise.resolve(registration.update()),
              SW_LIFECYCLE_DEADLINE_MS,
            )
            updateOutcome = updateResult.timedOut ? "timeout" : "updated"
          } catch {}
          if (disposed) return
          if (updateOutcome === "updated") {
            lastSwUpdateAtRef.current = Date.now()
            updateSwDebug({ lastStage: "updated" })
          } else if (updateOutcome === "timeout") {
            updateSwDebug({ lastStage: "update_timeout", timeouts: swDebug.timeouts + 1 })
          } else {
            updateSwDebug({ lastStage: "update_rejected" })
          }
          pokeWaitingWorker(registration)
          scheduleStaleControllerCheck(registration)
          return
        }
        lastSwUpdateAtRef.current = Date.now()
        updateSwDebug({ lastStage: "registered" })
        scheduleStaleControllerCheck(registration)
      })()
        .catch((err: unknown) => {
          console.warn("Public asset service worker registration unavailable")
          const isSecurityError =
            (err instanceof Error && err.name === "SecurityError")
            || (typeof err === "object" && err !== null && (err as { name?: unknown }).name === "SecurityError")
          if (!isSecurityError && !registerFailedReported) {
            registerFailedReported = true
            reportClientError(err, {
              kind: "sw_update_failed",
              boundary: "service_worker_registration",
              code: "sw_register_failed",
              force: true,
            })
          }
        })
        .finally(() => { if (registrationPromise === pending) registrationPromise = null })
      registrationPromise = pending
    }

    const check = (force = false) => {
      if (disposed) return
      ensureRegistered()
      if (isBusinessRoute && document.visibilityState !== "hidden" && isCurrentBusinessDocument()) {
        void discoverDocumentUpdate(force ? { force: true } : undefined)
      }
    }
    const onCheck = () => check()
    const onOnline = () => check(true)

    const signals = isBusinessRoute ? attachDocumentUpdateSignals(onCheck) : null

    const onControllerChange = () => {
      clearRecoveryTimers()
      if (disposed || !isCurrentBusinessDocument()) return
      void discoverDocumentUpdate({ force: true })
    }
    const onOffline = () => {
      clearRecoveryTimers(false)
    }
    const swContainer = isBusinessRoute ? getSwContainer() : undefined
    if (swContainer && typeof swContainer.addEventListener === "function") {
      swContainer.addEventListener("controllerchange", onControllerChange)
    }

    const clearPeriodicCheck = () => {
      if (periodicTimer !== undefined) {
        clearInterval(periodicTimer)
        periodicTimer = undefined
      }
    }

    const syncPeriodicCheck = () => {
      clearPeriodicCheck()
      if (disposed || document.visibilityState === "hidden") return
      periodicTimer = setInterval(onCheck, VISIBLE_UPDATE_CHECK_INTERVAL_MS)
    }

    const onVisibilityChange = () => {
      syncPeriodicCheck()
      if (document.visibilityState === "hidden") {
        clearRecoveryTimers()
        if (!isBusinessRoute) return
        if (!businessSchemaLifecycle.get().availableBuildId) {
          if (isCurrentBusinessDocument()) void discoverDocumentUpdate()
        } else {
          maybeAutoUpdateHiddenDocument()
        }
        return
      }
      if (isBusinessRoute && isTauri()) {
        armPushActivationLock()
        if (isMobile()) armShareInLock()
      }
      if (trackedRegistration) pokeWaitingWorker(trackedRegistration)
      check()
    }

    const onFreeze = () => {
      pageFrozen = true
      clearRecoveryTimers()
      clearPeriodicCheck()
      if (isBusinessRoute) notePageLifecycleFreeze()
    }
    const onResume = () => {
      pageFrozen = false
      nativeSuspended = false
      syncPeriodicCheck()
      if (isBusinessRoute) {
        if (isTauri()) {
          armPushActivationLock()
          if (isMobile()) armShareInLock()
        }
        notePageLifecycleResume()
      }
      if (trackedRegistration) pokeWaitingWorker(trackedRegistration)
      check()
    }

    window.addEventListener("online", onOnline)
    window.addEventListener("offline", onOffline)
    window.addEventListener("pageshow", onCheck)
    document.addEventListener("visibilitychange", onVisibilityChange)
    document.addEventListener("freeze", onFreeze)
    document.addEventListener("resume", onResume)
    const unlisten = isBusinessRoute
      ? listenNativeWindowLifecycle({
        resumed: () => {
          nativeSuspended = false
          pageFrozen = false
          armPushActivationLock()
          if (isMobile()) armShareInLock()
          noteNativeLifecycleState("resumed")
          if (trackedRegistration) pokeWaitingWorker(trackedRegistration)
          check()
        },
        suspended: () => {
          nativeSuspended = true
          clearRecoveryTimers()
          noteNativeLifecycleState("suspended")
        },
      })
      : () => {}
    syncPeriodicCheck()

    let onWindowLoad: (() => void) | undefined
    const isInitialMount = !didInitialCheckRef.current
    didInitialCheckRef.current = true
    if (!isBusinessRoute && document.readyState !== "complete") {
      onWindowLoad = () => {
        if (onWindowLoad) window.removeEventListener("load", onWindowLoad)
        onWindowLoad = undefined
        check(true)
      }
      window.addEventListener("load", onWindowLoad, { once: true })
    } else {
      check(isInitialMount)
    }

    return () => {
      disposed = true
      clearRecoveryTimers()
      if (typeof window !== "undefined") {
        delete (window as Window & { __ALOOK_SW_DEBUG__?: unknown }).__ALOOK_SW_DEBUG__
      }
      clearInstallingListener()
      clearRegistrationListener()
      releasePushActivationLock()
      releaseShareInLock()
      if (onWindowLoad) window.removeEventListener("load", onWindowLoad)
      clearPeriodicCheck()
      signals?.dispose()
      if (swContainer && typeof swContainer.removeEventListener === "function") {
        swContainer.removeEventListener("controllerchange", onControllerChange)
      }
      window.removeEventListener("online", onOnline)
      window.removeEventListener("offline", onOffline)
      window.removeEventListener("pageshow", onCheck)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      document.removeEventListener("freeze", onFreeze)
      document.removeEventListener("resume", onResume)
      unlisten()
    }
  }, [isBusinessRoute])

  if (!overlayVisible) return null
  return (
    <div
      ref={overlayRef}
      className="fixed inset-0 z-100 flex flex-col items-center justify-center gap-4 bg-background px-6 py-8 text-foreground"
      data-testid={publicTid.businessSchemaUpdate}
      role={phase === "failed" ? "alert" : "status"}
      aria-busy={phase === "updating"}
    >
      <UpdateOverlayErrorBoundary fallback={renderOverlayFallback(phase, Boolean(update.budgetExhausted))}>
        <Suspense fallback={renderOverlayFallback(phase, false)}>
          <LazyBusinessSchemaUpdateOverlayContent
            phase={phase}
            ready={Boolean(update.ready)}
            edgeReady={Boolean(update.edgeReady)}
            budgetExhausted={Boolean(update.budgetExhausted)}
            onRetry={retryBusinessSchemaUpdate}
            onReload={reloadBusinessSchemaUpdate}
          />
        </Suspense>
      </UpdateOverlayErrorBoundary>
    </div>
  )
}
