import { act, render, screen } from "@/test/react-dom-harness"
import { afterEach, describe, expect, it, vi } from "vitest"
import { LandingInteractiveDemo } from "./landing-interactive-demo"

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  window.history.replaceState(null, "", window.location.pathname)
})

function installIntersectionObserver() {
  let callback: IntersectionObserverCallback | null = null
  const disconnect = vi.fn()
  const observe = vi.fn()
  class MockIntersectionObserver {
    constructor(cb: IntersectionObserverCallback) {
      callback = cb
    }
    observe = observe
    disconnect = disconnect
    unobserve = vi.fn()
    takeRecords = () => []
    root = null
    rootMargin = ""
    thresholds = []
  }
  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver)
  return {
    observe,
    disconnect,
    intersect(isIntersecting: boolean) {
      callback?.([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver)
    },
  }
}

describe("background workspace loading", () => {
  it("waits for both hero readiness and viewport proximity before mounting /demo, then validates frame readiness", () => {
    const io = installIntersectionObserver()
    const view = render(<LandingInteractiveDemo heroReady={false} />)
    expect(screen.getByRole("heading", { name: /Imagine your team and friends here/ })).toHaveAttribute("id", "workspace-heading")
    expect(screen.queryByTitle("Alook workspace")).toBeNull()
    expect(screen.getByRole("status")).toHaveAttribute("aria-label", "Loading Alook workspace")
    expect(document.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(10)
    expect(io.observe).toHaveBeenCalledTimes(1)

    view.rerender(<LandingInteractiveDemo heroReady />)
    expect(screen.queryByTitle("Alook workspace")).toBeNull()

    act(() => io.intersect(true))
    const frame = screen.getByTitle("Alook workspace") as HTMLIFrameElement
    expect(frame).toHaveAttribute("src", "/demo")
    expect(io.disconnect).toHaveBeenCalled()
    expect(screen.getByRole("status")).toBeVisible()
    act(() => window.dispatchEvent(new MessageEvent("message", { origin: window.location.origin, source: window, data: { type: "alook-demo-ready" } })))
    expect(screen.getByRole("status")).toBeVisible()
    act(() => window.dispatchEvent(new MessageEvent("message", { origin: "https://unrelated.example", source: frame.contentWindow, data: { type: "alook-demo-ready" } })))
    expect(screen.getByRole("status")).toBeVisible()
    act(() => window.dispatchEvent(new MessageEvent("message", { origin: window.location.origin, source: frame.contentWindow, data: { type: "alook-demo-ready" } })))
    expect(screen.queryByRole("status")).toBeNull()
    expect(frame).toHaveAttribute("aria-hidden", "false")
  })

  it("mounts /demo immediately on #workspace hash navigation once hero is ready", () => {
    installIntersectionObserver()
    render(<LandingInteractiveDemo heroReady />)
    expect(screen.queryByTitle("Alook workspace")).toBeNull()
    act(() => {
      window.location.hash = "#workspace-heading"
      window.dispatchEvent(new HashChangeEvent("hashchange"))
    })
    expect(screen.getByTitle("Alook workspace")).toHaveAttribute("src", "/demo")
  })

  it("removes listeners and disconnects observer when unmounted", () => {
    const io = installIntersectionObserver()
    const remove = vi.spyOn(window, "removeEventListener")
    const view = render(<LandingInteractiveDemo heroReady={false} />)
    view.unmount()
    expect(remove).toHaveBeenCalledWith("message", expect.any(Function))
    expect(io.disconnect).toHaveBeenCalled()
  })

  it("falls back to mounting immediately when IntersectionObserver is unavailable", () => {
    vi.stubGlobal("IntersectionObserver", undefined)
    render(<LandingInteractiveDemo heroReady />)
    expect(screen.getByTitle("Alook workspace")).toHaveAttribute("src", "/demo")
  })
})
