import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, createMatchMediaMock, render, screen } from "@/test/react-dom-harness"
import { StepSlide } from "./step-slide"

let reducedMotion = false

beforeEach(() => {
  reducedMotion = false
  vi.stubGlobal(
    "matchMedia",
    vi.fn(createMatchMediaMock((media) => (media.includes("prefers-reduced-motion") ? reducedMotion : false))),
  )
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

  it("restores focus onto an incoming h3 heading when focus was inside the outgoing step", () => {
    reducedMotion = true
    const { rerender } = render(
      <StepSlide testId="step-slide" step="first" order={0}>
        <div>
          <h3>Step 1</h3>
          <button type="button">Action</button>
        </div>
      </StepSlide>,
    )
    const button = screen.getByRole("button", { name: "Action" })
    act(() => { button.focus() })
    expect(document.activeElement).toBe(button)

    rerender(
      <StepSlide testId="step-slide" step="second" order={1}>
        <div>
          <h3>Step 2</h3>
        </div>
      </StepSlide>,
    )
    const nextHeading = screen.getByRole("heading", { level: 3, name: "Step 2" })
    expect(nextHeading).toHaveAttribute("tabindex", "-1")
    expect(document.activeElement).toBe(nextHeading)
  })
})
