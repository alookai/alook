"use client"

import { useCallback, useEffect, useRef } from "react"

const HOVER_TOOLTIP_DELAY_MS = 350
const HOVER_TOOLTIP_WARMUP_MS = 400

let lastHoverTooltipClosedAt = 0

export function resetHoverTooltipWarmupForTests() {
  lastHoverTooltipClosedAt = 0
}

export function markHoverTooltipClosed() {
  lastHoverTooltipClosedAt = Date.now()
}

/**
 * Schedules hover-only tooltip open after a brief intent delay (350ms),
 * skipping the wait when moving between sibling controls within the warmup
 * window (400ms). Cancels automatically on unmount.
 */
export function useHoverTooltipDelay() {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => cancel, [cancel])

  const schedule = useCallback(
    (onOpen: () => void) => {
      cancel()
      if (Date.now() - lastHoverTooltipClosedAt < HOVER_TOOLTIP_WARMUP_MS) {
        onOpen()
        return
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        onOpen()
      }, HOVER_TOOLTIP_DELAY_MS)
    },
    [cancel],
  )

  const scheduleAfter = useCallback(
    (onFire: () => void, delayMs: number) => {
      cancel()
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        onFire()
      }, delayMs)
    },
    [cancel],
  )

  return { schedule, scheduleAfter, cancel }
}

/**
 * Dismisses a touch- or click-opened tooltip when the user interacts outside
 * its anchor element or presses Escape.
 */
export function useDismissTooltipOnOutsideInteraction(
  open: boolean,
  anchorEl: Element | null,
  onDismiss: () => void,
  contentEl?: Element | null,
) {
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node) {
        if (anchorEl?.contains(event.target)) return
        if (contentEl?.contains(event.target)) return
      }
      onDismiss()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onDismiss()
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [anchorEl, contentEl, onDismiss, open])
}
