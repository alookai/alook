import type { PointerEvent as ReactPointerEvent } from "react"
import {
  hasHorizontalScrollableAncestor,
  isSystemSwipeStart,
} from "@/components/ui/swipe-gesture-policy"
import { hasOpenInboxChildOverlay } from "@/hooks/community/use-inbox-outside-dismiss"

const AXIS_LOCK_PX = 8
const UP_AXIS_LOCK_PX = 6
export const AXIS_RATIO = 1.25
const EDGE_GUARD_PX = 24
export const SWIPE_COMMIT_MAX_PX = 84
export const SWIPE_COMMIT_RATIO = 0.22
export const SWIPE_FLICK_DISTANCE_PX = 24
export const SWIPE_FLICK_VELOCITY = 0.3
export const SWIPE_UP_THRESHOLD_PX = 88
export const SWIPE_UP_EXIT_Y_PX = -172
export const SWIPE_UP_SETTLE_DURATION_MS = 190
export const SWIPE_UP_RESET_FALLBACK_MS = 120
export const SETTLE_DURATION_MS = 290
export const FALLBACK_DECK_WIDTH_PX = 340
const MAX_VISIBLE_DOTS = 7

const TEXT_ENTRY_FOCUS_SELECTOR = "input, textarea, select, [contenteditable='true']"
const SWIPE_UP_PROTECTED_SELECTOR = "select, [role='slider'], [data-slot='slider'], [data-slot='slider-control'], [draggable='true']"

export function isTouchLikePointer(event: ReactPointerEvent<HTMLElement>): boolean {
  return event.isPrimary && (event.pointerType === "touch" || event.pointerType === "pen")
}

export function hasActiveSelection(target: EventTarget | null): boolean {
  const doc = target instanceof Element ? target.ownerDocument : typeof document !== "undefined" ? document : null
  const selection = doc?.getSelection()
  return Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0)
}

export function isInteractiveSwipeExclusion(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(target.closest("input, textarea, select, [contenteditable='true'], [data-swipe-ignore]"))
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

export function rubberBandOffset(dx: number): number {
  return Math.sign(dx) * 26 * (1 - Math.exp(-Math.abs(dx) / 140))
}

export function swipeUpTranslateY(upDistance: number): number {
  if (upDistance <= 0) return 0
  if (upDistance <= SWIPE_UP_THRESHOLD_PX) return -upDistance
  const excess = upDistance - SWIPE_UP_THRESHOLD_PX
  return -(SWIPE_UP_THRESHOLD_PX + 56 * (1 - Math.exp(-excess / 90)))
}

export function computeDotWindow(total: number, active: number): { start: number; end: number } {
  if (total <= MAX_VISIBLE_DOTS) return { start: 0, end: total }
  const half = Math.floor(MAX_VISIBLE_DOTS / 2)
  const start = Math.max(0, Math.min(active - half, total - MAX_VISIBLE_DOTS))
  return { start, end: start + MAX_VISIBLE_DOTS }
}

function hasVerticalScrollableAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  const view = boundary.ownerDocument.defaultView
  if (!view) return false
  const start = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  if (!start || !boundary.contains(start)) return false
  for (let el: Element | null = start; el && el !== boundary; el = el.parentElement) {
    if (!(el instanceof HTMLElement)) continue
    if (el.scrollHeight <= el.clientHeight + 1) continue
    const overflowY = view.getComputedStyle(el).overflowY
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return true
  }
  return false
}

function canStartSwipeUpRead(target: EventTarget | null, root: HTMLElement): boolean {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  if (!el || !root.contains(el)) return false
  const activeCard = el.closest<HTMLElement>('[data-deck-slot="0"] [data-slot="inbox-deck-card"]')
  if (!activeCard || !root.contains(activeCard)) return false
  if (el.closest('[data-slot="inbox-card-preview"]')) return false
  if (el.closest(SWIPE_UP_PROTECTED_SELECTOR)) return false
  if (hasActiveSelection(target)) return false
  const doc = root.ownerDocument
  const activeEl = doc.activeElement
  if (activeEl instanceof HTMLElement && activeEl.matches(TEXT_ENTRY_FOCUS_SELECTOR)) return false
  if (root.closest('[data-inbox-keyboard-expanded="true"]')) return false
  if (hasOpenInboxChildOverlay(doc)) return false
  if (hasVerticalScrollableAncestor(el, activeCard)) return false
  return true
}

export type DeckSwipeAxis = "pending" | "horizontal" | "vertical-up" | "vertical-down"

export function resolveDeckSwipeAxis(
  dx: number,
  dy: number,
  canHorizontal: boolean,
  canSwipeUp: boolean,
): DeckSwipeAxis {
  if (canSwipeUp && dy <= -UP_AXIS_LOCK_PX && Math.abs(dy) > Math.abs(dx) * AXIS_RATIO) {
    return "vertical-up"
  }
  if (Math.hypot(dx, dy) < AXIS_LOCK_PX) return "pending"
  if (canHorizontal && Math.abs(dx) > Math.abs(dy) * AXIS_RATIO) return "horizontal"
  return "vertical-down"
}

export function evaluateDeckGestureStart({
  target,
  clientX,
  root,
  itemCount,
  hasSwipeUpAction,
}: {
  target: EventTarget | null
  clientX: number
  root: HTMLElement
  itemCount: number
  hasSwipeUpAction: boolean
}): { canHorizontal: boolean; canSwipeUp: boolean } {
  const canSwipeUp = hasSwipeUpAction && canStartSwipeUpRead(target, root)
  const viewportWidth = root.ownerDocument.defaultView?.innerWidth ?? root.clientWidth
  const canHorizontal = itemCount > 1
    && !isInteractiveSwipeExclusion(target)
    && !hasHorizontalScrollableAncestor(target, root)
    && !isSystemSwipeStart(root, clientX)
    && !(viewportWidth > 0 && clientX < EDGE_GUARD_PX)
  return { canHorizontal, canSwipeUp }
}
