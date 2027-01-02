import { attachOnDemandTouchPointerDrag } from "@/lib/community/on-demand-pointer-drag"
import {
  PHYSICAL_BOTTOM_TOLERANCE_PX,
  TOUCH_DRAG_THRESHOLD_PX,
  isInteractiveScrollTarget,
  type ActiveDrag,
} from "./use-conversation-scroll-geometry"

export function scheduleDoubleRaf(
  prevId: number | null,
  setId: (id: number | null) => void,
  onFire: () => void,
): void {
  if (prevId !== null) window.cancelAnimationFrame(prevId)
  setId(window.requestAnimationFrame(() => {
    setId(window.requestAnimationFrame(() => {
      setId(null)
      onFire()
    }))
  }))
}

export function markDragDirection(
  activeTouch: ActiveDrag | null,
  activePointers: Map<number, ActiveDrag>,
  delta: number,
  dist: number,
): void {
  const up = delta < 0 && dist > PHYSICAL_BOTTOM_TOLERANCE_PX
  const apply = (drag: ActiveDrag) => {
    if (up) drag.draggedUp = true
    else if (delta > 0) drag.draggedDown = true
  }
  if (activeTouch) apply(activeTouch)
  for (const pt of activePointers.values()) apply(pt)
}

export function isCompositionInputEvent(event: Event): boolean {
  return event instanceof InputEvent
    && (event.isComposing || event.inputType === "insertCompositionText")
}

export function bindConversationDragListeners({
  root,
  activePointers,
  getTouch,
  setTouch,
  onUpward,
  onDownward,
  onDragEnd,
  opts,
  passive,
}: {
  root: HTMLDivElement
  activePointers: Map<number, ActiveDrag>
  getTouch: () => ActiveDrag | null
  setTouch: (next: ActiveDrag | null) => void
  onUpward: () => void
  onDownward: () => void
  onDragEnd: (draggedDown: boolean) => void
  opts: AddEventListenerOptions
  passive: AddEventListenerOptions
}) {
  const makeDrag = (startY: number, target: EventTarget | null): ActiveDrag => ({
    startY,
    interactive: isInteractiveScrollTarget(target),
    draggedUp: false,
    draggedDown: false,
  })
  const applyDragMove = (drag: ActiveDrag | undefined | null, y: number) => {
    if (!drag || drag.interactive || drag.draggedUp || drag.draggedDown) return
    const dy = y - drag.startY
    if (Math.abs(dy) < TOUCH_DRAG_THRESHOLD_PX) return
    if (dy > 0) {
      drag.draggedUp = true
      onUpward()
    } else {
      drag.draggedDown = true
      onDownward()
    }
  }
  const onTouchStart = (ev: TouchEvent) => setTouch(makeDrag(ev.touches[0]?.clientY ?? 0, ev.target))
  const onTouchMove = (ev: TouchEvent) => {
    if (ev.touches[0]) applyDragMove(getTouch(), ev.touches[0].clientY)
  }
  const onTouchEnd = (ev: TouchEvent) => {
    const prev = getTouch()
    if (ev.touches.length > 0) return
    setTouch(null)
    if (prev && (prev.draggedUp || prev.draggedDown)) onDragEnd(prev.draggedDown)
  }
  root.addEventListener("touchstart", onTouchStart, passive)
  root.addEventListener("touchmove", onTouchMove, passive)
  root.addEventListener("touchend", onTouchEnd, passive)
  root.addEventListener("touchcancel", onTouchEnd, passive)
  attachOnDemandTouchPointerDrag({
    root,
    signal: opts.signal,
    onDown: (ev) => {
      activePointers.set(ev.pointerId, makeDrag(ev.clientY, ev.target))
      return true
    },
    onMove: (ev) => applyDragMove(activePointers.get(ev.pointerId), ev.clientY),
    onUp: (ev) => {
      const entry = activePointers.get(ev.pointerId)
      if (!entry) return activePointers.size === 0
      activePointers.delete(ev.pointerId)
      if ((entry.draggedUp || entry.draggedDown) && activePointers.size === 0) onDragEnd(entry.draggedDown)
      return activePointers.size === 0
    },
    onBlur: () => {
      setTouch(null)
      activePointers.clear()
    },
  })
}
