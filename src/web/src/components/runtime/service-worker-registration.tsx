"use client"

import { Suspense, lazy, useCallback, useEffect, useRef } from "react"
import { usePathname } from "next/navigation"
import { useSelector } from "@tanstack/react-store"
import { businessSchemaLifecycle, recoverBusinessSchemaUpdate, rememberBusinessUpdateAttempt, requestBusinessSchemaUpdate, retryBusinessSchemaUpdate } from "@/lib/business-schema-lifecycle"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { DOCUMENT_UPDATE_AVAILABLE, WORKER_VERSION_PROBE, isBusinessDocumentPath, isCurrentBusinessDocument, probeBusinessIdentity, type BusinessDocumentIdentity } from "@/lib/service-worker/business-upgrade"
import { listenNativeWindowLifecycle } from "@/lib/native-window-lifecycle"
import { useBlockingNativeBack } from "@/hooks/use-blocking-native-back"
import { tid } from "@/lib/community/testids"

const LazyBusinessSchemaUpdateOverlayContent = lazy(() =>
  import("./business-schema-update-overlay").then((module) => ({
    default: module.BusinessSchemaUpdateOverlayContent,
  })),
)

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
    if (!("serviceWorker" in navigator)) return
    let disposed = false
    let cleanup = () => {}
    const register = async () => {
      if (process.env.NODE_ENV !== "production") return
      const container = navigator.serviceWorker
      const registration = await container.register("/sw.js", { scope: "/", updateViaCache: "none" })
      if (disposed) return
      let updating: Promise<unknown> | undefined
      const handleIdentity = (identity: BusinessDocumentIdentity) => {
        if (businessSchemaLifecycle.get().phase === "failed") {
          recoverBusinessSchemaUpdate(identity)
          return
        }
        if (identity.schemaVersion !== BUSINESS_SCHEMA_VERSION) {
          requestBusinessSchemaUpdate(identity.schemaVersion)
        }
      }
      const check = async (refresh: boolean) => {
        if (disposed || document.visibilityState === "hidden") return
        if (refresh && typeof registration.update === "function") {
          updating ??= registration.update().finally(() => { updating = undefined })
          await updating
        }
        if (disposed || !isCurrentBusinessDocument()) return
        const waiting = registration.waiting
        if (waiting) {
          const waitingIdentity = await probeBusinessIdentity(waiting, WORKER_VERSION_PROBE)
          if (disposed || !isCurrentBusinessDocument()) return
          if (waitingIdentity && waiting === registration.waiting) {
            handleIdentity(waitingIdentity)
            if (businessSchemaLifecycle.get().phase !== "current") return
          }
        }
        const worker = container.controller ?? registration.active
        const identity = worker ? await probeBusinessIdentity(worker, WORKER_VERSION_PROBE) : null
        if (disposed || !isCurrentBusinessDocument() || worker !== (container.controller ?? registration.active) || !identity) return
        handleIdentity(identity)
      }
      const resume = () => { void check(true).catch(() => console.warn("Public asset service worker update check unavailable")) }
      const changed = () => { void check(false).catch(() => console.warn("Public asset service worker identity unavailable")) }
      const message = (event: MessageEvent) => {
        if (event.source === container.controller && event.data?.type === DOCUMENT_UPDATE_AVAILABLE) changed()
      }
      let installing: ServiceWorker | null = null
      const onInstallingStateChange = () => {
        if (registration.waiting) changed()
      }
      const attachInstalling = () => {
        installing?.removeEventListener?.("statechange", onInstallingStateChange)
        installing = registration.installing ?? null
        installing?.addEventListener?.("statechange", onInstallingStateChange)
      }
      const onUpdateFound = () => {
        attachInstalling()
        if (registration.waiting) changed()
      }
      attachInstalling()
      if (typeof registration.addEventListener === "function") {
        registration.addEventListener("updatefound", onUpdateFound)
      }
      container.addEventListener("controllerchange", changed)
      container.addEventListener("message", message)
      window.addEventListener("focus", resume)
      window.addEventListener("pageshow", resume)
      document.addEventListener("visibilitychange", resume)
      const unlisten = listenNativeWindowLifecycle({ resumed: resume, suspended: () => {} })
      cleanup = () => {
        if (typeof registration.removeEventListener === "function") {
          registration.removeEventListener("updatefound", onUpdateFound)
        }
        installing?.removeEventListener?.("statechange", onInstallingStateChange)
        container.removeEventListener("controllerchange", changed)
        container.removeEventListener("message", message)
        window.removeEventListener("focus", resume)
        window.removeEventListener("pageshow", resume)
        document.removeEventListener("visibilitychange", resume)
        unlisten()
      }
      await check(false)
    }
    void register().catch(() => {
      console.warn("Public asset service worker registration unavailable")
    })
    return () => { disposed = true; cleanup() }
  }, [])
  if (!overlayVisible) return null
  return <div ref={overlayRef} className="fixed inset-0 z-100 flex flex-col items-center justify-center gap-4 bg-background p-8 text-foreground" data-testid={tid.businessSchemaUpdate} role={phase === "failed" ? "alert" : "status"} aria-busy={phase === "updating"}>
    <Suspense fallback={
      <>
        {phase === "updating" && <p className="text-sm font-medium text-muted-foreground">Updating…</p>}
        {phase === "failed" && <><p>Couldn&apos;t update this page.</p><button type="button" className="inline-flex h-8 items-center justify-center rounded-full border border-input bg-background px-3 text-sm font-medium" onClick={retryBusinessSchemaUpdate}>Retry</button></>}
      </>
    }>
      <LazyBusinessSchemaUpdateOverlayContent phase={phase} onRetry={retryBusinessSchemaUpdate} />
    </Suspense>
  </div>
}
