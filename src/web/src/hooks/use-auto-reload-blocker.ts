import { useEffect, useLayoutEffect, useRef } from "react"
import { notifyAutoReloadBlockerChanged, registerAutoReloadBlocker } from "@/lib/business-schema-lifecycle"

export function useAutoReloadBlocker(isBlocked: () => boolean, active = true): void {
  const blockerRef = useRef(isBlocked)
  useLayoutEffect(() => {
    blockerRef.current = isBlocked
    if (!active) return
    try {
      if (isBlocked()) notifyAutoReloadBlockerChanged()
    } catch {
      notifyAutoReloadBlockerChanged()
    }
  }, [active, isBlocked])
  useEffect(() => {
    if (!active) return
    return registerAutoReloadBlocker(() => blockerRef.current())
  }, [active])
}
