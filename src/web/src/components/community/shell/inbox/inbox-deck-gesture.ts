import type { PointerEvent as ReactPointerEvent } from "react"
import {
  hasHorizontalScrollableAncestor,
  isSystemSwipeStart,
  resolveElementTarget,
} from "@/components/ui/swipe-gesture-policy"
import { hasOpenInboxChildOverlay } from "@/hooks/community/use-inbox-outside-dismiss"

const AXIS_LOCK_PX = 8
const UP_AXIS_LOCK_PX = 6
const AXIS_RATIO = 1.25
const EDGE_GUARD_PX = 24
const SWIPE_COMMIT_MAX_PX = 84
const SWIPE_COMMIT_RATIO = 0.22
const SWIPE_FLICK_DISTANCE_PX = 24
const SWIPE_FLICK_VELOCITY = 0.3
export const SWIPE_UP_THRESHOLD_PX = 80
const SWIPE_UP_FLICK_DISTANCE_PX = 36
const SWIPE_UP_FLICK_VELOCITY = 0.42
export const SWIPE_UP_EXIT_Y_PX = -172
export const SWIPE_UP_SETTLE_DURATION_MS = 190
export const SWIPE_UP_RESET_FALLBACK_MS = 120
export const SETTLE_DURATION_MS = 290
export const FALLBACK_DECK_WIDTH_PX = 340
const MAX_VISIBLE_DOTS = 7

const TEXT_ENTRY_FOCUS_SELECTOR =
  "input, textarea, select, [contenteditable]:not([contenteditable='false'])"
const SWIPE_UP_PROTECTED_SELECTOR = [
  "select",
  "[role='slider']",
  "[data-slot='slider']",
  "[data-slot='slider-control']",
  "[draggable='true']",
  "[data-swipe-ignore]:not([data-slot='inbox-reply-composer'])",
  "[role='alert']",
].join(", ")

export type DeckSlotOffset = -3 | -2 | -1 | 0 | 1 | 2 | 3
export type DeckSwipeAxis = "pending" | "horizontal" | "vertical-up" | "vertical-down"
export type DeckGestureState = {
  pointerId: number
  startX: number
  startY: number
  startTime: number
  dragOriginY: number
  dragOriginTime: number
  lastMoveY: number
  lastMoveTime: number
  releaseVelocity: number
  activeKey: string | null
  canHorizontal: boolean
  canSwipeUp: boolean
  swipeUpScrollTarget: HTMLElement | null
  startedAtBottomEdge: boolean
  axis: DeckSwipeAxis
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

export function anchorSwipeUpOrigin(
  gesture: DeckGestureState,
  clientY: number,
  now: number,
): void {
  if (gesture.startedAtBottomEdge) {
    gesture.dragOriginY = gesture.startY - UP_AXIS_LOCK_PX
    gesture.dragOriginTime = gesture.startTime
    const dt = now - gesture.startTime
    const upDistance = Math.max(0, -(clientY - gesture.dragOriginY))
    gesture.releaseVelocity = dt > 0 ? upDistance / dt : 0
  } else {
    gesture.dragOriginY = clientY
    gesture.dragOriginTime = now
    gesture.releaseVelocity = 0
  }
  gesture.lastMoveY = clientY
  gesture.lastMoveTime = now
}

export function updateSwipeUpVelocity(
  gesture: DeckGestureState,
  clientY: number,
  now: number,
): void {
  const dt = now - gesture.lastMoveTime
  if (dt <= 0) return
  const instantVelocity = (gesture.lastMoveY - clientY) / dt
  gesture.releaseVelocity = instantVelocity <= 0
    ? instantVelocity
    : gesture.releaseVelocity > 0
      ? gesture.releaseVelocity * 0.35 + instantVelocity * 0.65
      : instantVelocity
  gesture.lastMoveY = clientY
  gesture.lastMoveTime = now
}

export function isSwipeUpCommitted({
  upDistance,
  elapsedMs,
  releaseVelocity = 0,
}: {
  upDistance: number
  elapsedMs: number
  releaseVelocity?: number
}): boolean {
  if (upDistance >= SWIPE_UP_THRESHOLD_PX) return true
  if (upDistance < SWIPE_UP_FLICK_DISTANCE_PX) return false
  if (releaseVelocity < 0) return false
  const averageVelocity = upDistance / Math.max(1, elapsedMs)
  const effectiveVelocity = Math.max(averageVelocity, releaseVelocity)
  return effectiveVelocity >= SWIPE_UP_FLICK_VELOCITY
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
  const peekAriaLabel = slot === 1
    ? `Next ${itemLabel}`
    : slot === -1
      ? `Previous ${itemLabel}`
      : `${itemLabel[0]!.toUpperCase()}${itemLabel.slice(1)} ${index + 1} of ${countedTotal}`
  return { isRearRim, isInteractivePeek, tailCount, hoverKey, peekAriaLabel }
}

function findVerticalScrollableAncestor(target: EventTarget | null, boundary: HTMLElement): HTMLElement | null {
  const view = boundary.ownerDocument.defaultView
  if (!view) return null
  const start = resolveElementTarget(target)
  if (!start || !boundary.contains(start)) return null
  for (let el: Element | null = start; el && el !== boundary; el = el.parentElement) {
    if (!(el instanceof HTMLElement)) continue
    if (el.scrollHeight <= el.clientHeight + 1) continue
    const overflowY = view.getComputedStyle(el).overflowY
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return el
  }
  return null
}

export function isAtBottomScrollEdge(el: HTMLElement): boolean {
  return el.scrollTop + el.clientHeight >= el.scrollHeight - 1.5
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

function resolveSwipeUpStart(
  target: EventTarget | null,
  root: HTMLElement,
): { canSwipeUp: boolean; swipeUpScrollTarget: HTMLElement | null } {
  const el = resolveElementTarget(target)
  if (!el || !root.contains(el)) return { canSwipeUp: false, swipeUpScrollTarget: null }
  const activeCard = el.closest<HTMLElement>('[data-deck-slot="0"] [data-slot="inbox-deck-card"]')
  if (!activeCard || !root.contains(activeCard)) return { canSwipeUp: false, swipeUpScrollTarget: null }
  if (el.closest(SWIPE_UP_PROTECTED_SELECTOR)) return { canSwipeUp: false, swipeUpScrollTarget: null }
  if (isSwipeUpBlockedByContext(root)) return { canSwipeUp: false, swipeUpScrollTarget: null }
  return {
    canSwipeUp: true,
    swipeUpScrollTarget: findVerticalScrollableAncestor(el, activeCard),
  }
}

function resolveDeckSwipeAxis(
  dx: number,
  dy: number,
  canHorizontal: boolean,
  canSwipeUp: boolean,
  options?: { allowPendingUpScroll?: boolean; stepDy?: number },
): DeckSwipeAxis {
  if (canSwipeUp && dy <= -UP_AXIS_LOCK_PX && Math.abs(dy) > Math.abs(dx) * AXIS_RATIO) {
    return "vertical-up"
  }
  if (
    options?.allowPendingUpScroll
    && dy < 0
    && (options.stepDy ?? 0) <= 2
    && (Math.hypot(dx, dy) < AXIS_LOCK_PX || Math.abs(dy) >= Math.abs(dx) * AXIS_RATIO)
  ) {
    return "pending"
  }
  if (Math.hypot(dx, dy) < AXIS_LOCK_PX) return "pending"
  if (canHorizontal && Math.abs(dx) > Math.abs(dy) * AXIS_RATIO) return "horizontal"
  return "vertical-down"
}

export function resolvePendingDeckAxis({
  dx,
  dy,
  stepDy,
  canHorizontal,
  swipeUpAllowed,
  scrollTarget,
  cancelable = true,
}: {
  dx: number
  dy: number
  stepDy: number
  canHorizontal: boolean
  swipeUpAllowed: boolean
  scrollTarget: HTMLElement | null
  cancelable?: boolean
}): DeckSwipeAxis {
  const atBottomEdge = scrollTarget === null || isAtBottomScrollEdge(scrollTarget)
  const canLockUp = swipeUpAllowed
    && atBottomEdge
    && (scrollTarget === null || (cancelable && stepDy <= 2))
  const allowPendingUpScroll = swipeUpAllowed
    && scrollTarget !== null
    && !atBottomEdge
    && cancelable
  return resolveDeckSwipeAxis(dx, dy, canHorizontal, canLockUp, {
    allowPendingUpScroll,
    stepDy,
  })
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
}): { canHorizontal: boolean; canSwipeUp: boolean; swipeUpScrollTarget: HTMLElement | null } {
  const swipeUp = hasSwipeUpAction
    ? resolveSwipeUpStart(target, root)
    : { canSwipeUp: false, swipeUpScrollTarget: null }
  const viewportWidth = root.ownerDocument.defaultView?.innerWidth ?? root.clientWidth
  const canHorizontal = itemCount > 1
    && !isInteractiveSwipeExclusion(target)
    && !hasHorizontalScrollableAncestor(target, root)
    && !isSystemSwipeStart(root, clientX)
    && !(viewportWidth > 0 && clientX < EDGE_GUARD_PX)
  return {
    canHorizontal,
    canSwipeUp: swipeUp.canSwipeUp,
    swipeUpScrollTarget: swipeUp.swipeUpScrollTarget,
  }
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
    lastY: number
    activeKey: string | null
    canHorizontal: boolean
    canSwipeUp: boolean
    swipeUpScrollTarget: HTMLElement | null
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
    const { canHorizontal, canSwipeUp, swipeUpScrollTarget } = evaluateDeckGestureStart({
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
          lastY: touch.clientY,
          activeKey: state.activeKey,
          canHorizontal,
          canSwipeUp,
          swipeUpScrollTarget,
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
    const stepDy = touch.clientY - touchLock.lastY
    touchLock.lastY = touch.clientY
    if (touchLock.axis === "pending") {
      const swipeUpAllowed = touchLock.canSwipeUp
        && state.activeKey === touchLock.activeKey
        && state.hasSwipeUpAction
        && !isSwipeUpBlockedByContext(node)
      const nextAxis = resolvePendingDeckAxis({
        dx,
        dy,
        stepDy,
        canHorizontal: touchLock.canHorizontal,
        swipeUpAllowed,
        scrollTarget: touchLock.swipeUpScrollTarget,
        cancelable: event.cancelable,
      })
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
