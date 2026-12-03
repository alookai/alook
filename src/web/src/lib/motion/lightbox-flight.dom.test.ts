import { createElement, useRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { useLightboxFlight } from "@/hooks/use-lightbox-flight"
import {
  FLIGHT_EASE,
  animateLightboxClose,
  animateLightboxOpen,
  animateLightboxSlide,
  computeFlightTransform,
  hideLightboxSource,
  restoreLightboxSource,
} from "./lightbox-flight"

function mockMatchMedia(queries: Record<string, boolean>) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: Boolean(queries[query]),
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ""
})

describe("lightbox shared-element flight", () => {
  it("computes exact center-to-center translate3d and scale from source to painted target rect", () => {
    const transform = computeFlightTransform(
      { left: 100, top: 400, width: 200, height: 150 },
      { left: 320, top: 100, width: 800, height: 600 },
    )
    // source center = (200, 475), target center = (720, 400) -> dx = -520, dy = 75, sx = 0.25, sy = 0.25
    expect(transform).toBe("translate3d(-520.00px, 75.00px, 0) scale(0.2500, 0.2500)")
  })

  it("animates open flight from thumbnail rect to identity and close flight back with fill:forwards", () => {
    mockMatchMedia({ "(max-width: 639px)": false, "(prefers-reduced-motion: reduce)": false })
    const cancel = vi.fn()
    const animate = vi.fn(() => ({ cancel, addEventListener: vi.fn() }) as unknown as Animation)
    const stage = document.createElement("div")
    stage.animate = animate

    const source = { left: 100, top: 400, width: 200, height: 150 }
    const target = { left: 320, top: 100, width: 800, height: 600 }

    animateLightboxOpen(stage, source, target)
    expect(animate).toHaveBeenCalledTimes(1)
    expect(animate.mock.calls[0]).toEqual([
      [
        { transform: "translate3d(-520.00px, 75.00px, 0) scale(0.2500, 0.2500)" },
        { transform: "translate3d(0, 0, 0) scale(1, 1)" },
      ],
      { duration: 320, easing: FLIGHT_EASE },
    ])

    animateLightboxClose(stage, source, target)
    expect(cancel).toHaveBeenCalledOnce()
    expect(animate).toHaveBeenCalledTimes(2)
    expect(animate.mock.calls[1]).toEqual([
      [
        { transform: "translate3d(0, 0, 0) scale(1, 1)" },
        { transform: "translate3d(-520.00px, 75.00px, 0) scale(0.2500, 0.2500)" },
      ],
      { duration: 260, easing: FLIGHT_EASE, fill: "forwards" },
    ])
  })

  it("degrades both open and close to 150ms opacity fade under prefers-reduced-motion", () => {
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": true })
    const animate = vi.fn(() => ({ cancel: vi.fn(), addEventListener: vi.fn() }) as unknown as Animation)
    const stage = document.createElement("div")
    stage.animate = animate

    animateLightboxOpen(
      stage,
      { left: 100, top: 400, width: 200, height: 150 },
      { left: 320, top: 100, width: 800, height: 600 },
    )
    expect(animate.mock.calls[0]).toEqual([
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: 150, easing: "ease-out" },
    ])

    animateLightboxClose(stage, null, null)
    expect(animate.mock.calls[1]).toEqual([
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: 150, easing: "ease-out", fill: "forwards" },
    ])
  })

  it("hides and restores the source thumbnail cleanly by data-lightbox-source key", () => {
    const thumb = document.createElement("div")
    thumb.dataset.lightboxSource = "m1:0"
    document.body.appendChild(thumb)

    hideLightboxSource("m1:0")
    expect(thumb.style.opacity).toBe("0")

    restoreLightboxSource("m1:0")
    expect(thumb.style.opacity).toBe("")
  })

  it("slides horizontally for gallery prev/next and degrades cleanly under prefers-reduced-motion", () => {
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": false })
    const animate = vi.fn(() => ({ cancel: vi.fn(), addEventListener: vi.fn() }) as unknown as Animation)
    const stage = document.createElement("div")
    stage.animate = animate

    animateLightboxSlide(stage, 1)
    expect(animate.mock.calls[0]).toEqual([
      [
        { opacity: 0, transform: "translate3d(28px, 0, 0)" },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      { duration: 220, easing: FLIGHT_EASE },
    ])

    animateLightboxSlide(stage, -1)
    expect(animate.mock.calls[1]).toEqual([
      [
        { opacity: 0, transform: "translate3d(-28px, 0, 0)" },
        { opacity: 1, transform: "translate3d(0, 0, 0)" },
      ],
      { duration: 220, easing: FLIGHT_EASE },
    ])

    mockMatchMedia({ "(prefers-reduced-motion: reduce)": true })
    animateLightboxSlide(stage, 1)
    expect(animate.mock.calls[2]).toEqual([
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: 150, easing: "ease-out" },
    ])
  })

  it("keeps the open flight running when naturalDimensions arrive after initial render", () => {
    mockMatchMedia({ "(max-width: 639px)": false, "(prefers-reduced-motion: reduce)": false })
    const cancel = vi.fn()
    const animate = vi.fn(() => ({ cancel, addEventListener: vi.fn() }) as unknown as Animation)

    function Harness({ dims }: { dims?: { width: number; height: number } }) {
      const stageRef = useRef<HTMLDivElement>(null)
      const frameRef = useRef<HTMLDivElement>(null)
      useLightboxFlight({
        stageRef,
        frameRef,
        sourceKey: "m1:0",
        originRect: { left: 100, top: 400, width: 200, height: 150 },
        naturalDimensions: dims,
        maxDimensions: dims,
        hasVisual: true,
        view: { scale: 1, x: 0, y: 0 },
      })
      return createElement(
        "div",
        {
          ref: (el: HTMLDivElement | null) => {
            frameRef.current = el
            if (el) {
              el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
            }
          },
        },
        createElement("div", {
          ref: (el: HTMLDivElement | null) => {
            stageRef.current = el
            if (el) el.animate = animate
          },
        }),
      )
    }

    const view = render(createElement(Harness, { dims: undefined }))
    expect(animate).toHaveBeenCalledTimes(1)
    expect(cancel).not.toHaveBeenCalled()

    // Late full-res dimensions arriving mid-flight must NOT cancel the open animation
    view.rerender(createElement(Harness, { dims: { width: 1600, height: 1200 } }))
    expect(animate).toHaveBeenCalledTimes(1)
    expect(cancel).not.toHaveBeenCalled()

    view.unmount()
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})
