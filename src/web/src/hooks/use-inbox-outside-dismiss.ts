import { useEffect, useRef } from "react"
import { tid } from "@/lib/community/testids"
import { USER_BAR_INTERACTIVE_SELECTOR } from "@/components/community/shell/user-bar-extension-state"

const SWALLOW_FALLBACK_MS = 400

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
  "[data-message-touch-menu]",
].join(",")

const PORTALED_CHILD_OVERLAY_SELECTOR = [
  PORTALED_CHILD_OVERLAY_CONTENT_SELECTOR,
  "[data-slot='dialog-overlay']",
  "[data-slot='alert-dialog-overlay']",
  "[data-slot='sheet-overlay']",
  "[data-slot='popover-backdrop']",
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

// Keeps swallowing the paired mousedown/click of the outside press that closed
// Inbox even after Inbox unmounts, while immediately releasing on any new press.
function installOneShotOutsideClickSwallower(
  doc: Document,
  originEvent: Event,
  onRelease: () => void,
) {
  let active = true
  const cleanup = () => {
    if (!active) return
    active = false
    globalThis.clearTimeout(timer)
    doc.removeEventListener("pointerdown", onNextPointerDown, true)
    doc.removeEventListener("mousedown", onMouseDown, true)
    doc.removeEventListener("click", onClick, true)
    onRelease()
  }
  const onNextPointerDown = (event: Event) => {
    if (event === originEvent) return
    cleanup()
  }
  const onMouseDown = (event: MouseEvent) => {
    if (!active || isInboxOutsideDismissExempt(event.target)) return
    swallowEvent(event)
  }
  const onClick = (event: MouseEvent) => {
    if (!active) return
    cleanup()
    if (isInboxOutsideDismissExempt(event.target)) return
    swallowEvent(event)
  }
  const timer = globalThis.setTimeout(cleanup, SWALLOW_FALLBACK_MS)
  doc.addEventListener("pointerdown", onNextPointerDown, true)
  doc.addEventListener("mousedown", onMouseDown, true)
  doc.addEventListener("click", onClick, true)
}

export function installInboxOutsideDismissGuard(
  doc: Document,
  onDismiss: () => void,
): () => void {
  let dismissedByPointerDown = false
  const onPointerDown = (event: PointerEvent) => {
    if (isInboxOutsideDismissExempt(event.target)) return
    swallowEvent(event)
    dismissedByPointerDown = true
    installOneShotOutsideClickSwallower(doc, event, () => {
      dismissedByPointerDown = false
    })
    onDismiss()
  }
  const onClick = (event: MouseEvent) => {
    if (isInboxOutsideDismissExempt(event.target)) return
    swallowEvent(event)
    if (dismissedByPointerDown) {
      dismissedByPointerDown = false
      return
    }
    onDismiss()
  }
  doc.addEventListener("pointerdown", onPointerDown, true)
  doc.addEventListener("click", onClick, true)
  return () => {
    doc.removeEventListener("pointerdown", onPointerDown, true)
    doc.removeEventListener("click", onClick, true)
  }
}

export function useInboxOutsideDismiss(active: boolean, onDismiss: () => void) {
  const onDismissRef = useRef(onDismiss)
  useEffect(() => {
    onDismissRef.current = onDismiss
  }, [onDismiss])
  useEffect(() => {
    if (!active) return
    return installInboxOutsideDismissGuard(document, () => {
      onDismissRef.current()
    })
  }, [active])
}
