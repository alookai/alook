import { useEffect, useRef } from "react"
import { tid } from "@/lib/community/testids"

export const USER_BAR_INTERACTIVE_SELECTOR = [
  "button:not(:disabled)",
  "a[href]",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "[contenteditable='true']",
  "[role='button']",
  "[role='link']",
  "[tabindex]:not([tabindex='-1'])",
].join(",")

const SWALLOW_AFTER_RELEASE_MS = 450
const SWALLOW_HELD_MAX_MS = 4000

// Portaled overlays launched from inside Inbox (message context menus, reaction
// pickers, select lists, confirmation dialogs, image lightboxes, sheets, and
// toasts) — including their backdrops — stay interactive instead of dismissing
// Inbox underneath when clicked or dismissed.
const PORTALED_CHILD_OVERLAY_CONTENT_SELECTOR = [
  "[data-slot='dropdown-menu-content']",
  "[data-slot='dropdown-menu-sub-content']",
  "[data-slot='context-menu-content']",
  "[data-slot='context-menu-sub-content']",
  "[data-slot='popover-content']:not([data-alook-userbar-popover])",
  "[data-slot='select-content']",
  "[data-slot='dialog-content']",
  "[data-slot='alert-dialog-content']",
  "[data-slot='sheet-content']",
  "[data-slot='composer-suggestion-popup']",
  "[data-slot='message-selection-quote-overlay']",
  "[data-message-touch-menu]",
].join(",")

const PORTALED_CHILD_OVERLAY_SELECTOR = [
  PORTALED_CHILD_OVERLAY_CONTENT_SELECTOR,
  "[data-slot='dialog-overlay']",
  "[data-slot='alert-dialog-overlay']",
  "[data-slot='sheet-overlay']",
  "[data-slot='popover-backdrop']",
  "[data-slot='context-menu-backdrop']",
  ".app-safe-overlay-viewport",
  "[data-sonner-toast]",
].join(",")

export function hasOpenInboxChildOverlay(doc: Document): boolean {
  for (const element of doc.querySelectorAll(PORTALED_CHILD_OVERLAY_CONTENT_SELECTOR)) {
    if (element.hasAttribute("hidden") || element.hasAttribute("data-closed")) continue
    if (element.closest(`[data-testid='${tid.userBarExtension}']`)) continue
    if (element.closest("[data-alook-userbar-popover]")) continue
    return true
  }
  return false
}

export function isInboxOutsideDismissExempt(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return true
  if (target.closest(`[data-testid='${tid.userBarExtension}']`)) return true
  if (target.closest(`[data-testid='${tid.inboxTrigger}']`)) return true
  if (target.closest(USER_BAR_INTERACTIVE_SELECTOR)?.closest(`[data-testid='${tid.userBar}']`)) {
    return true
  }
  if (target.closest(PORTALED_CHILD_OVERLAY_SELECTOR)) return true
  return false
}

function swallowEvent(event: Event) {
  event.preventDefault()
  event.stopPropagation()
  event.stopImmediatePropagation()
}

function isTouchPointerEvent(event: Event): boolean {
  return (event as { pointerType?: string }).pointerType === "touch"
}

// Keeps swallowing the paired follow-up events (touch/pointer/mouse/click) of
// the outside press that closed Inbox even after Inbox unmounts, while
// immediately releasing on any new press.
function installOneShotOutsideClickSwallower(
  target: EventTarget,
  originEvent: Event,
  onRelease: () => void,
  isExempt: (target: EventTarget | null) => boolean = isInboxOutsideDismissExempt,
) {
  let active = true
  let released = false
  let pairedTouchPointerPending = originEvent.type === "touchstart"
  let pairedTouchStartPending = originEvent.type === "pointerdown" && isTouchPointerEvent(originEvent)
  let timer = globalThis.setTimeout(() => cleanup(), SWALLOW_HELD_MAX_MS)

  const armPostReleaseCleanup = () => {
    if (!active || released) return
    released = true
    pairedTouchPointerPending = false
    pairedTouchStartPending = false
    globalThis.clearTimeout(timer)
    timer = globalThis.setTimeout(cleanup, SWALLOW_AFTER_RELEASE_MS)
  }

  const cleanup = () => {
    if (!active) return
    active = false
    globalThis.clearTimeout(timer)
    target.removeEventListener("touchstart", onNextTouchStart, true)
    target.removeEventListener("pointerdown", onNextPointerDown, true)
    target.removeEventListener("touchend", onReleaseEvent, true)
    target.removeEventListener("touchcancel", onReleaseEvent, true)
    target.removeEventListener("pointerup", onReleaseEvent, true)
    target.removeEventListener("pointercancel", onReleaseEvent, true)
    target.removeEventListener("mousedown", onMouseDown, true)
    target.removeEventListener("mouseup", onReleaseEvent, true)
    target.removeEventListener("click", onClick, true)
    onRelease()
  }

  const onNextTouchStart = (event: Event) => {
    if (event === originEvent) return
    if (pairedTouchStartPending && !released) {
      pairedTouchStartPending = false
      if (!isExempt(event.target)) swallowEvent(event)
      return
    }
    cleanup()
  }

  const onNextPointerDown = (event: Event) => {
    if (event === originEvent) return
    if (pairedTouchPointerPending && !released && isTouchPointerEvent(event)) {
      pairedTouchPointerPending = false
      if (!isExempt(event.target)) swallowEvent(event)
      return
    }
    cleanup()
  }

  const onMouseDown = (event: Event) => {
    if (!active || isExempt(event.target)) return
    swallowEvent(event)
  }

  const onReleaseEvent = (event: Event) => {
    if (!active) return
    armPostReleaseCleanup()
    if (isExempt(event.target)) return
    swallowEvent(event)
  }

  const onClick = (event: Event) => {
    if (!active) return
    cleanup()
    if (isExempt(event.target)) return
    swallowEvent(event)
  }

  target.addEventListener("touchstart", onNextTouchStart, { capture: true, passive: false })
  target.addEventListener("pointerdown", onNextPointerDown, true)
  target.addEventListener("touchend", onReleaseEvent, { capture: true, passive: false })
  target.addEventListener("touchcancel", onReleaseEvent, true)
  target.addEventListener("pointerup", onReleaseEvent, true)
  target.addEventListener("pointercancel", onReleaseEvent, true)
  target.addEventListener("mousedown", onMouseDown, true)
  target.addEventListener("mouseup", onReleaseEvent, true)
  target.addEventListener("click", onClick, true)
  return cleanup
}

export function installInboxOutsideDismissGuard(
  doc: Document,
  onDismiss: () => void,
  isExempt: (target: EventTarget | null) => boolean = isInboxOutsideDismissExempt,
): () => void {
  // Listen on window in capture phase when available so Inbox intercepts
  // outside presses strictly before document-level dismiss listeners (e.g. Base
  // UI Popover's useDismiss) and swallows the full press-to-click sequence.
  const target: EventTarget = doc.defaultView ?? doc
  let dismissedByPress = false
  let releaseSwallower: (() => void) | null = null
  const dismissFromPress = (event: Event) => {
    if (isExempt(event.target)) return
    swallowEvent(event)
    if (dismissedByPress) return
    dismissedByPress = true
    releaseSwallower = installOneShotOutsideClickSwallower(target, event, () => {
      dismissedByPress = false
      releaseSwallower = null
    }, isExempt)
    onDismiss()
  }
  const onClick = (event: Event) => {
    if (isExempt(event.target)) return
    swallowEvent(event)
    if (dismissedByPress) {
      releaseSwallower?.()
      dismissedByPress = false
      return
    }
    onDismiss()
  }
  target.addEventListener("touchstart", dismissFromPress, { capture: true, passive: false })
  target.addEventListener("pointerdown", dismissFromPress, true)
  target.addEventListener("click", onClick, true)
  return () => {
    target.removeEventListener("touchstart", dismissFromPress, true)
    target.removeEventListener("pointerdown", dismissFromPress, true)
    target.removeEventListener("click", onClick, true)
  }
}

export function useInboxOutsideDismiss(
  active: boolean,
  onDismiss: () => void,
  isExempt: (target: EventTarget | null) => boolean = isInboxOutsideDismissExempt,
) {
  const onDismissRef = useRef(onDismiss)
  const isExemptRef = useRef(isExempt)
  useEffect(() => {
    onDismissRef.current = onDismiss
    isExemptRef.current = isExempt
  }, [onDismiss, isExempt])
  useEffect(() => {
    if (!active) return
    return installInboxOutsideDismissGuard(
      document,
      () => {
        onDismissRef.current()
      },
      (target) => isExemptRef.current(target),
    )
  }, [active])
}
