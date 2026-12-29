import { useRef } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useSlideKeyboardNav, useSlideStageScale } from "./use-slides-stage"

function StageHarness({
  showGrid = false,
  onNext = vi.fn(),
  onPrev = vi.fn(),
  onToggleGrid = vi.fn(),
  onCloseGrid = vi.fn(),
}: {
  showGrid?: boolean
  onNext?: () => void
  onPrev?: () => void
  onToggleGrid?: () => void
  onCloseGrid?: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const scale = useSlideStageScale(ref, 960, 540)
  useSlideKeyboardNav({ enabled: true, showGrid, onNext, onPrev, onToggleGrid, onCloseGrid })
  return (
    <div ref={ref} data-testid="viewport" data-scale={scale.toFixed(2)}>
      <button type="button">Action</button>
      <input aria-label="Field" />
      <select aria-label="ThemeSelect"><option value="a">A</option></select>
      <div data-slot="popover-content"><button type="button">PopoverItem</button></div>
    </div>
  )
}

describe("use-slides-stage", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("scales up above 1 on large viewports, floors at 0.2, and reacts to ResizeObserver", () => {
    let roCallback: (() => void) | null = null
    let rect = { width: 480, height: 300 }
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: () => void) { roCallback = cb }
      observe() {}
      disconnect() {}
    })
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      ...rect, top: 0, left: 0, right: rect.width, bottom: rect.height, x: 0, y: 0, toJSON: () => ({}),
    }))

    render(<StageHarness />)
    expect(screen.getByTestId("viewport").getAttribute("data-scale")).toBe("0.50")

    rect = { width: 50, height: 50 }
    act(() => { roCallback?.() })
    expect(screen.getByTestId("viewport").getAttribute("data-scale")).toBe("0.20")

    rect = { width: 1440, height: 900 }
    act(() => { roCallback?.() })
    expect(screen.getByTestId("viewport").getAttribute("data-scale")).toBe("1.50")

    rect = { width: 1920, height: 1080 }
    act(() => { roCallback?.() })
    expect(screen.getByTestId("viewport").getAttribute("data-scale")).toBe("2.00")
  })

  it("handles slide navigation keys without hijacking inputs, buttons on Space, or Cmd/Ctrl shortcuts (B5)", () => {
    const onNext = vi.fn()
    const onPrev = vi.fn()
    const onToggleGrid = vi.fn()
    const onCloseGrid = vi.fn()

    render(<StageHarness showGrid onNext={onNext} onPrev={onPrev} onToggleGrid={onToggleGrid} onCloseGrid={onCloseGrid} />)

    fireEvent.keyDown(window, { key: "ArrowRight" })
    fireEvent.keyDown(window, { key: " " })
    fireEvent.keyDown(window, { key: "ArrowLeft" })
    fireEvent.keyDown(window, { key: "g" })
    fireEvent.keyDown(window, { key: "Escape" })
    expect(onNext).toHaveBeenCalledTimes(2)
    expect(onPrev).toHaveBeenCalledTimes(1)
    expect(onToggleGrid).toHaveBeenCalledTimes(1)
    expect(onCloseGrid).toHaveBeenCalledTimes(1)

    // B5 & P2-3 regressions: Space on <button>, keys in <input>/<select>/popover, and Cmd/Ctrl+G must NOT hijack
    const btn = screen.getByRole("button", { name: "Action" })
    const input = screen.getByLabelText("Field")
    const sel = screen.getByLabelText("ThemeSelect")
    const popBtn = screen.getByRole("button", { name: "PopoverItem" })
    fireEvent.keyDown(btn, { key: " " })
    fireEvent.keyDown(input, { key: "ArrowRight" })
    fireEvent.keyDown(sel, { key: "ArrowRight" })
    fireEvent.keyDown(popBtn, { key: "ArrowRight" })
    fireEvent.keyDown(popBtn, { key: "g" })
    fireEvent.keyDown(window, { key: "g", metaKey: true })
    fireEvent.keyDown(window, { key: "g", ctrlKey: true })
    fireEvent.keyDown(window, { key: "ArrowRight", keyCode: 229 })
    fireEvent.keyDown(window, { key: "Escape", keyCode: 229 })
    expect(onNext).toHaveBeenCalledTimes(2)
    expect(onToggleGrid).toHaveBeenCalledTimes(1)
    expect(onCloseGrid).toHaveBeenCalledTimes(1)
  })
})
