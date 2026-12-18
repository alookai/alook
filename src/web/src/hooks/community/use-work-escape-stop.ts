"use client"

import { useEffect } from "react"
import { isEventInDesktopSidePane } from "@/contexts/community/desktop-pane-context"
import { useLatestRef } from "@/hooks/use-latest-ref"

const OPEN_OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="popover-content"][data-open]',
  '[data-slot="dropdown-menu-content"][data-open]',
  '[data-slot="context-menu-content"][data-open]',
  '[data-slot="select-content"][data-open]',
].join(", ")

function isFormInputTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement
    || target instanceof HTMLSelectElement
  )
}

export function isImeComposingKeyEvent(
  event: Pick<KeyboardEvent, "key"> & { isComposing?: boolean; nativeEvent?: KeyboardEvent },
): boolean {
  const native = event.nativeEvent ?? event
  const legacyKeyCode = (native as unknown as { keyCode?: number }).keyCode
  return Boolean(native.isComposing) || event.key === "Process" || legacyKeyCode === 229
}

export function useWorkEscapeStop(enabled: boolean, onStop: () => void): void {
  const onStopRef = useLatestRef(onStop)

  useEffect(() => {
    if (!enabled) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingKeyEvent(event)) return
      if (event.key !== "Escape") return
      if (event.defaultPrevented || event.repeat) return
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (isFormInputTarget(event.target) || isFormInputTarget(document.activeElement)) return
      if (isEventInDesktopSidePane(event)) return
      if (document.querySelector(OPEN_OVERLAY_SELECTOR)) return
      event.preventDefault()
      onStopRef.current()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => {
      window.removeEventListener("keydown", handleKeyDown)
    }
  }, [enabled, onStopRef])
}
