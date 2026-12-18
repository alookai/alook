import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen } from "@/test/react-dom-harness"
import { StepSlide } from "./step-slide"

let reducedMotion = false

beforeEach(() => {
  reducedMotion = false
  vi.stubGlobal("matchMedia", vi.fn((media: string) => ({
    media,
    matches: media.includes("prefers-reduced-motion") ? reducedMotion : false,
    addEventListener() {},
    removeEventListener() {},
  })))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("StepSlide", () => {
  it("keeps natural auto height on initial mount without writing inline style.height", () => {
    render(<StepSlide testId="step-slide" step="first" order={0}><div>Step 1</div></StepSlide>)
    const viewport = screen.getByTestId("step-slide")
    expect(viewport.style.height).toBe("")
  })

  it("animates height on step transition and clears inline height on finish", () => {
    const animations: Array<{ onfinish: (() => void) | null; cancel: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn>; currentTime: number }> = []
    const animate = vi.fn(() => {
      const anim = { onfinish: null as (() => void) | null, cancel: vi.fn(), pause: vi.fn(), currentTime: 0 }
      animations.push(anim)
      return anim
    })
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, writable: true, value: animate })
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1))
    vi.stubGlobal("cancelAnimationFrame", vi.fn())

    const { rerender } = render(<StepSlide testId="step-slide" step="first" order={0}><div>Step 1</div></StepSlide>)
    const viewport = screen.getByTestId("step-slide")
    const content = viewport.firstElementChild as HTMLElement
    vi.spyOn(viewport, "getBoundingClientRect").mockReturnValue({ height: 200 } as DOMRect)
    vi.spyOn(content, "getBoundingClientRect").mockReturnValue({ height: 320 } as DOMRect)

    rerender(<StepSlide testId="step-slide" step="second" order={1}><div>Step 2</div></StepSlide>)
    expect(viewport.style.height).toBe("320px")
    expect(animations.length).toBeGreaterThanOrEqual(1)

    act(() => { animations[0]?.onfinish?.() })
    expect(viewport.style.height).toBe("")
  })
})
