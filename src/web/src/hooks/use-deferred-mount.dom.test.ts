import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import {
  useDeferredMount,
  useProgressiveRenderLimit,
  useStaggeredMobileInert,
  useWarmSwitchDeferredOverscan,
} from "./use-deferred-mount"

function stubRaf() {
  const callbacks = new Map<number, FrameRequestCallback>()
  let nextId = 1
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextId++
    callbacks.set(id, cb)
    return id
  })
  const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    callbacks.delete(id)
  })
  const flush = () => {
    const batch = [...callbacks.entries()]
    callbacks.clear()
    for (const [, cb] of batch) cb(performance.now())
  }
  return { callbacks, cancelSpy, flush }
}

function Harness({ defer }: { defer: boolean }) {
  const { mounted, focusRequested, activateNow } = useDeferredMount(defer)
  return createElement(
    "button",
    {
      type: "button",
      "data-testid": "state",
      "data-mounted": String(mounted),
      "data-focus": String(focusRequested),
      onClick: () => activateNow(true),
    },
    mounted ? "mounted" : "deferred",
  )
}

describe("useDeferredMount", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("mounts immediately when defer is false", () => {
    const rafSpy = vi.spyOn(window, "requestAnimationFrame")
    render(createElement(Harness, { defer: false }))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "true")
    expect(rafSpy).not.toHaveBeenCalled()
  })

  it("defers across two animation frames plus post-frame idle delay and cancels pending timers on unmount", () => {
    vi.useFakeTimers()
    try {
      const { callbacks, cancelSpy, flush } = stubRaf()

      const view = render(createElement(Harness, { defer: true }))
      expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
      expect(callbacks.size).toBe(1)

      act(flush)
      expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
      expect(callbacks.size).toBe(1)

      act(flush)
      // Still deferred until the post-frame macrotask runs after paint
      expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")

      act(() => {
        vi.advanceTimersByTime(0)
      })
      expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "true")
      view.unmount()

      const cancelled = render(createElement(Harness, { defer: true }))
      cancelled.unmount()
      expect(cancelSpy).toHaveBeenCalled()

      // Unmounting while post-frame timer is pending cancels cleanly without mounting
      const cancelledAfterFrames = render(createElement(Harness, { defer: true }))
      act(flush)
      act(flush)
      cancelledAfterFrames.unmount()
      act(() => {
        vi.advanceTimersByTime(500)
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("activates immediately with focus request when activateNow is called", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    render(createElement(Harness, { defer: true }))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
    fireEvent.click(screen.getByTestId("state"))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "true")
    expect(screen.getByTestId("state")).toHaveAttribute("data-focus", "true")
  })
})

describe("useWarmSwitchDeferredOverscan", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("enables overscan immediately on initial mount and defers by one frame across warm scope switches", () => {
    const { callbacks, cancelSpy, flush } = stubRaf()

    function OverscanHarness({ scopeKey }: { scopeKey: string }) {
      const ready = useWarmSwitchDeferredOverscan(scopeKey)
      return createElement("div", { "data-testid": "overscan", "data-ready": String(ready) })
    }

    const view = render(createElement(OverscanHarness, { scopeKey: "ch-a" }))
    expect(screen.getByTestId("overscan")).toHaveAttribute("data-ready", "true")
    expect(callbacks.size).toBe(0)

    view.rerender(createElement(OverscanHarness, { scopeKey: "ch-b" }))
    expect(screen.getByTestId("overscan")).toHaveAttribute("data-ready", "false")
    expect(callbacks.size).toBe(1)

    act(flush)
    expect(screen.getByTestId("overscan")).toHaveAttribute("data-ready", "true")

    view.rerender(createElement(OverscanHarness, { scopeKey: "ch-c" }))
    view.unmount()
    expect(cancelSpy).toHaveBeenCalled()
  })
})

describe("useProgressiveRenderLimit", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("hydrates filtered results in animation-frame chunks, resets on query change, and expands on demand", () => {
    const { flush } = stubRaf()

    function LimitHarness({ query, total }: { query: string; total: number }) {
      const { effectiveLimit, expandBy } = useProgressiveRenderLimit(query, total, 4, 8, 4, 3)
      return createElement("button", {
        type: "button",
        "data-testid": "limit",
        "data-limit": String(effectiveLimit),
        onClick: () => expandBy(4),
      })
    }

    const view = render(createElement(LimitHarness, { query: "pr", total: 15 }))
    expect(screen.getByTestId("limit")).toHaveAttribute("data-limit", "4")

    act(flush)
    expect(screen.getByTestId("limit")).toHaveAttribute("data-limit", "8")

    fireEvent.click(screen.getByTestId("limit"))
    expect(screen.getByTestId("limit")).toHaveAttribute("data-limit", "12")

    view.rerender(createElement(LimitHarness, { query: "prfl", total: 15 }))
    expect(screen.getByTestId("limit")).toHaveAttribute("data-limit", "4")
    view.unmount()
  })
})

describe("useStaggeredMobileInert", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("starts settled on cold mount and staggers rail then sidebar across frames on transitions", () => {
    const prevWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 })
    try {
      const { callbacks, cancelSpy, flush } = stubRaf()

      function InertHarness({ detail }: { detail: boolean }) {
        const { railInert, sidebarInert } = useStaggeredMobileInert(detail)
        return createElement("div", {
          "data-testid": "inert-state",
          "data-rail": String(railInert),
          "data-sidebar": String(sidebarInert),
        })
      }

      const view = render(createElement(InertHarness, { detail: true }))
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-rail", "true")
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-sidebar", "true")
      expect(callbacks.size).toBe(0)

      view.rerender(createElement(InertHarness, { detail: false }))
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-rail", "false")
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-sidebar", "true")

      act(flush)
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-rail", "false")
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-sidebar", "false")

      view.rerender(createElement(InertHarness, { detail: true }))
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-rail", "false")
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-sidebar", "false")

      act(flush)
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-rail", "false")
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-sidebar", "false")

      act(flush)
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-rail", "false")
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-sidebar", "false")

      act(flush)
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-rail", "true")
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-sidebar", "false")

      act(flush)
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-rail", "true")
      expect(screen.getByTestId("inert-state")).toHaveAttribute("data-sidebar", "true")

      view.rerender(createElement(InertHarness, { detail: false }))
      view.unmount()
      expect(cancelSpy).toHaveBeenCalled()
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevWidth })
    }
  })
})
