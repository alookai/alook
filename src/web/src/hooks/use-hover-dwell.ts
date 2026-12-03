"use client"

import { useCallback, useEffect, useRef } from "react"

/**
 * Manages a cancellable collapse dwell timer so hover-expanded surfaces stay
 * open briefly when the pointer brushes outside their hit box and cancel
 * cleanly on re-enter or unmount.
 */
export function useHoverCollapseDwell(delayMs: number) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const schedule = useCallback((onCollapse: () => void) => {
    cancel()
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      onCollapse()
    }, delayMs)
  }, [cancel, delayMs])

  useEffect(() => cancel, [cancel])

  return { cancel, schedule }
}
