import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  act,
  mockElementGeometry,
  render,
  renderHook,
  screen,
} from "@/test/react-dom-harness"
import {
  resolveAuditPreviewPlacement,
  useProfileSecondaryPosition,
} from "./profile-secondary-position"

type PositionState = ReturnType<typeof useProfileSecondaryPosition>

const animationFrames = new Map<number, FrameRequestCallback>()
const resizeObservers: TestResizeObserver[] = []
let nextAnimationFrame = 1

class TestResizeObserver {
  readonly observe = vi.fn()
  readonly unobserve = vi.fn()
  readonly disconnect = vi.fn()

  constructor(readonly callback: ResizeObserverCallback) {
    resizeObservers.push(this)
  }
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width })
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height })
}

function PositionHarness({
  onRender,
  enabled = true,
  previewId = "preview",
  x = 0,
  y = 0,
}: {
  onRender: (state: PositionState) => void
  enabled?: boolean
  previewId?: string
  x?: number
  y?: number
}) {
  const state = useProfileSecondaryPosition(enabled, previewId, x, y)
  onRender(state)
  return createElement(
    "div",
    { ref: state.popoverRef, "data-testid": "popover" },
    createElement("div", { ref: state.cardRef, "data-testid": "card" }),
    createElement("div", { ref: state.previewRef, "data-testid": "preview" }),
  )
}

beforeEach(() => {
  animationFrames.clear()
  resizeObservers.length = 0
  nextAnimationFrame = 1
  setViewport(1000, 800)
  vi.stubGlobal("requestAnimationFrame", vi.fn((callback: FrameRequestCallback) => {
    const frame = nextAnimationFrame++
    animationFrames.set(frame, callback)
    return frame
  }))
  vi.stubGlobal("cancelAnimationFrame", vi.fn((frame: number) => {
    animationFrames.delete(frame)
  }))
  vi.stubGlobal("ResizeObserver", TestResizeObserver)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("resolveAuditPreviewPlacement", () => {
  it("uses the safe rectangle origin when a system edge removes otherwise available room", () => {
    expect(resolveAuditPreviewPlacement({
      card: { top: 100, bottom: 300, left: 50, right: 350, width: 300, height: 200 },
      preview: { width: 200, height: 100 },
      viewportLeft: 50, viewportTop: 80, viewportWidth: 500, viewportHeight: 500,
    })).toBe("bottom")
  })

  it("uses the side with the most room when no placement fits", () => {
    expect(resolveAuditPreviewPlacement({
      card: {
        top: 20,
        right: 550,
        bottom: 100,
        left: 50,
        width: 500,
        height: 80,
      },
      preview: { width: 1000, height: 1000 },
      viewportWidth: 600,
      viewportHeight: 500,
    })).toBe("bottom")
  })

  it("defaults to the right if no room ranking is available", () => {
    const entries = vi.spyOn(Object, "entries").mockReturnValueOnce([])
    const placement = resolveAuditPreviewPlacement({
      card: { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 },
      preview: { width: 1000, height: 1000 },
      viewportWidth: 100,
      viewportHeight: 100,
    })
    entries.mockRestore()

    expect(placement).toBe("right")
  })
})

describe("useProfileSecondaryPosition", () => {
  it("stays unready when enabled before its refs exist", () => {
    const rendered = renderHook(() => useProfileSecondaryPosition(true, "preview", 12, 24))

    expect(rendered.result.current.ready).toBe(false)
    expect(rendered.result.current.position).toBeNull()
    expect(rendered.result.current.cardRef.current).toBeNull()
    expect(rendered.result.current.previewRef.current).toBeNull()
    expect(resizeObservers).toHaveLength(1)
    expect(resizeObservers[0]?.observe).not.toHaveBeenCalled()

    act(() => {
      animationFrames.get(1)?.(0)
    })
    expect(rendered.result.current.position).toBeNull()

    rendered.unmount()
    expect(resizeObservers[0]?.disconnect).toHaveBeenCalledOnce()
    expect(cancelAnimationFrame).toHaveBeenCalledWith(1)
  })

  it("clears a prior measurement when disabled and works without ResizeObserver", () => {
    vi.stubGlobal("ResizeObserver", undefined)
    const rendered = renderHook(
      ({ enabled, previewId }) => useProfileSecondaryPosition(enabled, previewId, 0, 0),
      { initialProps: { enabled: true, previewId: "preview" as string | undefined } },
    )

    expect(animationFrames).toHaveLength(1)
    rendered.rerender({ enabled: false, previewId: "preview" })
    expect(rendered.result.current.ready).toBe(false)
    expect(rendered.result.current.position).toBeNull()

    rendered.rerender({ enabled: true, previewId: undefined })
    expect(rendered.result.current.ready).toBe(false)
    expect(rendered.result.current.position).toBeNull()
  })

  it("measures every placement and reuses an identical observed position", () => {
    let latest: PositionState | undefined
    const rendered = render(createElement(PositionHarness, {
      onRender: (state) => {
        latest = state
      },
    }))
    const popover = screen.getByTestId("popover")
    const card = screen.getByTestId("card")
    const preview = screen.getByTestId("preview")
    const observer = resizeObservers[0]!

    expect(observer.observe).toHaveBeenNthCalledWith(1, card)
    expect(observer.observe).toHaveBeenNthCalledWith(2, preview)

    mockElementGeometry(card, { left: 100, top: 100, offsetWidth: 200, offsetHeight: 300 })
    mockElementGeometry(preview, { offsetWidth: 100, offsetHeight: 80 })
    act(() => window.dispatchEvent(new Event("resize")))
    expect(latest?.position).toEqual({
      measurementKey: "preview:0:0",
      placement: "right",
      left: 208,
      top: 0,
      height: 300,
    })

    const stablePosition = latest?.position
    act(() => observer.callback([], observer as unknown as ResizeObserver))
    expect(latest?.position).toBe(stablePosition)

    mockElementGeometry(card, { left: 700, top: 100, offsetWidth: 200, offsetHeight: 300 })
    act(() => popover.dispatchEvent(new Event("animationend")))
    expect(latest?.position).toMatchObject({ placement: "left", left: -108, top: 0 })

    mockElementGeometry(card, { left: 100, top: 300, offsetWidth: 200, offsetHeight: 200 })
    mockElementGeometry(preview, { offsetWidth: 800, offsetHeight: 100 })
    act(() => popover.dispatchEvent(new Event("animationcancel")))
    expect(latest?.position).toMatchObject({ placement: "top", left: -92, top: -108 })

    mockElementGeometry(card, { left: 100, top: 50, offsetWidth: 200, offsetHeight: 200 })
    act(() => window.dispatchEvent(new Event("scroll")))
    expect(latest?.position).toMatchObject({ placement: "bottom", left: -92, top: 208 })

    rendered.unmount()
    expect(observer.disconnect).toHaveBeenCalledOnce()
  })

  it("keeps unclamped offsets when the preview is larger than its viewport", () => {
    let latest: PositionState | undefined
    render(createElement(PositionHarness, { onRender: (state) => { latest = state } }))
    const card = screen.getByTestId("card")
    const preview = screen.getByTestId("preview")

    mockElementGeometry(card, { left: 400, top: 20, offsetWidth: 500, offsetHeight: 100 })
    mockElementGeometry(preview, { offsetWidth: 1200, offsetHeight: 900 })
    act(() => window.dispatchEvent(new Event("resize")))

    expect(latest?.position).toMatchObject({
      placement: "bottom",
      left: -700,
      top: 108,
    })

    mockElementGeometry(card, { left: 20, top: 20, offsetWidth: 100, offsetHeight: 100 })
    act(() => window.dispatchEvent(new Event("resize")))
    expect(latest?.position).toMatchObject({
      placement: "right",
      left: 108,
      top: 0,
    })
  })

  it("measures resting card coordinates from untransformed popoverRef while cardRef has a WAAPI morph transform", () => {
    let latest: PositionState | undefined
    render(createElement(PositionHarness, {
      onRender: (state) => {
        latest = state
      },
    }))
    const popover = screen.getByTestId("popover")
    const card = screen.getByTestId("card")
    const preview = screen.getByTestId("preview")

    // Popover rests near the bottom-left above UserBar (bottom = 736 inside 800px viewport, 64px clearance).
    mockElementGeometry(popover, { left: 16, top: 436, width: 320, height: 300, offsetWidth: 320, offsetHeight: 300 })
    // Frame 1 of origin-bottom-left WAAPI scale(0.8, 0.64) + translateY(22px) shifts card's visual rect downward
    // to top = 566 (566 + 300 = 866 > 792), which previously clamped top to -74px.
    mockElementGeometry(card, { left: 16, top: 566, width: 256, height: 192, offsetWidth: 320, offsetHeight: 300 })
    mockElementGeometry(preview, { offsetWidth: 320, offsetHeight: 160 })

    act(() => {
      animationFrames.get(1)?.(0)
    })

    expect(latest?.position).toEqual({
      measurementKey: "preview:0:0",
      placement: "right",
      left: 328,
      top: 0,
      height: 300,
    })

    // Non-zero offsetLeft/offsetTop inside popoverRef are added to both resting coordinates and companion dock offsets.
    Object.defineProperty(card, "offsetLeft", { configurable: true, value: 4 })
    Object.defineProperty(card, "offsetTop", { configurable: true, value: 12 })
    act(() => window.dispatchEvent(new Event("resize")))
    expect(latest?.position).toEqual({
      measurementKey: "preview:0:0",
      placement: "right",
      left: 332,
      top: 12,
      height: 300,
    })
  })

  it("re-syncs on WAAPI animation finish/cancel and transitionend when falling back to cardRef bounds", async () => {
    let latest: PositionState | undefined
    function CardOnlyHarness({ onRender }: { onRender: (state: PositionState) => void }) {
      const state = useProfileSecondaryPosition(true, "preview", 0, 0)
      onRender(state)
      return createElement(
        "div",
        null,
        createElement("div", { ref: state.cardRef, "data-testid": "card" }),
        createElement("div", { ref: state.previewRef, "data-testid": "preview" }),
      )
    }

    const rendered = render(createElement(CardOnlyHarness, {
      onRender: (state) => {
        latest = state
      },
    }))
    const card = screen.getByTestId("card")
    const preview = screen.getByTestId("preview")

    let finishAnimation!: () => void
    const finished = new Promise<Animation>((resolve) => {
      finishAnimation = () => resolve({} as Animation)
    })
    const listeners = new Map<string, EventListener>()
    const fakeAnimation = {
      finished,
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        listeners.set(type, listener)
      }),
      removeEventListener: vi.fn(),
    } as unknown as Animation
    Object.defineProperty(card, "getAnimations", {
      configurable: true,
      value: vi.fn(() => [fakeAnimation]),
    })

    // Without popoverRef, fallback reads card's transformed rect on frame 1 (clamped negative).
    mockElementGeometry(card, { left: 16, top: 566, offsetWidth: 320, offsetHeight: 300 })
    mockElementGeometry(preview, { offsetWidth: 320, offsetHeight: 160 })
    act(() => {
      animationFrames.get(1)?.(0)
    })
    expect(latest?.position).toMatchObject({ placement: "right", left: 328, top: -74, height: 300 })

    // Re-running update while the same animation is active does not double-subscribe.
    act(() => window.dispatchEvent(new Event("resize")))
    expect(fakeAnimation.addEventListener).toHaveBeenCalledTimes(2)

    // Once WAAPI finishes, card settles at resting top = 436 and companion re-syncs to top = 0.
    mockElementGeometry(card, { left: 16, top: 436, offsetWidth: 320, offsetHeight: 300 })
    await act(async () => {
      listeners.get("finish")?.(new Event("finish"))
      finishAnimation()
      await finished
    })
    expect(latest?.position).toMatchObject({ placement: "right", left: 328, top: 0, height: 300 })

    // CSS transitionend on card also triggers a re-sync.
    mockElementGeometry(card, { left: 680, top: 100, offsetWidth: 320, offsetHeight: 300 })
    act(() => {
      card.dispatchEvent(new Event("transitionend"))
    })
    expect(latest?.position).toMatchObject({ placement: "left", left: -328, top: 0, height: 300 })

    rendered.unmount()
    expect(fakeAnimation.removeEventListener).toHaveBeenCalledWith("finish", expect.any(Function))
    expect(fakeAnimation.removeEventListener).toHaveBeenCalledWith("cancel", expect.any(Function))
  })

  it("attaches ResizeObserver lazily when portal refs mount after the initial layout effect and resyncs height", () => {
    const rendered = renderHook(() => useProfileSecondaryPosition(true, "bot-portal", 12, 24))
    expect(resizeObservers).toHaveLength(1)
    expect(resizeObservers[0]?.observe).not.toHaveBeenCalled()

    const card = document.createElement("div")
    const preview = document.createElement("div")
    mockElementGeometry(card, { left: 100, top: 100, offsetWidth: 300, offsetHeight: 240 })
    mockElementGeometry(preview, { offsetWidth: 300, offsetHeight: 160 })
    rendered.result.current.cardRef.current = card
    rendered.result.current.previewRef.current = preview

    act(() => {
      animationFrames.get(1)?.(0)
    })
    expect(resizeObservers[0]?.observe).toHaveBeenCalledWith(card)
    expect(resizeObservers[0]?.observe).toHaveBeenCalledWith(preview)
    expect(rendered.result.current.position).toMatchObject({ height: 240 })

    // Card later grows by 52px when async relationship/message input resolves.
    mockElementGeometry(card, { left: 100, top: 100, offsetWidth: 300, offsetHeight: 292 })
    act(() => {
      resizeObservers[0]?.callback([], resizeObservers[0] as unknown as ResizeObserver)
    })
    expect(rendered.result.current.position).toMatchObject({ height: 292 })
    expect(resizeObservers[0]?.observe).toHaveBeenCalledTimes(2)
    rendered.unmount()
  })
})
