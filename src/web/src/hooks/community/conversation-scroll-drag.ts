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
  let attached = false
  const onMove = (ev: PointerEvent) => applyDragMove(activePointers.get(ev.pointerId), ev.clientY)
  const detach = () => {
    if (!attached) return
    attached = false
    root.ownerDocument.removeEventListener("pointermove", onMove)
    root.ownerDocument.removeEventListener("pointerup", onUp)
    root.ownerDocument.removeEventListener("pointercancel", onUp)
  }
  const onUp = (ev: PointerEvent) => {
    const entry = activePointers.get(ev.pointerId)
    if (!entry) return
    activePointers.delete(ev.pointerId)
    if (activePointers.size === 0) detach()
    if ((entry.draggedUp || entry.draggedDown) && activePointers.size === 0) onDragEnd(entry.draggedDown)
  }
  const onDown = (ev: PointerEvent) => {
    if (ev.pointerType !== "touch" && ev.pointerType !== "pen") return
    activePointers.set(ev.pointerId, makeDrag(ev.clientY, ev.target))
    if (!attached) {
      attached = true
      root.ownerDocument.addEventListener("pointermove", onMove, passive)
      root.ownerDocument.addEventListener("pointerup", onUp, opts)
      root.ownerDocument.addEventListener("pointercancel", onUp, opts)
    }
  }
  const onBlur = () => {
    setTouch(null)
    activePointers.clear()
    detach()
  }
  root.addEventListener("touchstart", onTouchStart, passive)
  root.addEventListener("touchmove", onTouchMove, passive)
  root.addEventListener("touchend", onTouchEnd, passive)
  root.addEventListener("touchcancel", onTouchEnd, passive)
  root.addEventListener("pointerdown", onDown, opts)
  root.ownerDocument.defaultView?.addEventListener("blur", onBlur, opts)
}
