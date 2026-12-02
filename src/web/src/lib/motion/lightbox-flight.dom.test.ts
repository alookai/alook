import { afterEach, describe, expect, it, vi } from "vitest"
import {
  FLIGHT_EASE,
  animateLightboxClose,
  animateLightboxOpen,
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
})
