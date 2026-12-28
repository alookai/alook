import { tid } from "@/lib/community/testids"
import {
  installOutsideDismissGuard,
  resolveEventTargetElement,
  useOutsideDismiss,
  type OutsideDismissExempt,
} from "@/hooks/use-outside-dismiss"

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

export const PORTALED_CHILD_OVERLAY_SELECTOR = [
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
  const element = resolveEventTargetElement(target)
  if (!element) return true
  if (element.closest(`[data-testid='${tid.userBarExtension}']`)) return true
  if (element.closest(`[data-testid='${tid.inboxTrigger}']`)) return true
  if (element.closest(USER_BAR_INTERACTIVE_SELECTOR)?.closest(`[data-testid='${tid.userBar}']`)) {
    return true
  }
  if (element.closest(PORTALED_CHILD_OVERLAY_SELECTOR)) return true
  return false
}

export function installInboxOutsideDismissGuard(
  doc: Document,
  onDismiss: () => void,
  isExempt: OutsideDismissExempt = isInboxOutsideDismissExempt,
): () => void {
  return installOutsideDismissGuard(doc, onDismiss, isExempt)
}

export function useInboxOutsideDismiss(
  active: boolean,
  onDismiss: () => void,
  isExempt: OutsideDismissExempt = isInboxOutsideDismissExempt,
) {
  useOutsideDismiss(active, onDismiss, isExempt)
}
