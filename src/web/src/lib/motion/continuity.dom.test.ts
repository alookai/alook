import { afterEach, describe, expect, it, vi } from "vitest"
import {
  CONTINUITY_EASE,
  REDUCED_FADE_MS,
  animateFlipBetweenRects,
  animateListReflow,
  animateSlideFade,
  continuityDuration,
} from "./continuity"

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
})

describe("continuity motion foundation", () => {
  it("computes responsive phone, desktop, keyboard, and reduced-motion durations", () => {
    mockMatchMedia({ "(max-width: 639px)": true, "(prefers-reduced-motion: reduce)": false })
    expect(continuityDuration(450)).toBe(450)

    mockMatchMedia({ "(max-width: 639px)": false, "(prefers-reduced-motion: reduce)": false })
    expect(continuityDuration(450)).toBe(300)
    expect(continuityDuration(450, 300, true)).toBe(234)

    mockMatchMedia({ "(max-width: 639px)": false, "(prefers-reduced-motion: reduce)": true })
    expect(continuityDuration(450)).toBe(REDUCED_FADE_MS)
  })

  it("animates GPU-only FLIP transforms and cancels in-flight animations on interruption", () => {
    mockMatchMedia({ "(max-width: 639px)": false, "(prefers-reduced-motion: reduce)": false })
    const cancel = vi.fn()
    const animate = vi.fn(() => ({
      cancel,
      addEventListener: vi.fn(),
    }) as unknown as Animation)
    const el = document.createElement("div")
    el.animate = animate

    animateFlipBetweenRects(
      el,
      { top: 100, left: 40, width: 100, height: 50 },
      { top: 0, left: 0, width: 400, height: 200 },
      { phoneMs: 450, desktopMs: 300 },
    )
    expect(animate).toHaveBeenCalledOnce()
    const [keyframes, timing] = animate.mock.calls[0] as unknown as [Keyframe[], KeyframeAnimationOptions]
    expect(keyframes[0]?.transform).toContain("translate3d(-110.00px, 25.00px, 0)")
    expect(keyframes[0]?.transform).toContain("scale(0.2500, 0.2500)")
    expect(keyframes[1]?.transform).toBe("translate3d(0, 0, 0) scale(1, 1)")
    expect(timing).toMatchObject({ duration: 300, easing: CONTINUITY_EASE })

    // Triggering a second transition mid-flight cancels the first cleanly
    animateFlipBetweenRects(
      el,
      { top: 10, left: 10, width: 200, height: 100 },
      { top: 0, left: 0, width: 400, height: 200 },
    )
    expect(cancel).toHaveBeenCalledOnce()
  })

  it("degrades FLIP and slide-fade to 150ms opacity fade under prefers-reduced-motion", () => {
    mockMatchMedia({ "(prefers-reduced-motion: reduce)": true })
    const animate = vi.fn(() => ({ cancel: vi.fn(), addEventListener: vi.fn() }) as unknown as Animation)
    const el = document.createElement("div")
    el.animate = animate

    animateFlipBetweenRects(
      el,
      { top: 100, left: 100, width: 50, height: 50 },
      { top: 0, left: 0, width: 300, height: 300 },
    )
    expect(animate.mock.calls[0]).toEqual([
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: REDUCED_FADE_MS, easing: "ease-out" },
    ])

    animateSlideFade(el, { x: 40 })
    expect(animate.mock.calls[1]).toEqual([
      [{ opacity: 0 }, { opacity: 1 }],
      { duration: REDUCED_FADE_MS, easing: "ease-out" },
    ])
  })

  it("reflows shifted sibling items using translate3d only", () => {
    mockMatchMedia({ "(max-width: 639px)": false, "(prefers-reduced-motion: reduce)": false })
    const animate = vi.fn(() => ({ cancel: vi.fn(), addEventListener: vi.fn() }) as unknown as Animation)
    const item = document.createElement("div")
    item.animate = animate
    item.getBoundingClientRect = () => ({ top: 200, left: 0, width: 240, height: 40 } as DOMRect)

    const prev = new Map<Element, { top: number; left: number; width: number; height: number }>([
      [item, { top: 120, left: 0, width: 240, height: 40 }],
    ])
    const anims = animateListReflow([item], prev)
    expect(anims).toHaveLength(1)
    const [keyframes] = animate.mock.calls[0] as unknown as [Keyframe[]]
    expect(keyframes[0]?.transform).toBe("translate3d(0.00px, -80.00px, 0)")
    expect(keyframes[1]?.transform).toBe("translate3d(0, 0, 0)")
  })
})
