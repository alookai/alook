import { useEffect, useLayoutEffect, useRef } from "react"
import {
  installGlobalClientErrorListeners,
  recordClientErrorBreadcrumb,
  sanitizeClientErrorRoute,
} from "@alook/shared/client-errors/collector"
import { useSelector } from "@tanstack/react-store"
import {
  businessSchemaLifecycle,
  discoverDocumentUpdate,
  notifyAutoReloadBlockerChanged,
  registerAutoReloadBlocker,
  registerAutoReloadCleanlinessProbe,
  reloadForLatestDocument,
  rememberBusinessUpdateAttempt,
} from "@/lib/business-schema-lifecycle"
import { isBusinessDocumentPath, isCurrentBusinessDocument } from "@/lib/service-worker/business-upgrade"
import { WEB_BUILD_ID } from "@/lib/web-build"

export function hasAvailableDocumentUpdate(): boolean {
  const available = businessSchemaLifecycle.get().availableBuildId
  return Boolean(available && available !== WEB_BUILD_ID)
}

export function useHasDocumentUpdate(): boolean {
  return useSelector(businessSchemaLifecycle, state => Boolean(state.availableBuildId && state.availableBuildId !== WEB_BUILD_ID))
}

export function discoverAndToastDocumentUpdate(
  notify: (message: string, options: { id: string; action: { label: string; onClick: () => void } }) => unknown,
  toastId: string,
): void {
  void discoverDocumentUpdate({ reloadIfClean: true }).then(() => {
    if (hasAvailableDocumentUpdate() && typeof notify === "function") {
      notify("A newer version is available.", {
        id: toastId,
        action: { label: "Reload", onClick: () => { void reloadForLatestDocument() } },
      })
    }
  })
}

export function useAutoReloadBlocker(isBlocked: () => boolean, active = true): void {
  const blockerRef = useRef(isBlocked)
  const prevBlockedRef = useRef(false)
  useLayoutEffect(() => {
    if (!active) return
    const unregister = registerAutoReloadBlocker(() => blockerRef.current())
    return () => {
      let wasBlocked = prevBlockedRef.current
      if (!wasBlocked) {
        try { wasBlocked = blockerRef.current() !== false } catch { wasBlocked = true }
      }
      unregister()
      prevBlockedRef.current = false
      if (wasBlocked) notifyAutoReloadBlockerChanged()
    }
  }, [active])
  useLayoutEffect(() => {
    blockerRef.current = isBlocked
    if (!active) return
    let blocked = true
    try { blocked = isBlocked() } catch { blocked = true }
    const changed = blocked !== prevBlockedRef.current
    prevBlockedRef.current = blocked
    if (blocked || changed) notifyAutoReloadBlockerChanged()
  }, [active, isBlocked])
}

export function useAutoReloadCleanlinessProbe(isClean: () => boolean = () => true): void {
  const probeRef = useRef(isClean)
  useLayoutEffect(() => {
    probeRef.current = isClean
  }, [isClean])
  useLayoutEffect(() => registerAutoReloadCleanlinessProbe(() => probeRef.current()), [])
}

export function useChunkErrorDiscovery(isChunk: boolean): void {
  useEffect(() => {
    if (isChunk) void discoverDocumentUpdate({ reloadIfClean: true })
  }, [isChunk])
}

export function useBusinessRouteEntryCheck(pathname: string | null): void {
  const prevWasBusinessRef = useRef(pathname !== null ? isBusinessDocumentPath(pathname) : isCurrentBusinessDocument())
  useEffect(() => {
    const nowBusiness = pathname !== null ? isBusinessDocumentPath(pathname) : isCurrentBusinessDocument()
    const entered = nowBusiness && !prevWasBusinessRef.current
    prevWasBusinessRef.current = nowBusiness
    if (entered && process.env.NODE_ENV === "production") {
      rememberBusinessUpdateAttempt()
      if (document.visibilityState !== "hidden") void discoverDocumentUpdate()
    }
  }, [pathname])
}

export function useClientErrorTelemetry(pathname: string | null): void {
  useEffect(() => installGlobalClientErrorListeners(), [])
  useEffect(() => {
    const rawPath = pathname ?? (typeof window !== "undefined" ? window.location?.pathname : null)
    if (rawPath) recordClientErrorBreadcrumb(`route:${sanitizeClientErrorRoute(rawPath)}`)
  }, [pathname])
}
