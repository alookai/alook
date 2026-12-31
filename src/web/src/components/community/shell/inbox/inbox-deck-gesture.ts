import type { PointerEvent as ReactPointerEvent } from "react"
import * as m from "#paraglide/messages"
import {
  hasHorizontalScrollableAncestor,
  isSystemSwipeStart,
  resolveElementTarget,
} from "@/components/ui/swipe-gesture-policy"
import { hasOpenInboxChildOverlay } from "@/hooks/community/use-inbox-outside-dismiss"

const AXIS_LOCK_PX = 8
export const UP_AXIS_LOCK_PX = 6
const AXIS_RATIO = 1.25
const EDGE_GUARD_PX = 24
const SWIPE_COMMIT_MAX_PX = 84
const SWIPE_COMMIT_RATIO = 0.22
const SWIPE_FLICK_DISTANCE_PX = 24
const SWIPE_FLICK_VELOCITY = 0.3
export const SWIPE_UP_THRESHOLD_PX = 80
const SWIPE_UP_FLICK_DISTANCE_PX = 48
const SWIPE_UP_FLICK_VELOCITY = 0.72
const SWIPE_UP_FLICK_MAX_MS = 260
const SWIPE_UP_FLICK_MIN_AVG_VELOCITY = 0.35
const SWIPE_UP_RELEASE_PAUSE_MS = 80
export const SWIPE_UP_EXIT_Y_PX = -172
export const SWIPE_UP_SETTLE_DURATION_MS = 190
export const SWIPE_UP_RESET_FALLBACK_MS = 120
export const SETTLE_DURATION_MS = 290
export const FALLBACK_DECK_WIDTH_PX = 340
const MAX_VISIBLE_DOTS = 7

const TEXT_ENTRY_FOCUS_SELECTOR =
  "input, textarea, select, [contenteditable]:not([contenteditable='false'])"
const SWIPE_UP_PROTECTED_SELECTOR = [
  "select, [role='slider'], [data-slot='slider'], [data-slot='slider-control']",
  "[draggable='true'], [role='alert'], iframe, video, audio, canvas",
  "[data-swipe-ignore]:not([data-slot='inbox-reply-composer'])",
  "[data-base-ui-swipe-ignore=''], [data-base-ui-swipe-ignore='y']",
  "[data-genui-preview], [data-genui-surface], [data-html-preview], [data-message-interactive-surface]",
].join(", ")

export type DeckSlotOffset = -3 | -2 | -1 | 0 | 1 | 2 | 3
export type DeckSwipeAxis = "pending" | "horizontal" | "vertical-up" | "vertical-down"
export type DeckGestureState = {
  pointerId: number
  startX: number
  startY: number
  startTime: number
  lastMoveY: number
  lastMoveTime: number
  releaseVelocity: number
  activeKey: string | null
  canHorizontal: boolean
  canSwipeUp: boolean
  axis: DeckSwipeAxis
}

export function eventTimeMs(event: { timeStamp: number }): number {
  return event.timeStamp > 0 ? event.timeStamp : performance.now()
}

export function isTouchLikePointer(event: ReactPointerEvent<HTMLElement>): boolean {
  return event.isPrimary && (event.pointerType === "touch" || event.pointerType === "pen")
}

export function hasActiveSelection(target: EventTarget | null): boolean {
  const doc = target instanceof Element ? target.ownerDocument : typeof document !== "undefined" ? document : null
  const selection = doc?.getSelection()
  return Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0)
}

const INTERACTIVE_SWIPE_EXCLUSION_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable='true']",
  "[data-swipe-ignore]",
  "[role='slider']",
  "[data-slot='slider']",
  "[data-slot='slider-control']",
].join(", ")

export function isInteractiveSwipeExclusion(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return Boolean(target.closest(INTERACTIVE_SWIPE_EXCLUSION_SELECTOR))
}

function rubberBandOffset(dx: number): number {
  return Math.sign(dx) * 26 * (1 - Math.exp(-Math.abs(dx) / 140))
}

export function swipeUpTranslateY(upDistance: number): number {
  if (upDistance <= 0) return 0
  if (upDistance <= SWIPE_UP_THRESHOLD_PX) return -upDistance
  const excess = upDistance - SWIPE_UP_THRESHOLD_PX
  return -(SWIPE_UP_THRESHOLD_PX + 56 * (1 - Math.exp(-excess / 90)))
}

export function resolveSwipeUpReleaseVelocity(
  gesture: Pick<DeckGestureState, "lastMoveY" | "lastMoveTime" | "releaseVelocity">,
  clientY: number,
  now: number,
): number {
  const dt = now - gesture.lastMoveTime
  if (dt > SWIPE_UP_RELEASE_PAUSE_MS) return 0
  if (dt > 0 && clientY !== gesture.lastMoveY) return (gesture.lastMoveY - clientY) / dt
  return gesture.releaseVelocity
}

export function isSwipeUpCommitted({
  upDistance,
  elapsedMs,
  releaseVelocity,
}: {
  upDistance: number
  elapsedMs: number
  releaseVelocity: number
}): boolean {
  if (upDistance >= SWIPE_UP_THRESHOLD_PX) return true
  if (upDistance < SWIPE_UP_FLICK_DISTANCE_PX || elapsedMs > SWIPE_UP_FLICK_MAX_MS) return false
  const averageVelocity = upDistance / Math.max(1, elapsedMs)
  return releaseVelocity >= SWIPE_UP_FLICK_VELOCITY && averageVelocity >= SWIPE_UP_FLICK_MIN_AVG_VELOCITY
}

export function computeDotWindow(total: number, active: number): { start: number; end: number } {
  if (total <= MAX_VISIBLE_DOTS) return { start: 0, end: total }
  const half = Math.floor(MAX_VISIBLE_DOTS / 2)
  const start = Math.max(0, Math.min(active - half, total - MAX_VISIBLE_DOTS))
  return { start, end: start + MAX_VISIBLE_DOTS }
}

export function computeHorizontalDragState({
  dx,
  width,
  hasNext,
  hasPrev,
}: {
  dx: number
  width: number
  hasNext: boolean
  hasPrev: boolean
}): { dir: "next" | "prev" | null; frontX: number; nextP: number; prevP: number } {
  if (dx < 0) {
    return hasNext
      ? { dir: "next", frontX: dx, nextP: Math.max(0, Math.min(1, -dx / width)), prevP: 0 }
      : { dir: "next", frontX: rubberBandOffset(dx), nextP: 0, prevP: 0 }
  }
  if (dx > 0) {
    return hasPrev
      ? { dir: "prev", frontX: dx, nextP: 0, prevP: Math.max(0, Math.min(1, dx / width)) }
      : { dir: "prev", frontX: rubberBandOffset(dx), nextP: 0, prevP: 0 }
  }
  return { dir: null, frontX: 0, nextP: 0, prevP: 0 }
}

export function isHorizontalSwipeCommitted({
  dx,
  elapsedMs,
  width,
}: {
  dx: number
  elapsedMs: number
  width: number
}): boolean {
  const velocity = Math.abs(dx) / Math.max(1, elapsedMs)
  const distanceThreshold = Math.min(width * SWIPE_COMMIT_RATIO, SWIPE_COMMIT_MAX_PX)
  return Math.abs(dx) >= distanceThreshold
    || (Math.abs(dx) >= SWIPE_FLICK_DISTANCE_PX && velocity >= SWIPE_FLICK_VELOCITY)
}

export function computeVisibleDeckSlots<T>({
  items,
  getKey,
  clampedIndex,
  mountStage,
}: {
  items: readonly T[]
  getKey: (item: T) => string
  clampedIndex: number
  mountStage: number
}): {
  visibleByKey: Map<string, { index: number; slot: DeckSlotOffset; item: T }>
  visibleOrder: string[]
  isFanned: boolean
  stackFanDepth: number
  fanDepth: number
  hiddenAfter: number
  hiddenBefore: number
  countedTotal: number
  countedIndex: number
} {
  const slots: Array<{ index: number; slot: DeckSlotOffset }> = []
  if (mountStage >= 2) {
    if (clampedIndex > 2) slots.push({ index: clampedIndex - 3, slot: -3 })
    if (clampedIndex > 1) slots.push({ index: clampedIndex - 2, slot: -2 })
  }
  if (clampedIndex > 0) slots.push({ index: clampedIndex - 1, slot: -1 })
  if (clampedIndex < items.length) slots.push({ index: clampedIndex, slot: 0 })
  if (clampedIndex + 1 < items.length) slots.push({ index: clampedIndex + 1, slot: 1 })
  if (mountStage >= 2) {
    if (clampedIndex + 2 < items.length) slots.push({ index: clampedIndex + 2, slot: 2 })
    if (clampedIndex + 3 < items.length) slots.push({ index: clampedIndex + 3, slot: 3 })
  }

  const visibleByKey = new Map<string, { index: number; slot: DeckSlotOffset; item: T }>()
  const visibleOrder: string[] = []
  for (const { index, slot } of slots) {
    const item = items[index]
    if (!item) continue
    const key = getKey(item)
    if (visibleByKey.has(key)) continue
    visibleByKey.set(key, { index, slot, item })
    visibleOrder.push(key)
  }
  return {
    visibleByKey,
    visibleOrder,
    isFanned: items.length > 1,
    stackFanDepth: Math.min(3, Math.max(0, items.length - 1)),
    fanDepth: Math.max(
      Math.min(3, clampedIndex),
      Math.min(3, Math.max(0, items.length - 1 - clampedIndex)),
    ),
    hiddenAfter: Math.max(0, items.length - 1 - clampedIndex - 2),
    hiddenBefore: Math.max(0, clampedIndex - 2),
    countedTotal: items.length,
    countedIndex: Math.max(1, clampedIndex + 1),
  }
}

export function reconcileMountedKeys(
  mountedKeys: readonly string[],
  visibleByKey: ReadonlyMap<string, unknown>,
  visibleOrder: readonly string[],
): { nextMountedKeys: string[]; changed: boolean } {
  const nextMountedKeys: string[] = []
  for (const key of mountedKeys) {
    if (visibleByKey.has(key)) nextMountedKeys.push(key)
  }
  for (const key of visibleOrder) {
    if (!nextMountedKeys.includes(key)) nextMountedKeys.push(key)
  }
  const changed = nextMountedKeys.length !== mountedKeys.length
    || nextMountedKeys.some((key, index) => mountedKeys[index] !== key)
  return { nextMountedKeys, changed }
}

export function localizeDeckItemLabel(itemLabel: string): string {
  if (itemLabel === "unread channel") return m.community_shell_inbox_deck_unread_channel()
  if (itemLabel === "marked message") return m.community_shell_inbox_deck_marked_message()
  return itemLabel
}

export function formatDeckCardPosition(label: string, index: number, total: number): string {
  const formattedLabel = label ? `${label[0]!.toUpperCase()}${label.slice(1)}` : label
  return m.community_shell_inbox_deck_card_position({ label: formattedLabel, index, total })
}

export function formatDeckDotsAriaLabel(itemLabel: string, index: number, total: number): string {
  const label = itemLabel === "unread channel"
    ? m.community_shell_inbox_deck_unread_card()
    : m.community_shell_inbox_deck_marked_card()
  return formatDeckCardPosition(label, index, total)
}

export function resolveDeckPeekMeta({
  slot,
  index,
  itemLabel,
  countedTotal,
  hiddenAfter,
  hiddenBefore,
}: {
  slot: DeckSlotOffset
  index: number
  itemLabel: string
  countedTotal: number
  hiddenAfter: number
  hiddenBefore: number
}): {
  isRearRim: boolean
  isInteractivePeek: boolean
  tailCount: number
  hoverKey: "next" | "prev" | "next-2" | "prev-2" | null
  peekAriaLabel: string
} {
  const isRearRim = slot === 3 || slot === -3
  const isInteractivePeek = slot === 1 || slot === -1 || slot === 2 || slot === -2
  const tailCount = slot === 3 ? hiddenAfter : slot === -3 ? hiddenBefore : 0
  const hoverKey = slot === 1
    ? "next"
    : slot === -1
      ? "prev"
      : slot === 2
        ? "next-2"
        : slot === -2
          ? "prev-2"
          : null
  const localizedLabel = localizeDeckItemLabel(itemLabel)
  const peekAriaLabel = slot === 1
    ? m.community_shell_inbox_deck_next_item({ label: localizedLabel })
    : slot === -1
      ? m.community_shell_inbox_deck_prev_item({ label: localizedLabel })
      : formatDeckCardPosition(localizedLabel, index + 1, countedTotal)
  return { isRearRim, isInteractivePeek, tailCount, hoverKey, peekAriaLabel }
}

function isAtBottomScrollEdge(el: HTMLElement): boolean {
  return el.scrollTop + el.clientHeight >= el.scrollHeight - 1.5
}

function hasUnfinishedVerticalScrollAncestor(target: EventTarget | null, boundary: HTMLElement): boolean {
  const view = boundary.ownerDocument.defaultView
  if (!view) return false
  const start = resolveElementTarget(target)
  if (!start || !boundary.contains(start)) return false
  for (let el: Element | null = start; el && el !== boundary; el = el.parentElement) {
    if (!(el instanceof HTMLElement)) continue
    if (el.scrollHeight <= el.clientHeight + 1) continue
    const overflowY = view.getComputedStyle(el).overflowY
    if (
      (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay")
      && !isAtBottomScrollEdge(el)
    ) {
      return true
    }
  }
  return false
}

export function isSwipeUpBlockedByContext(root: HTMLElement): boolean {
  const doc = root.ownerDocument
  const activeEl = doc.activeElement
  if (
    activeEl instanceof HTMLElement
    && (activeEl.matches(TEXT_ENTRY_FOCUS_SELECTOR) || activeEl.isContentEditable)
  ) {
    return true
  }
  if (root.closest('[data-inbox-keyboard-expanded="true"]')) return true
  return hasOpenInboxChildOverlay(doc)
}

function isSwipeUpProtectedTarget(el: Element): boolean {
  if (el.closest(SWIPE_UP_PROTECTED_SELECTOR)) return true
  return Boolean(
    el.closest(TEXT_ENTRY_FOCUS_SELECTOR)
    && !el.closest('[data-slot="inbox-reply-composer"]'),
  )
}

function canStartSwipeUpRead(target: EventTarget | null, root: HTMLElement): boolean {
  const el = resolveElementTarget(target)
  if (!el || !root.contains(el)) return false
  const activeCard = el.closest<HTMLElement>('[data-deck-slot="0"] [data-slot="inbox-deck-card"]')
  if (!activeCard || !root.contains(activeCard)) return false
  if (isSwipeUpProtectedTarget(el)) return false
  if (isSwipeUpBlockedByContext(root)) return false
  return !hasUnfinishedVerticalScrollAncestor(el, activeCard)
}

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

export function attachDeckTouchLockListeners(
  node: HTMLDivElement,
  getState: () => {
    itemCount: number
    activeKey: string | null
    hasSwipeUpAction: boolean
    isExitingUp: boolean
    cancelParentSwipe: () => void
    cancelActiveGesture: () => void
  },
): () => void {
  let touchLock: {
    startX: number
    startY: number
    activeKey: string | null
    canHorizontal: boolean
    canSwipeUp: boolean
    axis: DeckSwipeAxis
  } | null = null

  const onTouchStart = (event: TouchEvent) => {
    const state = getState()
    if (event.touches.length > 1) {
      touchLock = null
      state.cancelActiveGesture()
      return
    }
    if (event.touches.length !== 1 || state.isExitingUp || hasActiveSelection(event.target)) {
      touchLock = null
      return
    }
    const touch = event.touches[0]!
    const { canHorizontal, canSwipeUp } = evaluateDeckGestureStart({
      target: event.target,
      clientX: touch.clientX,
      root: node,
      itemCount: state.itemCount,
      hasSwipeUpAction: state.hasSwipeUpAction,
    })
    touchLock = canHorizontal || canSwipeUp
      ? {
          startX: touch.clientX,
          startY: touch.clientY,
          activeKey: state.activeKey,
          canHorizontal,
          canSwipeUp,
          axis: "pending",
        }
      : null
  }

  const onTouchMove = (event: TouchEvent) => {
    const state = getState()
    if (event.touches.length > 1) {
      touchLock = null
      state.cancelActiveGesture()
      return
    }
    if (!touchLock || event.touches.length !== 1) return
    const touch = event.touches[0]!
    const dx = touch.clientX - touchLock.startX
    const dy = touch.clientY - touchLock.startY
    if (touchLock.axis === "pending") {
      const swipeUpStillValid = touchLock.canSwipeUp
        && state.activeKey === touchLock.activeKey
        && state.hasSwipeUpAction
        && !isSwipeUpBlockedByContext(node)
      const nextAxis = resolveDeckSwipeAxis(dx, dy, touchLock.canHorizontal, swipeUpStillValid)
      if (nextAxis === "pending") {
        // If the gesture is already predominantly horizontal before lock distance, prevent vertical jitter early.
        if (
          touchLock.canHorizontal
          && Math.abs(dx) > 3
          && Math.abs(dx) > Math.abs(dy) * AXIS_RATIO
          && event.cancelable
        ) {
          event.preventDefault()
        }
        return
      }
      touchLock.axis = nextAxis
      if (nextAxis === "vertical-up") state.cancelParentSwipe()
      else if (nextAxis === "vertical-down") return
    }
    if (touchLock.axis === "vertical-up" && (state.activeKey !== touchLock.activeKey || !state.hasSwipeUpAction)) {
      touchLock = null
      return
    }
    if ((touchLock.axis === "horizontal" || touchLock.axis === "vertical-up") && event.cancelable) {
      event.preventDefault()
    }
  }

  const clearTouchLock = () => {
    touchLock = null
  }

  node.addEventListener("touchstart", onTouchStart, { passive: true })
  node.addEventListener("touchmove", onTouchMove, { passive: false })
  node.addEventListener("touchend", clearTouchLock, { passive: true })
  node.addEventListener("touchcancel", clearTouchLock, { passive: true })

  return () => {
    node.removeEventListener("touchstart", onTouchStart)
    node.removeEventListener("touchmove", onTouchMove)
    node.removeEventListener("touchend", clearTouchLock)
    node.removeEventListener("touchcancel", clearTouchLock)
  }
}

export function attachDeckBlurGuard(onAbort: () => void): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {}
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") onAbort()
  }
  window.addEventListener("blur", onAbort)
  document.addEventListener("visibilitychange", onVisibilityChange)
  return () => {
    window.removeEventListener("blur", onAbort)
    document.removeEventListener("visibilitychange", onVisibilityChange)
  }
}

export function watchDeckTransformTransition(
  slotEl: HTMLElement | null,
  onComplete: () => void,
): (() => void) | null {
  if (!slotEl) return null
  const onTransitionEnd = (event: TransitionEvent) => {
    if (event.target !== slotEl || event.propertyName !== "transform") return
    onComplete()
  }
  slotEl.addEventListener("transitionend", onTransitionEnd)
  return () => {
    slotEl.removeEventListener("transitionend", onTransitionEnd)
  }
}
