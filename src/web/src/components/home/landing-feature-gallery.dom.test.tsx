import { aroundEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { LandingFeatureGallery } from "./landing-feature-gallery"
import styles from "./landing-feature-gallery.module.css"
const { duration } = vi.hoisted(() => ({ duration: vi.fn(() => 1000) }))
vi.mock("./landing-shell-motion-timeline", () => ({ sceneDurationMs: duration }))

vi.mock("./landing-feature-scene", () => ({ default: ({ feature }: { feature: string }) => <div data-testid="active-feature">{feature}</div> }))
vi.mock("@/lib/analytics", () => ({ trackLandingCtaClicked: vi.fn() }))
let intersect: IntersectionObserverCallback
let observedTarget: Element
let intersectNear: IntersectionObserverCallback | undefined
let observedNearTarget: Element | undefined
let reduced = false
const disconnect = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  reduced = false
  intersectNear = undefined
  observedNearTarget = undefined
  disconnect.mockClear()
  duration.mockReturnValue(1000)
  vi.stubGlobal("IntersectionObserver", class {
    private isNear: boolean
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.isNear = Boolean(options?.rootMargin)
      if (this.isNear) intersectNear = callback
      else intersect = callback
    }
    observe(target: Element) {
      if (this.isNear) observedNearTarget = target
      else observedTarget = target
    }
    disconnect = disconnect
  })
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal("matchMedia", vi.fn((media: string) => ({ media, matches: reduced, addEventListener() {}, removeEventListener() {} })))
})
aroundEach(async run => {
  const visibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
  try { await run() }
  finally {
    try { await vi.dynamicImportSettled() }
    finally {
      try {
        if (visibility) Object.defineProperty(document, "visibilityState", visibility)
        else Reflect.deleteProperty(document, "visibilityState")
      } finally {
        try { vi.useRealTimers() }
        finally { vi.unstubAllGlobals() }
      }
    }
  }
})

async function show(visible = true) {
  await act(async () => { intersect([{ target: observedTarget, time: performance.now(), isIntersecting: visible, intersectionRatio: visible ? 1 : 0 } as IntersectionObserverEntry], {} as IntersectionObserver) })
}
async function advance(time = 30000) { await act(async () => { vi.advanceTimersByTime(time) }) }

describe("feature gallery", () => {
  it.each([1, 0.3])("loads Remote control when the last queued record enters view at ratio%s", async ratio => {
    render(<LandingFeatureGallery isLoggedIn={false} />)
    fireEvent.click(screen.getByRole("tab", { name: "Remote control" }))
    await act(async () => {
      intersect([
        { target: observedTarget, time: 1, isIntersecting: false, intersectionRatio: 0 },
        { target: observedTarget, time: 2, isIntersecting: true, intersectionRatio: ratio },
      ] as IntersectionObserverEntry[], {} as IntersectionObserver)
    })
    expect(screen.getByTestId("active-feature")).toHaveTextContent("reach")
  })

  it.each([
    { state: "leaves view", isIntersecting: false, intersectionRatio: 0 },
    { state: "falls below the threshold", isIntersecting: true, intersectionRatio: 0.29 },
  ])("retains the scene and defers changes when the last queued record $state", async ({ isIntersecting, intersectionRatio }) => {
    render(<LandingFeatureGallery isLoggedIn={false} />)
    await show()
    await act(async () => {
      intersect([
        { target: observedTarget, time: 1, isIntersecting: true, intersectionRatio: 1 },
        { target: observedTarget, time: 2, isIntersecting, intersectionRatio },
      ] as IntersectionObserverEntry[], {} as IntersectionObserver)
    })
    await advance()
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Collaboration")
    expect(screen.getByTestId("active-feature")).toHaveTextContent("product")
    fireEvent.click(screen.getByRole("tab", { name: "Remote control" }))
    expect(screen.queryByTestId("active-feature")).toBeNull()
    await show()
    expect(screen.getByTestId("active-feature")).toHaveTextContent("reach")
  })

  it("loads only after entering view and keeps the selected layout offscreen", async () => {
    const view = render(<LandingFeatureGallery isLoggedIn={false} />)
    expect(screen.queryByTestId("active-feature")).toBeNull()
    await show()
    expect(screen.getByTestId("active-feature")).toHaveTextContent("product")
    fireEvent.click(screen.getByRole("tab", { name: "Agent identity" }))
    expect(screen.getAllByTestId("active-feature")).toHaveLength(1)
    expect(screen.getByTestId("active-feature")).toHaveTextContent("identity")
    await show(false)
    expect(screen.getByTestId("active-feature")).toHaveTextContent("identity")
    view.unmount()
    expect(disconnect).toHaveBeenCalled()
  })

  it.each([{ cycleMs: 1000, minimumMs: 15000 }, { cycleMs: 20000, minimumMs: 20000 }])("rotates after the scene cycle, pauses on hover, and stops after manual selection: $cycleMs", async ({ cycleMs, minimumMs }) => {
    duration.mockReturnValue(cycleMs)
    render(<LandingFeatureGallery isLoggedIn={false} />)
    await show()
    await advance(minimumMs - 1)
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Collaboration")
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    await act(async () => { vi.runOnlyPendingTimers() })
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Free and local")
    fireEvent.mouseEnter(screen.getByRole("region"))
    await advance()
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Free and local")
    fireEvent.mouseLeave(screen.getByRole("region"))
    fireEvent.click(screen.getByRole("tab", { name: "Remote control" }))
    await advance()
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Remote control")
    expect(screen.queryByRole("button", { name: /feature rotation/ })).toBeNull()
  })

  it.each([false, true])("supports arrow keys with a feature title and CTA for signed-in=%s", async isLoggedIn => {
    render(<LandingFeatureGallery isLoggedIn={isLoggedIn} />)
    await show()
    const sectionHeading = screen.getByRole("heading", { level: 2 })
    expect(sectionHeading).toHaveTextContent("Built to be agent\u2011native")
    expect(sectionHeading.textContent?.trim().endsWith(".")).toBe(false)
    expect(screen.getByText("Features")).toBeVisible()
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Chat with shared agents")
    expect(screen.getByRole("link", { name: "Share your agent" })).toHaveAttribute("href", isLoggedIn ? "/c/me" : "/sign-in")
    const tab = screen.getByRole("tab", { name: "Collaboration" })
    act(() => tab.focus())
    fireEvent.keyDown(tab, { key: "End" })
    await advance(50)
    expect(screen.getByRole("tab", { name: "Slack & Telegram" })).toHaveFocus()
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Reach your agent from any chat")
    expect(screen.getByRole("link", { name: "Connect a chat app" })).toHaveAttribute("href", isLoggedIn ? "/c/me" : "/sign-in")
    fireEvent.keyDown(screen.getByRole("tab", { name: "Slack & Telegram" }), { key: "ArrowRight" })
    await advance(50)
    expect(tab).toHaveFocus()
    await advance()
    expect(tab).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Chat with shared agents")
    expect(screen.getByRole("link", { name: "Share your agent" })).toHaveAttribute("href", isLoggedIn ? "/c/me" : "/sign-in")
    fireEvent.click(screen.getByRole("tab", { name: "Free and local" }))
    expect(screen.getByRole("link", { name: /All 9 agents/ })).toHaveAttribute("href", "/agents")
  })

  it("pauses in a hidden document and clears timers on unmount", async () => {
    const view = render(<LandingFeatureGallery isLoggedIn={false} />)
    await show()
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    fireEvent(document, new Event("visibilitychange"))
    await advance()
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Collaboration")
    expect(screen.getByTestId("active-feature")).toHaveTextContent("product")
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })
    fireEvent(document, new Event("visibilitychange"))
    await act(async () => {})
    await advance()
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Free and local")
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not rotate for reduced motion or while hidden", async () => {
    reduced = true
    render(<LandingFeatureGallery isLoggedIn={false} />)
    await show()
    await advance()
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Collaboration")
    expect(screen.queryByRole("button", { name: "Pause feature rotation" })).toBeNull()
    await show(false)
    await advance()
    expect(screen.getByTestId("active-feature")).toHaveTextContent("product")
  })

  it("defers the sliding TabsIndicator until near viewport or user interaction and renders updated Tier 1 descriptions", async () => {
    const { container } = render(<LandingFeatureGallery isLoggedIn={false} />)
    expect(container.querySelector('[data-slot="tabs-indicator"]')).toBeNull()
    expect(screen.getByText("Bring teammates and their agents into one chat, so everyone works together.")).toBeInTheDocument()

    await act(async () => {
      intersectNear?.([{ target: observedNearTarget!, time: performance.now(), isIntersecting: true, intersectionRatio: 0.01 } as IntersectionObserverEntry], {} as IntersectionObserver)
    })
    expect(container.querySelector('[data-slot="tabs-indicator"]')).not.toBeNull()

    fireEvent.click(screen.getByRole("tab", { name: "Free and local" }))
    expect(screen.getByText("Free for everyone, no extra token fees, and private details stay on your device.")).toBeInTheDocument()
  })

  it("exposes all 8 Tier 1 feature tabs including Automation, Schedules, and Slack & Telegram with agent-first copy", async () => {
    render(<LandingFeatureGallery isLoggedIn={false} />)
    await show()
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Collaboration",
      "Free and local",
      "Remote control",
      "Agent identity",
      "Memory",
      "Automation",
      "Schedules",
      "Slack & Telegram",
    ])

    fireEvent.click(screen.getByRole("tab", { name: "Automation" }))
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Agents jump in when things happen")
    expect(screen.getByText("Just ask your agent to watch GitHub, Linear, Stripe, or Sentry for you.")).toBeInTheDocument()
    expect(screen.getByTestId("active-feature")).toHaveTextContent("automation")

    fireEvent.click(screen.getByRole("tab", { name: "Schedules" }))
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Wake up to finished work")
    expect(screen.getByText("Ask your agent for daily check-ins or overnight tasks, and get results on time.")).toBeInTheDocument()
    expect(screen.getByTestId("active-feature")).toHaveTextContent("schedules")

    fireEvent.click(screen.getByRole("tab", { name: "Slack & Telegram" }))
    expect(screen.getByRole("heading", { level: 3 })).toHaveTextContent("Reach your agent from any chat")
    expect(screen.getByText("Message your Alook agent from Slack, Telegram, Feishu, or WeChat whenever you're away.")).toBeInTheDocument()
    expect(screen.getByTestId("active-feature")).toHaveTextContent("chat-apps")
  })

  it("renders clipped poster frame before the live scene mounts", () => {
    const { container } = render(<LandingFeatureGallery isLoggedIn={false} />)
    const poster = container.querySelector(`.${styles.poster}`)
    expect(poster).not.toBeNull()
    expect(poster?.querySelectorAll("img")).toHaveLength(2)
  })

  it("suppresses post-drag tab clicks and cleans up tray drag on pointercancel or direct lostpointercapture", () => {
    render(<LandingFeatureGallery isLoggedIn={false} />)
    const tabList = screen.getByRole("tablist", { name: "Features" })
    const scroller = tabList.parentElement!
    const secondTab = screen.getByRole("tab", { name: "Free and local" })
    Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 800 })
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 300 })
    scroller.scrollLeft = 100
    scroller.setPointerCapture = vi.fn()
    scroller.releasePointerCapture = vi.fn()
    scroller.hasPointerCapture = vi.fn(() => true)

    // 1. Mouse drag + pointerup suppresses the trailing click on a tab.
    fireEvent.pointerDown(scroller, { pointerType: "mouse", button: 0, pointerId: 1, clientX: 200 })
    fireEvent.pointerMove(scroller, { pointerType: "mouse", pointerId: 1, buttons: 1, clientX: 160 })
    expect(scroller.setPointerCapture).toHaveBeenCalledWith(1)
    expect(scroller.scrollLeft).toBe(140)
    fireEvent.pointerUp(scroller, { pointerType: "mouse", pointerId: 1, clientX: 160 })
    expect(scroller.releasePointerCapture).toHaveBeenCalledWith(1)
    fireEvent.click(secondTab, { detail: 1 })
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Collaboration")

    // 2. Bubbled lostpointercapture from a child tab does NOT cancel drag; direct lostpointercapture does.
    fireEvent.pointerDown(scroller, { pointerType: "mouse", button: 0, pointerId: 2, clientX: 200 })
    fireEvent.pointerMove(scroller, { pointerType: "mouse", pointerId: 2, buttons: 1, clientX: 180 })
    expect(scroller.scrollLeft).toBe(160)

    const bubbled = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(bubbled, "pointerId", { value: 2 })
    fireEvent(secondTab, bubbled)
    fireEvent.pointerMove(scroller, { pointerType: "mouse", pointerId: 2, buttons: 1, clientX: 160 })
    expect(scroller.scrollLeft).toBe(180)

    const direct = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(direct, "pointerId", { value: 2 })
    fireEvent(scroller, direct)
    fireEvent.pointerMove(scroller, { pointerType: "mouse", pointerId: 2, buttons: 1, clientX: 120 })
    expect(scroller.scrollLeft).toBe(180)

    // 3. pointercancel also clears active drag.
    fireEvent.pointerDown(scroller, { pointerType: "mouse", button: 0, pointerId: 3, clientX: 200 })
    fireEvent.pointerCancel(scroller, { pointerType: "mouse", pointerId: 3 })
    fireEvent.pointerMove(scroller, { pointerType: "mouse", pointerId: 3, buttons: 1, clientX: 100 })
    expect(scroller.scrollLeft).toBe(180)
  })
})
