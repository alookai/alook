"use client"

import { Component, Suspense, lazy, useCallback, useEffect, useRef, type ErrorInfo, type ReactNode } from "react"
import { usePathname } from "next/navigation"
import { useSelector } from "@tanstack/react-store"
import { isTauri } from "@alook/shared/mode"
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
import { armPushActivationLock, releasePushActivationLock } from "@/lib/service-worker/auto-reload-guard"
import { isBusinessDocumentPath, isCurrentBusinessDocument } from "@/lib/service-worker/business-upgrade"
import { listenNativeWindowLifecycle } from "@/lib/native-window-lifecycle"
import { useBlockingNativeBack } from "@/hooks/use-blocking-native-back"
import { useBusinessRouteEntryCheck, useClientErrorTelemetry } from "@/hooks/use-auto-reload-blocker"
import { reportClientError } from "@alook/shared/client-errors/collector"
import { tid } from "@/lib/community/testids"

const VISIBLE_UPDATE_CHECK_INTERVAL_MS = 600_000
const SW_UPDATE_COOLDOWN_MS = 60_000
const SW_WAITING_STUCK_TIMEOUT_MS = 15_000
let waitingStuckReported = false
let registerFailedReported = false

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
  const buttonClass = "inline-flex h-11 items-center justify-center rounded-full border border-input bg-background px-6 text-sm font-medium sm:h-10"
  if (phase === "failed") {
    return (
      <>
        <p className="text-sm font-medium">Couldn&apos;t finish updating</p>
        <button type="button" className={buttonClass} onClick={retryBusinessSchemaUpdate}>Try again</button>
      </>
    )
  }
  return (
    <>
      <p className="text-sm font-medium text-muted-foreground">Updating…</p>
      {showReload && (
        <button type="button" className={buttonClass} onClick={reloadBusinessSchemaUpdate}>Reload now</button>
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

    const isWaitingWatchActive = () => !disposed && document.visibilityState !== "hidden" && !pageFrozen && !nativeSuspended

    if (isBusinessRoute && isTauri()) {
      armPushActivationLock()
    }

    const onWaitingStateChange = () => {
      if (!trackedWaiting || trackedWaiting.state !== "installed") clearWaitingStuck()
    }

    const clearWaitingStuck = () => {
      if (waitingStuckTimer !== undefined) {
        clearTimeout(waitingStuckTimer)
        waitingStuckTimer = undefined
      }
      if (trackedWaiting) {
        trackedWaiting.removeEventListener?.("statechange", onWaitingStateChange)
        trackedWaiting = null
      }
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
        clearInstallingListener()
        watchWaitingWorker(registration, registration.waiting)
        return
      }
      if (registration.installing && trackedInstalling !== registration.installing) {
        clearInstallingListener()
        trackedInstalling = registration.installing
        trackedInstalling.addEventListener?.("statechange", onInstallingStateChange)
        if (trackedInstalling.state === "installed") onInstallingStateChange()
      }
    }

    const getSwContainer = (): ServiceWorkerContainer | undefined => {
      if (!("serviceWorker" in navigator)) return undefined
      try { return navigator.serviceWorker } catch {
        console.warn("Public asset service worker registration unavailable")
        return undefined
      }
    }

    const ensureRegistered = () => {
      if (disposed || registrationPromise) return
      const container = getSwContainer()
      if (!container || typeof container.register !== "function") return
      const shouldForceRegister = pendingForceRegisterRef.current
      const pending = (async () => {
        if (!shouldForceRegister && typeof container.getRegistration === "function") {
          const existing = await Promise.resolve(container.getRegistration("/")).catch(() => undefined)
          if (disposed) return
          if (existing) {
            pokeWaitingWorker(existing)
            const now = Date.now()
            if (document.visibilityState !== "hidden" && typeof existing.update === "function"
              && (now < lastSwUpdateAtRef.current || now - lastSwUpdateAtRef.current >= SW_UPDATE_COOLDOWN_MS)) {
              lastSwUpdateAtRef.current = now
              try {
                await Promise.resolve(existing.update())
                pokeWaitingWorker(existing)
                return
              } catch {
                // An uninstalling registration still resolves from getRegistration("/") while
                // update() rejects per W3C SW spec; fall through to register() to recover /sw.js.
              }
            } else {
              return
            }
          }
        }
        if (disposed) return
        pendingForceRegisterRef.current = false
        lastSwUpdateAtRef.current = Date.now()
        const registration = await container.register("/sw.js", { scope: "/", updateViaCache: "none" })
        pokeWaitingWorker(registration)
        if (
          shouldForceRegister
          && !disposed
          && registration
          && !registration.installing
          && typeof registration.update === "function"
        ) {
          // Per W3C SW Register Step 6, re-registering an identical scope/scriptURL can resurrect
          // an uninstalling registration without triggering Update; run an explicit update check
          // even when a stale waiting worker is present so newer /sw.js can supersede it.
          await Promise.resolve(registration.update()).catch(() => {})
          pokeWaitingWorker(registration)
        }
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
      clearWaitingStuck()
      if (disposed || !isCurrentBusinessDocument()) return
      void discoverDocumentUpdate({ force: true })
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
        clearWaitingStuck()
        if (!isBusinessRoute) return
        if (!businessSchemaLifecycle.get().availableBuildId) {
          if (isCurrentBusinessDocument()) void discoverDocumentUpdate()
        } else {
          maybeAutoUpdateHiddenDocument()
        }
        return
      }
      if (isBusinessRoute && isTauri()) armPushActivationLock()
      if (trackedRegistration) pokeWaitingWorker(trackedRegistration)
      check()
    }

    const onFreeze = () => {
      pageFrozen = true
      clearWaitingStuck()
      clearPeriodicCheck()
      if (isBusinessRoute) notePageLifecycleFreeze()
    }
    const onResume = () => {
      pageFrozen = false
      nativeSuspended = false
      syncPeriodicCheck()
      if (isBusinessRoute) {
        if (isTauri()) armPushActivationLock()
        notePageLifecycleResume()
      }
      if (trackedRegistration) pokeWaitingWorker(trackedRegistration)
      check()
    }

    window.addEventListener("online", onOnline)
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
          noteNativeLifecycleState("resumed")
          if (trackedRegistration) pokeWaitingWorker(trackedRegistration)
          check()
        },
        suspended: () => {
          nativeSuspended = true
          clearWaitingStuck()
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
      clearWaitingStuck()
      clearInstallingListener()
      clearRegistrationListener()
      releasePushActivationLock()
      if (onWindowLoad) window.removeEventListener("load", onWindowLoad)
      clearPeriodicCheck()
      signals?.dispose()
      if (swContainer && typeof swContainer.removeEventListener === "function") {
        swContainer.removeEventListener("controllerchange", onControllerChange)
      }
      window.removeEventListener("online", onOnline)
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
      data-testid={tid.businessSchemaUpdate}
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
