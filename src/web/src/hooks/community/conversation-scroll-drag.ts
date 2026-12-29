import { attachOnDemandTouchPointerDrag } from "@/lib/community/on-demand-pointer-drag"
import {
  TOUCH_DRAG_THRESHOLD_PX,
  isInteractiveScrollTarget,
  type ActiveDrag,
} from "./use-conversation-scroll-geometry"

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
