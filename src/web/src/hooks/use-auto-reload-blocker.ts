import { useEffect, useLayoutEffect, useRef } from "react"
import {
  discoverDocumentUpdate,
  notifyAutoReloadBlockerChanged,
  registerAutoReloadBlocker,
  registerAutoReloadCleanlinessProbe,
  rememberBusinessUpdateAttempt,
} from "@/lib/business-schema-lifecycle"
import { isBusinessDocumentPath, isCurrentBusinessDocument } from "@/lib/service-worker/business-upgrade"

export function useAutoReloadBlocker(isBlocked: () => boolean, active = true): void {
  const blockerRef = useRef(isBlocked)
  const prevBlockedRef = useRef(false)
  useLayoutEffect(() => {
    blockerRef.current = isBlocked
    if (!active) {
      if (prevBlockedRef.current) {
        prevBlockedRef.current = false
        notifyAutoReloadBlockerChanged()
      }
      return
    }
    let blocked = true
    try {
      blocked = isBlocked()
    } catch {
      blocked = true
    }
    const changed = blocked !== prevBlockedRef.current
    prevBlockedRef.current = blocked
    if (blocked || changed) notifyAutoReloadBlockerChanged()
  }, [active, isBlocked])
  useEffect(() => {
    if (!active) return
    return registerAutoReloadBlocker(() => blockerRef.current())
  }, [active])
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
