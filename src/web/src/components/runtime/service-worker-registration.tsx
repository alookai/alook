"use client"

import { Component, Suspense, lazy, useCallback, useEffect, useRef, type ReactNode } from "react"
import { usePathname } from "next/navigation"
import { useSelector } from "@tanstack/react-store"
import { businessSchemaLifecycle, maybeAutoUpdateHiddenDocument, noteAvailableDocumentBuild, recoverBusinessSchemaUpdate, refreshServiceWorkerRegistration, reloadBusinessSchemaUpdate, rememberBusinessUpdateAttempt, requestBusinessSchemaUpdate, retryBusinessSchemaUpdate } from "@/lib/business-schema-lifecycle"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { DOCUMENT_UPDATE_AVAILABLE, WORKER_VERSION_PROBE, isBusinessDocumentPath, isCurrentBusinessDocument, probeBusinessIdentity, type BusinessDocumentIdentity } from "@/lib/service-worker/business-upgrade"
import { listenNativeWindowLifecycle } from "@/lib/native-window-lifecycle"
import { useBlockingNativeBack } from "@/hooks/use-blocking-native-back"
import { tid } from "@/lib/community/testids"
import { WEB_BUILD_ID } from "@/lib/web-build"

const VISIBLE_UPDATE_CHECK_INTERVAL_MS = 600_000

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

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch() {}

  render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}

export function ServiceWorkerRegistration() {
  const pathname = usePathname()
  const update = useSelector(businessSchemaLifecycle, state => state)
  const phase = update.phase
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const overlayVisible = !(phase === "current" || phase === "updating" && update.preparing || !isCurrentBusinessDocument() || pathname !== null && !isBusinessDocumentPath(pathname))
  const getOverlayElement = useCallback(() => (overlayVisible ? overlayRef.current : null), [overlayVisible])
  useBlockingNativeBack(getOverlayElement, overlayVisible)
  useEffect(() => {
    rememberBusinessUpdateAttempt()
    if (!("serviceWorker" in navigator) || process.env.NODE_ENV !== "production") return
    let maybeContainer: ServiceWorkerContainer | undefined
    try {
      maybeContainer = navigator.serviceWorker
    } catch {
      console.warn("Public asset service worker registration unavailable")
      return
    }
    if (!maybeContainer) return
    const container = maybeContainer
    let disposed = false
    let registration: ServiceWorkerRegistration | null = null
    let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null
    let attachedRegistration: ServiceWorkerRegistration | null = null
    let installing: ServiceWorker | null = null
    let periodicTimer: ReturnType<typeof setInterval> | undefined

    const handleIdentity = (identity: BusinessDocumentIdentity) => {
      if (businessSchemaLifecycle.get().phase === "failed") {
        recoverBusinessSchemaUpdate(identity)
        return
      }
      if (identity.schemaVersion !== BUSINESS_SCHEMA_VERSION) {
        requestBusinessSchemaUpdate(identity.schemaVersion)
        return
      }
      if (identity.buildId && identity.buildId !== WEB_BUILD_ID) {
        noteAvailableDocumentBuild(identity.buildId)
        maybeAutoUpdateHiddenDocument()
      }
    }

    const onInstallingStateChange = () => {
      if (registration?.waiting) changed()
    }

    const attachInstalling = (target: ServiceWorkerRegistration) => {
      installing?.removeEventListener?.("statechange", onInstallingStateChange)
      installing = target.installing ?? null
      installing?.addEventListener?.("statechange", onInstallingStateChange)
    }

    const onUpdateFound = () => {
      if (!registration) return
      attachInstalling(registration)
      if (registration.waiting) changed()
    }

    const attachRegistration = (target: ServiceWorkerRegistration) => {
      if (attachedRegistration === target) {
        attachInstalling(target)
        return
      }
      if (attachedRegistration && typeof attachedRegistration.removeEventListener === "function") {
        attachedRegistration.removeEventListener("updatefound", onUpdateFound)
      }
      attachedRegistration = target
      attachInstalling(target)
      if (typeof target.addEventListener === "function") {
        target.addEventListener("updatefound", onUpdateFound)
      }
    }

    const ensureRegistered = async (): Promise<ServiceWorkerRegistration | null> => {
      if (disposed) return null
      if (registration) return registration
      if (registrationPromise) return registrationPromise
      const pending = Promise.resolve(container.register("/sw.js", { scope: "/", updateViaCache: "none" }))
        .then((reg) => {
          if (disposed) return null
          registration = reg
          attachRegistration(reg)
          return reg
        })
        .catch(() => {
          console.warn("Public asset service worker registration unavailable")
          return null
        })
        .finally(() => {
          if (registrationPromise === pending) registrationPromise = null
        })
      registrationPromise = pending
      return pending
    }

    const check = async (refresh: boolean, allowHiddenProbe = false) => {
      if (disposed) return
      if (document.visibilityState === "hidden" && !allowHiddenProbe) return
      const wasRegistered = registration !== null
      const currentRegistration = await ensureRegistered()
      if (disposed || !currentRegistration) return
      if (refresh && wasRegistered && document.visibilityState !== "hidden" && typeof currentRegistration.update === "function") {
        await refreshServiceWorkerRegistration(currentRegistration).catch((error) => {
          if (!currentRegistration.waiting) throw error
        })
      }
      if (disposed || !isCurrentBusinessDocument()) return
      const waiting = currentRegistration.waiting
      if (waiting) {
        const waitingIdentity = await probeBusinessIdentity(waiting, WORKER_VERSION_PROBE)
        if (disposed || !isCurrentBusinessDocument()) return
        if (waitingIdentity && waiting === currentRegistration.waiting) {
          handleIdentity(waitingIdentity)
          if (businessSchemaLifecycle.get().phase !== "current") return
        }
      }
      const worker = container.controller ?? currentRegistration.active
      const identity = worker ? await probeBusinessIdentity(worker, WORKER_VERSION_PROBE) : null
      if (disposed || !isCurrentBusinessDocument() || worker !== (container.controller ?? currentRegistration.active) || !identity) return
      handleIdentity(identity)
    }

    const resume = () => {
      void check(true).catch(() => console.warn("Public asset service worker update check unavailable"))
    }
    const changed = () => {
      void check(false, true).catch(() => console.warn("Public asset service worker identity unavailable"))
    }
    const message = (event: MessageEvent) => {
      if (event.source === container.controller && event.data?.type === DOCUMENT_UPDATE_AVAILABLE) changed()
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
      periodicTimer = setInterval(resume, VISIBLE_UPDATE_CHECK_INTERVAL_MS)
    }

    const onVisibilityChange = () => {
      syncPeriodicCheck()
      if (document.visibilityState === "hidden") {
        maybeAutoUpdateHiddenDocument()
        return
      }
      resume()
    }

    container.addEventListener("controllerchange", changed)
    container.addEventListener("message", message)
    window.addEventListener("online", resume)
    window.addEventListener("focus", resume)
    window.addEventListener("pageshow", resume)
    document.addEventListener("visibilitychange", onVisibilityChange)
    const unlisten = listenNativeWindowLifecycle({ resumed: resume, suspended: () => {} })
    syncPeriodicCheck()

    const startCheck = () => {
      void check(false).catch(() => {
        console.warn("Public asset service worker registration unavailable")
      })
    }
    let onWindowLoad: (() => void) | undefined
    if (!isCurrentBusinessDocument() && document.readyState !== "complete") {
      onWindowLoad = () => {
        if (onWindowLoad) window.removeEventListener("load", onWindowLoad)
        onWindowLoad = undefined
        startCheck()
      }
      window.addEventListener("load", onWindowLoad, { once: true })
    } else {
      startCheck()
    }

    return () => {
      disposed = true
      if (onWindowLoad) window.removeEventListener("load", onWindowLoad)
      clearPeriodicCheck()
      if (attachedRegistration && typeof attachedRegistration.removeEventListener === "function") {
        attachedRegistration.removeEventListener("updatefound", onUpdateFound)
      }
      installing?.removeEventListener?.("statechange", onInstallingStateChange)
      container.removeEventListener("controllerchange", changed)
      container.removeEventListener("message", message)
      window.removeEventListener("online", resume)
      window.removeEventListener("focus", resume)
      window.removeEventListener("pageshow", resume)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      unlisten()
    }
  }, [])
  if (!overlayVisible) return null
  const suspenseFallback = (
    <>
      {phase === "updating" && <p className="text-sm font-medium text-muted-foreground">Updating…</p>}
      {phase === "failed" && <><p>Couldn&apos;t update this page.</p><button type="button" className="inline-flex h-8 items-center justify-center rounded-full border border-input bg-background px-3 text-sm font-medium" onClick={retryBusinessSchemaUpdate}>Retry</button></>}
    </>
  )
  const errorFallback = (
    <>
      {phase === "updating" && (
        <>
          <p className="text-sm font-medium text-muted-foreground">Updating…</p>
          {!update.ready && (
            <button type="button" className="inline-flex h-8 items-center justify-center rounded-full border border-input bg-background px-3 text-sm font-medium" onClick={reloadBusinessSchemaUpdate}>Reload now</button>
          )}
        </>
      )}
      {phase === "failed" && <><p>Couldn&apos;t update this page.</p><button type="button" className="inline-flex h-8 items-center justify-center rounded-full border border-input bg-background px-3 text-sm font-medium" onClick={retryBusinessSchemaUpdate}>Retry</button></>}
    </>
  )
  return <div ref={overlayRef} className="fixed inset-0 z-100 flex flex-col items-center justify-center gap-4 bg-background p-8 text-foreground" data-testid={tid.businessSchemaUpdate} role={phase === "failed" ? "alert" : "status"} aria-busy={phase === "updating"}>
    <UpdateOverlayErrorBoundary fallback={errorFallback}>
      <Suspense fallback={suspenseFallback}>
        <LazyBusinessSchemaUpdateOverlayContent phase={phase} ready={Boolean(update.ready)} onRetry={retryBusinessSchemaUpdate} onReload={reloadBusinessSchemaUpdate} />
      </Suspense>
    </UpdateOverlayErrorBoundary>
  </div>
}
