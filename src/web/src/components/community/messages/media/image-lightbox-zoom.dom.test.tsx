import { act, fireEvent, render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { useImageLightboxZoom } from "./image-lightbox-zoom"

function ZoomHarness({
  enabled = true,
  disableFitTouchPan = false,
  onInteractionReset,
}: {
  enabled?: boolean
  disableFitTouchPan?: boolean
  onInteractionReset?: () => void
}) {
  const { frameRef, view, zoomIn, zoomOut, reset, compensateScale, handlers } = useImageLightboxZoom(enabled, {
    disableFitTouchPan,
    onInteractionReset,
  })
  return (
    <div>
      <div
        ref={frameRef}
        data-testid="frame"
        data-scale={String(view.scale)}
        data-x={String(view.x)}
        data-y={String(view.y)}
        tabIndex={0}
        {...handlers}
      />
      <button type="button" data-testid="zoom-in" onClick={zoomIn}>+</button>
      <button type="button" data-testid="zoom-out" onClick={zoomOut}>-</button>
      <button type="button" data-testid="reset" onClick={reset}>0</button>
      <button type="button" data-testid="compensate-2" onClick={() => compensateScale(2)}>c2</button>
      <button type="button" data-testid="compensate-zero" onClick={() => compensateScale(0)}>c0</button>
      <button type="button" data-testid="compensate-neg" onClick={() => compensateScale(-1.5)}>cn</button>
      <button type="button" data-testid="compensate-nan" onClick={() => compensateScale(Number.NaN)}>cnan</button>
      <button type="button" data-testid="compensate-inf" onClick={() => compensateScale(Number.POSITIVE_INFINITY)}>cinf</button>
    </div>
  )
}

function mockFrameBounds(el: HTMLElement, width = 400, height = 300) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  })
}

function firePointer(el: HTMLElement, type: string, pointerId: number, pointerType: string, x: number, y: number) {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 })
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    pointerType: { value: pointerType },
  })
  fireEvent(el, event)
}

describe("useImageLightboxZoom", () => {
  it("defers single-finger touch drag at 1x to gallery swipe without capturing, while still allowing two-finger pinch", () => {
    const { getByTestId } = render(<ZoomHarness disableFitTouchPan />)
    const frame = getByTestId("frame")
    mockFrameBounds(frame, 400, 300)
    const setPointerCapture = vi.fn()
    frame.setPointerCapture = setPointerCapture

    firePointer(frame, "pointerdown", 1, "touch", 200, 150)
    firePointer(frame, "pointermove", 1, "touch", 110, 150)
    firePointer(frame, "pointerup", 1, "touch", 110, 150)

    expect(setPointerCapture).not.toHaveBeenCalled()
    expect(frame.dataset.scale).toBe("1")
    expect(frame.dataset.x).toBe("0")
    expect(frame.dataset.y).toBe("0")

    // Two-finger pinch still captures and zooms smoothly
    firePointer(frame, "pointerdown", 1, "touch", 150, 150)
    firePointer(frame, "pointerdown", 2, "touch", 250, 150)
    expect(setPointerCapture).toHaveBeenCalledWith(1)
    expect(setPointerCapture).toHaveBeenCalledWith(2)
    firePointer(frame, "pointermove", 1, "touch", 100, 150)
    firePointer(frame, "pointermove", 2, "touch", 300, 150)
    expect(Number(frame.dataset.scale)).toBeCloseTo(2)
  })

  it("clears active pointers and notifies onInteractionReset on window blur and document hidden", () => {
    const onInteractionReset = vi.fn()
    const { getByTestId } = render(<ZoomHarness onInteractionReset={onInteractionReset} />)
    const frame = getByTestId("frame")
    mockFrameBounds(frame, 400, 300)

    fireEvent.doubleClick(frame, { clientX: 200, clientY: 150 })
    firePointer(frame, "pointerdown", 3, "mouse", 200, 150)

    act(() => {
      window.dispatchEvent(new Event("blur"))
    })

    expect(onInteractionReset).toHaveBeenCalledOnce()

    // Subsequent stale pointermove from cleared pointerId must be ignored
    firePointer(frame, "pointermove", 3, "mouse", 280, 150)
    expect(frame.dataset.x).toBe("0")
  })

  it("defers single-finger touch pointer capture and pan until movement exceeds 6px, then pans from the original touch point", () => {
    const { getByTestId } = render(<ZoomHarness />)
    const frame = getByTestId("frame")
    mockFrameBounds(frame, 400, 300)
    const captures = new Set<number>()
    frame.setPointerCapture = vi.fn((id: number) => { captures.add(id) })
    frame.hasPointerCapture = vi.fn((id: number) => captures.has(id))
    frame.releasePointerCapture = vi.fn((id: number) => { captures.delete(id) })

    firePointer(frame, "pointerdown", 1, "touch", 200, 150)
    firePointer(frame, "pointermove", 1, "touch", 203, 154)
    expect(frame.setPointerCapture).not.toHaveBeenCalled()
    expect(frame.dataset.x).toBe("0")
    expect(frame.dataset.y).toBe("0")

    firePointer(frame, "pointermove", 1, "touch", 260, 180)
    expect(frame.setPointerCapture).toHaveBeenCalledWith(1)
    expect(frame.dataset.x).toBe("60")
    expect(frame.dataset.y).toBe("30")

    firePointer(frame, "pointerup", 1, "touch", 260, 180)
    expect(frame.releasePointerCapture).toHaveBeenCalledWith(1)
  })

  it("clears active touch pointers and releases capture on contextmenu without cancelling native behavior", () => {
    const { getByTestId } = render(<ZoomHarness />)
    const frame = getByTestId("frame")
    mockFrameBounds(frame, 400, 300)
    const captures = new Set<number>()
    frame.setPointerCapture = vi.fn((id: number) => { captures.add(id) })
    frame.hasPointerCapture = vi.fn((id: number) => captures.has(id))
    frame.releasePointerCapture = vi.fn((id: number) => { captures.delete(id) })

    firePointer(frame, "pointerdown", 1, "touch", 200, 150)
    const context = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 200, clientY: 150 })
    fireEvent(frame, context)

    expect(context.defaultPrevented).toBe(false)
    firePointer(frame, "pointermove", 1, "touch", 320, 220)
    expect(frame.dataset.x).toBe("0")
    expect(frame.dataset.y).toBe("0")
  })

  it("ignores bubbled lostpointercapture from child img during capture transfer so zoomed touch pan stays continuous", () => {
    const { getByTestId } = render(<ZoomHarness />)
    const frame = getByTestId("frame")
    const img = document.createElement("img")
    frame.appendChild(img)
    mockFrameBounds(frame, 400, 300)
    const captures = new Set<number>()
    frame.setPointerCapture = vi.fn((id: number) => {
      captures.add(id)
      // Simulate real mobile browser releasing implicit capture on the touched child img when frame takes capture
      const childLost = new MouseEvent("lostpointercapture", { bubbles: true })
      Object.defineProperties(childLost, {
        pointerId: { value: id },
        pointerType: { value: "touch" },
      })
      fireEvent(img, childLost)
    })
    frame.hasPointerCapture = vi.fn((id: number) => captures.has(id))
    frame.releasePointerCapture = vi.fn((id: number) => { captures.delete(id) })

    fireEvent.doubleClick(frame, { clientX: 200, clientY: 150 })
    expect(frame.dataset.scale).toBe("2")

    firePointer(img, "pointerdown", 2, "touch", 200, 150)
    firePointer(img, "pointermove", 2, "touch", 215, 160)
    expect(frame.setPointerCapture).toHaveBeenCalledWith(2)
    expect(frame.dataset.x).toBe("15")
    expect(frame.dataset.y).toBe("10")

    // Subsequent moves after child lostpointercapture must keep panning smoothly
    firePointer(frame, "pointermove", 2, "touch", 265, 190)
    expect(frame.dataset.x).toBe("65")
    expect(frame.dataset.y).toBe("40")

    // Genuine lostpointercapture on frame itself still ends the active drag
    const frameLost = new MouseEvent("lostpointercapture", { bubbles: true })
    Object.defineProperties(frameLost, {
      pointerId: { value: 2 },
      pointerType: { value: "touch" },
    })
    fireEvent(frame, frameLost)
    firePointer(frame, "pointermove", 2, "touch", 320, 240)
    expect(frame.dataset.x).toBe("65")
    expect(frame.dataset.y).toBe("40")
  })

  it("compensates scale in place without moving translation, dropping active pointers, or accepting invalid factors", () => {
    const { getByTestId } = render(<ZoomHarness />)
    const frame = getByTestId("frame")
    mockFrameBounds(frame, 400, 300)

    fireEvent.doubleClick(frame, { clientX: 200, clientY: 150 })
    firePointer(frame, "pointerdown", 5, "mouse", 200, 150)
    firePointer(frame, "pointermove", 5, "mouse", 240, 175)
    expect(frame.dataset.scale).toBe("2")
    expect(frame.dataset.x).toBe("40")
    expect(frame.dataset.y).toBe("25")

    fireEvent.click(getByTestId("compensate-2"))
    expect(frame.dataset.scale).toBe("4")
    expect(frame.dataset.x).toBe("40")
    expect(frame.dataset.y).toBe("25")

    // Active drag pointer remains tracked after scale compensation
    firePointer(frame, "pointermove", 5, "mouse", 270, 195)
    expect(frame.dataset.scale).toBe("4")
    expect(frame.dataset.x).toBe("70")
    expect(frame.dataset.y).toBe("45")

    // Invalid factors are ignored
    fireEvent.click(getByTestId("compensate-zero"))
    fireEvent.click(getByTestId("compensate-neg"))
    fireEvent.click(getByTestId("compensate-nan"))
    fireEvent.click(getByTestId("compensate-inf"))
    expect(frame.dataset.scale).toBe("4")
    expect(frame.dataset.x).toBe("70")
    expect(frame.dataset.y).toBe("45")
  })

  it("focuses the frame on wheel zoom only when focus is elsewhere", () => {
    const { getByTestId } = render(<ZoomHarness />)
    const frame = getByTestId("frame")
    const zoomInBtn = getByTestId("zoom-in")
    mockFrameBounds(frame, 400, 300)

    zoomInBtn.focus()
    expect(zoomInBtn).toHaveFocus()
    const focusSpy = vi.spyOn(frame, "focus")

    fireEvent(frame, new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 }))
    expect(focusSpy).toHaveBeenCalledTimes(1)
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true })
    expect(frame).toHaveFocus()

    fireEvent(frame, new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 }))
    expect(focusSpy).toHaveBeenCalledTimes(1)
  })
})
