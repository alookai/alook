"use client"

import { useLayoutEffect } from "react"

export function useSwipeViewportLifecycle(
  enabled: boolean,
  onDisable: () => void,
  onUnmount: () => void,
): void {
  useLayoutEffect(() => {
    if (!enabled) onDisable()
  }, [enabled, onDisable])
  useLayoutEffect(() => onUnmount, [onUnmount])
}
