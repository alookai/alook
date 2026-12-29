export function attachOnDemandTouchPointerDrag({
  root,
  onDown,
  onMove,
  onUp,
  onBlur,
  signal,
}: {
  root: HTMLElement
  onDown: (ev: PointerEvent) => boolean
  onMove: (ev: PointerEvent) => void
  onUp: (ev: PointerEvent) => boolean
  onBlur: () => void
  signal?: AbortSignal
}): () => void {
  const doc = root.ownerDocument
  const win = doc?.defaultView
  const opts: AddEventListenerOptions | undefined = signal ? { signal } : undefined
  const passive: AddEventListenerOptions = signal ? { passive: true, signal } : { passive: true }
  let attached = false

  const detachDoc = () => {
    if (!attached) return
    attached = false
    doc?.removeEventListener("pointermove", handleMove)
    doc?.removeEventListener("pointerup", handleUp)
    doc?.removeEventListener("pointercancel", handleUp)
  }

  const handleMove = (ev: PointerEvent) => onMove(ev)

  const handleUp = (ev: PointerEvent) => {
    if (onUp(ev)) detachDoc()
  }

  const handleDown = (ev: PointerEvent) => {
    if (ev.pointerType !== "touch" && ev.pointerType !== "pen") return
    if (!onDown(ev)) return
    if (!attached) {
      attached = true
      doc?.addEventListener("pointermove", handleMove, passive)
      doc?.addEventListener("pointerup", handleUp, opts)
      doc?.addEventListener("pointercancel", handleUp, opts)
    }
  }

  const handleBlur = () => {
    onBlur()
    detachDoc()
  }

  root.addEventListener("pointerdown", handleDown, opts)
  win?.addEventListener("blur", handleBlur, opts)

  return () => {
    detachDoc()
    root.removeEventListener("pointerdown", handleDown)
    win?.removeEventListener("blur", handleBlur)
  }
}
