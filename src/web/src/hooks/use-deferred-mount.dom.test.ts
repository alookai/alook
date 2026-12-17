import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import {
  useDeferredMobileChromeReveal,
  useDeferredMount,
  useProgressiveRenderLimit,
} from "./use-deferred-mount"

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

      const view = render(createElement(Harness, { defer: true }))
      expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
      expect(callbacks.size).toBe(1)

      const flushOne = () => {
        const batch = [...callbacks.entries()]
        callbacks.clear()
        for (const [, cb] of batch) cb(performance.now())
      }

      act(flushOne)
      expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
      expect(callbacks.size).toBe(1)

      act(flushOne)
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
      act(flushOne)
      act(flushOne)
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

describe("useDeferredMobileChromeReveal", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("defers revealing mobile chrome by one animation frame on detail -> list and re-hides immediately on list -> detail", () => {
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

    function ChromeHarness({ detail, list }: { detail: boolean; list: boolean }) {
      const hidden = useDeferredMobileChromeReveal(detail, list)
      return createElement("div", { "data-testid": "chrome", "data-hidden": String(hidden) })
    }

    const view = render(createElement(ChromeHarness, { detail: true, list: false }))
    expect(screen.getByTestId("chrome")).toHaveAttribute("data-hidden", "true")

    view.rerender(createElement(ChromeHarness, { detail: false, list: true }))
    expect(screen.getByTestId("chrome")).toHaveAttribute("data-hidden", "true")
    expect(callbacks.size).toBe(1)

    act(() => {
      const batch = [...callbacks.entries()]
      callbacks.clear()
      for (const [, cb] of batch) cb(performance.now())
    })
    expect(screen.getByTestId("chrome")).toHaveAttribute("data-hidden", "false")

    view.rerender(createElement(ChromeHarness, { detail: true, list: false }))
    expect(screen.getByTestId("chrome")).toHaveAttribute("data-hidden", "true")

    view.rerender(createElement(ChromeHarness, { detail: false, list: true }))
    view.unmount()
    expect(cancelSpy).toHaveBeenCalled()
  })
})

describe("useProgressiveRenderLimit", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("hydrates filtered results in animation-frame chunks, resets on query change, and expands on demand", () => {
    const callbacks = new Map<number, FrameRequestCallback>()
    let nextId = 1
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextId++
      callbacks.set(id, cb)
      return id
    })
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      callbacks.delete(id)
    })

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

    act(() => {
      const batch = [...callbacks.entries()]
      callbacks.clear()
      for (const [, cb] of batch) cb(performance.now())
    })
    expect(screen.getByTestId("limit")).toHaveAttribute("data-limit", "8")

    fireEvent.click(screen.getByTestId("limit"))
    expect(screen.getByTestId("limit")).toHaveAttribute("data-limit", "12")

    view.rerender(createElement(LimitHarness, { query: "prfl", total: 15 }))
    expect(screen.getByTestId("limit")).toHaveAttribute("data-limit", "4")
    view.unmount()
  })
})
