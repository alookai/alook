import { createElement, useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { attachLandingScrollSnap, useLandingScrollSnap } from "./use-landing-scroll-snap"

let y: number
let clock: number
let root: HTMLElement
let reducedMotion: boolean
let dispose: (() => void) | undefined
let mediaChange: (() => void) | undefined
let nextFrame: number
const frames = new Map<number, FrameRequestCallback>()
const scrollTo = vi.fn()

function move(top: number) {
  y = top
  window.dispatchEvent(new Event("scroll"))
}

function addAnchor(top: number, bottom: number) {
  const section = document.createElement("section")
  const heading = document.createElement("h2")
  heading.id = "workspace-heading"
  heading.dataset.landingScrollAnchor = ""
  heading.getBoundingClientRect = () => ({ top: top - y, bottom: bottom - y } as DOMRect)
  heading.getClientRects = () => [{}] as unknown as DOMRectList
  section.append(heading)
  root.append(section)
  return heading
}

function frameAt(time: number) {
  clock = time
  const callbacks = [...frames.values()]
  frames.clear()
  callbacks.forEach(callback => callback(clock))
}

beforeEach(() => {
  vi.useFakeTimers()
  y = 0
  clock = 0
  nextFrame = 1
  reducedMotion = false
  mediaChange = undefined
  frames.clear()
  scrollTo.mockReset().mockImplementation(({ top }: ScrollToOptions) => move(top!))
  vi.stubGlobal("scrollTo", scrollTo)
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextFrame++
    frames.set(id, callback)
    return id
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id))
  vi.spyOn(performance, "now").mockImplementation(() => clock)
  Object.defineProperty(window, "scrollY", { configurable: true, get: () => y })
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 })
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 })
  Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, value: 8000 })
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    get matches() {
      return query.includes("prefers-reduced-motion: reduce") ? reducedMotion : false
    },
    addEventListener: (_event: string, listener: () => void) => { mediaChange = listener },
    removeEventListener: vi.fn(),
  })))
  root = document.createElement("main")
  document.body.append(root)
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  root.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("hero <-> section 2 passive scroll snap", () => {
  it("registers all scroll/wheel/touch listeners as passive and cleans up every listener on unmount", () => {
    addAnchor(1000, 1080)
    const addSpy = vi.spyOn(window, "addEventListener")
    const removeSpy = vi.spyOn(window, "removeEventListener")
    const docAddSpy = vi.spyOn(document, "addEventListener")
    const docRemoveSpy = vi.spyOn(document, "removeEventListener")

    dispose = attachLandingScrollSnap(root)

    const passiveEvents = ["scroll", "scrollend", "wheel", "pointerdown", "touchstart", "touchend", "touchcancel"]
    for (const type of passiveEvents) {
      const call = addSpy.mock.calls.find(([eventType]) => eventType === type)
      expect(call, `expected passive listener for ${type}`).toBeDefined()
      expect(call?.[2]).toEqual({ passive: true })
    }
    expect(addSpy.mock.calls.some(([, , opts]) => typeof opts === "object" && opts?.passive === false)).toBe(false)

    dispose()
    dispose = undefined

    expect(removeSpy.mock.calls).toHaveLength(addSpy.mock.calls.length)
    expect(docRemoveSpy.mock.calls).toHaveLength(docAddSpy.mock.calls.length)
  })

  it("snaps Hero (0) downward to Section 2 on scrollend and on debounce fallback, while tiny jitter returns to 0", () => {
    addAnchor(1000, 1080) // section2Top = 1000 - 88 = 912
    dispose = attachLandingScrollSnap(root)

    move(120)
    window.dispatchEvent(new Event("scrollend"))
    expect(frames.size).toBe(1)
    frameAt(420)
    expect(y).toBe(912)

    // Debounce fallback without scrollend
    y = 0
    window.dispatchEvent(new Event("resize"))
    move(200)
    vi.advanceTimersByTime(140)
    expect(frames.size).toBe(1)
    frameAt(840)
    expect(y).toBe(912)

    // Sub-threshold 8px jitter returns cleanly to Hero
    y = 0
    window.dispatchEvent(new Event("resize"))
    move(8)
    window.dispatchEvent(new Event("scrollend"))
    expect(frames.size).toBe(1)
    frameAt(1260)
    expect(y).toBe(0)
  })

  it("leaves all scrolling at or below Section 2 completely free with zero snapping or layout thrashing", () => {
    const heading = addAnchor(1000, 1080) // section2Top = 912
    const rectSpy = vi.spyOn(heading, "getBoundingClientRect")
    y = 912
    dispose = attachLandingScrollSnap(root)

    move(1332)
    window.dispatchEvent(new Event("scrollend"))
    vi.advanceTimersByTime(500)
    expect(frames.size).toBe(0)
    expect(scrollTo).not.toHaveBeenCalled()
    expect(y).toBe(1332)

    move(2800)
    move(4500)
    window.dispatchEvent(new Event("scrollend"))
    vi.advanceTimersByTime(500)
    expect(frames.size).toBe(0)
    expect(y).toBe(4500)
    // Beyond 2 * innerHeight (1800px), hot-path scroll never re-measures layout
    const callsBeforeDeepScroll = rectSpy.mock.calls.length
    move(5200)
    move(5900)
    expect(rectSpy.mock.calls.length).toBe(callsBeforeDeepScroll)
  })

  it("snaps upward from Section 2 top back to Hero, while guarding upward scroll from deep below", () => {
    addAnchor(1000, 1080) // section2Top = 912
    y = 912
    dispose = attachLandingScrollSnap(root)

    // Upward from Section 2 top -> Hero (0)
    move(760)
    window.dispatchEvent(new Event("scrollend"))
    expect(frames.size).toBe(1)
    frameAt(420)
    expect(y).toBe(0)

    // Upward from deep below stopping inside Section 2 -> stays put (no yank to Hero)
    y = 2200
    window.dispatchEvent(new Event("resize"))
    move(1200)
    move(940)
    window.dispatchEvent(new Event("scrollend"))
    expect(frames.size).toBe(0)
    expect(y).toBe(940)

    // Upward from deep below with slight overshoot above section2Top -> catches cleanly at section2Top
    y = 1500
    window.dispatchEvent(new Event("resize"))
    move(1100)
    move(850)
    window.dispatchEvent(new Event("scrollend"))
    expect(frames.size).toBe(1)
    frameAt(840)
    expect(y).toBe(912)

    // Upward from deep below past halfway into Hero -> snaps cleanly to Hero (0)
    y = 1500
    window.dispatchEvent(new Event("resize"))
    move(400)
    window.dispatchEvent(new Event("scrollend"))
    expect(frames.size).toBe(1)
    frameAt(1260)
    expect(y).toBe(0)
  })

  it("supports mobile touch gestures without pointer-fine gating and defers snap until finger lift", () => {
    addAnchor(964, 1096) // mobile section2Top = 876
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 })
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 })
    dispose = attachLandingScrollSnap(root)

    // Verify it never queries pointer: fine / hover: hover
    expect(window.matchMedia).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)")
    expect(window.matchMedia).not.toHaveBeenCalledWith(expect.stringContaining("pointer: fine"))

    window.dispatchEvent(new Event("touchstart"))
    move(180)
    vi.advanceTimersByTime(300)
    expect(frames.size).toBe(0) // does not fight held finger

    window.dispatchEvent(new Event("touchend"))
    vi.advanceTimersByTime(60)
    expect(frames.size).toBe(1)
    frameAt(420)
    expect(y).toBe(876)
  })

  it("disables snapping under prefers-reduced-motion: reduce and yields immediately on reverse input or Escape", () => {
    addAnchor(1000, 1080) // section2Top = 912
    reducedMotion = true
    dispose = attachLandingScrollSnap(root)

    move(120)
    window.dispatchEvent(new Event("scrollend"))
    vi.advanceTimersByTime(300)
    expect(frames.size).toBe(0)
    expect(y).toBe(120)

    // Re-enable motion and verify cancellation on reverse wheel, pointerdown, Escape, and media change
    reducedMotion = false
    y = 0
    window.dispatchEvent(new Event("resize"))
    move(120)
    window.dispatchEvent(new Event("scrollend"))
    expect(frames.size).toBe(1)

    // Same-direction wheel does not cancel; reverse wheel cancels immediately
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: 20 }))
    expect(frames.size).toBe(1)
    window.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }))
    expect(frames.size).toBe(0)

    // Escape cancels active animation
    y = 0
    window.dispatchEvent(new Event("resize"))
    move(120)
    window.dispatchEvent(new Event("scrollend"))
    expect(frames.size).toBe(1)
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    expect(frames.size).toBe(0)

    // Live reduced-motion toggle cancels active animation
    y = 0
    window.dispatchEvent(new Event("resize"))
    move(120)
    window.dispatchEvent(new Event("scrollend"))
    expect(frames.size).toBe(1)
    reducedMotion = true
    mediaChange?.()
    expect(frames.size).toBe(0)
  })

  it("never pulls the user backward if they scroll past the target mid-animation", () => {
    addAnchor(1000, 1080) // section2Top = 912
    dispose = attachLandingScrollSnap(root)

    move(120)
    window.dispatchEvent(new Event("scrollend"))
    expect(frames.size).toBe(1)

    // User scrolls rapidly past Section 2 before the next animation frame
    y = 1400
    frameAt(100)
    expect(frames.size).toBe(0)
    expect(y).toBe(1400)
  })

  it("defers useLandingScrollSnap attachment past initial mount effect so window.scrollY is not read synchronously during hydration", () => {
    const scrollYSpy = vi.fn(() => y)
    Object.defineProperty(window, "scrollY", { configurable: true, get: scrollYSpy })
    function Harness() {
      const ref = useRef<HTMLElement>(null)
      useLandingScrollSnap(ref)
      return createElement("main", { ref })
    }
    const view = render(createElement(Harness))
    expect(scrollYSpy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(0)
    expect(scrollYSpy).toHaveBeenCalled()
    view.unmount()
  })
})
