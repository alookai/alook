"use client"

import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent } from "react"

const CLICK_SUPPRESS_FALLBACK_MS = 250

export function useDesktopPrimaryPointerToggle({
  disabled,
  onPrefetch,
  onToggle,
}: {
  disabled: boolean
  onPrefetch?: () => void
  onToggle: () => void
}): {
  onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
} {
  const suppressNextClickRef = useRef(false)
  const clearPointerListenersRef = useRef<(() => void) | null>(null)
  const clearSuppressTimerRef = useRef<number | null>(null)

  const clearSuppressTimer = useCallback(() => {
    if (clearSuppressTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(clearSuppressTimerRef.current)
      clearSuppressTimerRef.current = null
    }
  }, [])

  const resetSuppression = useCallback(() => {
    clearPointerListenersRef.current?.()
    clearSuppressTimer()
    suppressNextClickRef.current = false
  }, [clearSuppressTimer])

  useEffect(() => {
    if (disabled) resetSuppression()
    return resetSuppression
  }, [disabled, resetSuppression])

  const onPointerDown = useCallback((event: PointerEvent<HTMLButtonElement>) => {
    onPrefetch?.()
    if (
      disabled
      || event.button !== 0
      || event.pointerType === "touch"
      || event.metaKey
      || event.ctrlKey
      || event.altKey
      || event.shiftKey
    ) {
      resetSuppression()
      return
    }
    resetSuppression()
    suppressNextClickRef.current = true
    if (typeof window !== "undefined") {
      const cleanup = () => {
        window.removeEventListener("pointerup", onRelease)
        window.removeEventListener("pointercancel", onCancel)
        if (clearPointerListenersRef.current === cleanup) {
          clearPointerListenersRef.current = null
        }
      }
      const onCancel = () => {
        resetSuppression()
      }
      const onRelease = () => {
        cleanup()
        clearSuppressTimer()
        clearSuppressTimerRef.current = window.setTimeout(() => {
          clearSuppressTimerRef.current = null
          suppressNextClickRef.current = false
        }, CLICK_SUPPRESS_FALLBACK_MS)
      }
      clearPointerListenersRef.current = cleanup
      window.addEventListener("pointerup", onRelease)
      window.addEventListener("pointercancel", onCancel)
    }
    onToggle()
  }, [clearSuppressTimer, disabled, onPrefetch, onToggle, resetSuppression])

  const onClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    if (disabled) {
      resetSuppression()
      onToggle()
      return
    }
    const suppressed = suppressNextClickRef.current
    resetSuppression()
    if (suppressed && (event.detail > 0 || event.isTrusted === false)) return
    onToggle()
  }, [disabled, onToggle, resetSuppression])

  return { onPointerDown, onClick }
}
