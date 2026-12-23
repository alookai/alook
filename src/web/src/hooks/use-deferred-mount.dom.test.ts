import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import {
  useAnimationFrameStage,
  useDeferredMount,
  useProgressiveRenderLimit,
  useStaggeredMobileBackground,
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
  afterEach(() => vi.restoreAllMocks())

  it("mounts immediately when defer is false and activates immediately on activateNow", () => {
    const rafSpy = vi.spyOn(window, "requestAnimationFrame")
    const immediate = render(createElement(Harness, { defer: false }))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "true")
    expect(rafSpy).not.toHaveBeenCalled()
    immediate.unmount()

    rafSpy.mockImplementation(() => 1)
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    render(createElement(Harness, { defer: true }))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
    fireEvent.click(screen.getByTestId("state"))
    expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "true")
    expect(screen.getByTestId("state")).toHaveAttribute("data-focus", "true")
  })

  it("defers across two animation frames plus post-frame macrotask and cancels on unmount", () => {
    vi.useFakeTimers()
    try {
      const { callbacks, cancelSpy, flush } = stubRaf()
      const view = render(createElement(Harness, { defer: true }))
      expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")
      expect(callbacks.size).toBe(1)

      act(flush)
      act(flush)
      expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "false")

      act(() => { vi.advanceTimersByTime(0) })
      expect(screen.getByTestId("state")).toHaveAttribute("data-mounted", "true")
      view.unmount()

      const cancelled = render(createElement(Harness, { defer: true }))
      cancelled.unmount()
      expect(cancelSpy).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("useAnimationFrameStage", () => {
  afterEach(() => vi.restoreAllMocks())

  it("steps stages per scopeKey, supports initialSettled and settleNow, and cancels on unmount", () => {
    const { callbacks, cancelSpy, flush } = stubRaf()

    function StageHarness({ scopeKey, initialSettled = false }: { scopeKey: string; initialSettled?: boolean }) {
      const { stage, settleNow } = useAnimationFrameStage(scopeKey, 2, true, initialSettled)
      return createElement("button", {
        type: "button",
        "data-testid": "stage",
        "data-stage": String(stage),
        onClick: settleNow,
      })
    }

    const view = render(createElement(StageHarness, { scopeKey: "ch-a", initialSettled: true }))
    expect(screen.getByTestId("stage")).toHaveAttribute("data-stage", "2")
    expect(callbacks.size).toBe(0)

    view.rerender(createElement(StageHarness, { scopeKey: "ch-b", initialSettled: true }))
    expect(screen.getByTestId("stage")).toHaveAttribute("data-stage", "0")
    act(flush)
    expect(screen.getByTestId("stage")).toHaveAttribute("data-stage", "1")
    act(flush)
    expect(screen.getByTestId("stage")).toHaveAttribute("data-stage", "2")

    view.rerender(createElement(StageHarness, { scopeKey: "ch-c", initialSettled: true }))
    expect(screen.getByTestId("stage")).toHaveAttribute("data-stage", "0")
    fireEvent.click(screen.getByTestId("stage"))
    expect(screen.getByTestId("stage")).toHaveAttribute("data-stage", "2")

    view.rerender(createElement(StageHarness, { scopeKey: "ch-d", initialSettled: true }))
    view.unmount()
    expect(cancelSpy).toHaveBeenCalled()
  })
})

describe("useProgressiveRenderLimit", () => {
  afterEach(() => vi.restoreAllMocks())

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

describe("useStaggeredMobileBackground", () => {
  afterEach(() => vi.restoreAllMocks())

  it("staggers rail then sidebar on narrow viewports and never flickers sidebarHidden on rapid list->detail->list", () => {
    const prevWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 })
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query === "(max-width: 639px)" }) as MediaQueryList)
    const { flush } = stubRaf()
    function BgHarness({ detail }: { detail: boolean }) {
      const { railHidden, sidebarHidden } = useStaggeredMobileBackground(detail)
      return createElement("div", { "data-testid": "bg", "data-rail": String(railHidden), "data-sidebar": String(sidebarHidden) })
    }
    try {
      const view = render(createElement(BgHarness, { detail: false }))
      expect(screen.getByTestId("bg")).toHaveAttribute("data-rail", "false")
      expect(screen.getByTestId("bg")).toHaveAttribute("data-sidebar", "false")

      // Rapid list -> detail (1 frame: rail=true, sidebar=false) -> list never flickers sidebarHidden.
      view.rerender(createElement(BgHarness, { detail: true }))
      act(flush)
      expect(screen.getByTestId("bg")).toHaveAttribute("data-rail", "true")
      expect(screen.getByTestId("bg")).toHaveAttribute("data-sidebar", "false")
      view.rerender(createElement(BgHarness, { detail: false }))
      expect(screen.getByTestId("bg")).toHaveAttribute("data-sidebar", "false")
      act(flush)
      expect(screen.getByTestId("bg")).toHaveAttribute("data-rail", "false")

      // Full settled detail -> list staggers rail (frame 1) then sidebar (frame 2).
      view.rerender(createElement(BgHarness, { detail: true }))
      act(flush)
      act(flush)
      expect(screen.getByTestId("bg")).toHaveAttribute("data-rail", "true")
      expect(screen.getByTestId("bg")).toHaveAttribute("data-sidebar", "true")
      view.rerender(createElement(BgHarness, { detail: false }))
      act(flush)
      expect(screen.getByTestId("bg")).toHaveAttribute("data-rail", "false")
      expect(screen.getByTestId("bg")).toHaveAttribute("data-sidebar", "true")
      act(flush)
      expect(screen.getByTestId("bg")).toHaveAttribute("data-sidebar", "false")
      view.unmount()
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevWidth })
    }
  })

  it("caches narrow viewport state across rerenders without calling window.matchMedia or window.innerWidth on transitions", () => {
    const prevWidth = window.innerWidth
    let width = 390
    let matches = true
    let changeHandler: (() => void) | null = null
    const innerWidthGetter = vi.fn(() => width)
    Object.defineProperty(window, "innerWidth", { configurable: true, get: innerWidthGetter })
    const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === "(max-width: 639px)" && matches,
      addEventListener: (_event: string, listener: () => void) => { changeHandler = listener },
      removeEventListener: vi.fn(),
    }) as unknown as MediaQueryList)
    const { flush } = stubRaf()
    function BgHarness({ detail }: { detail: boolean }) {
      const { railHidden, sidebarHidden } = useStaggeredMobileBackground(detail)
      return createElement("div", { "data-testid": "bg-cached", "data-rail": String(railHidden), "data-sidebar": String(sidebarHidden) })
    }
    try {
      const view = render(createElement(BgHarness, { detail: false }))
      innerWidthGetter.mockClear()
      matchMediaSpy.mockClear()

      view.rerender(createElement(BgHarness, { detail: true }))
      expect(screen.getByTestId("bg-cached")).toHaveAttribute("data-rail", "false")
      act(flush)
      expect(screen.getByTestId("bg-cached")).toHaveAttribute("data-rail", "true")
      expect(screen.getByTestId("bg-cached")).toHaveAttribute("data-sidebar", "false")
      act(flush)
      expect(screen.getByTestId("bg-cached")).toHaveAttribute("data-sidebar", "true")
      expect(matchMediaSpy).not.toHaveBeenCalled()
      expect(innerWidthGetter).not.toHaveBeenCalled()

      // Viewport resize across the 640px boundary updates cached isNarrow via MQL change listener.
      width = 1024
      matches = false
      act(() => { changeHandler?.() })
      view.rerender(createElement(BgHarness, { detail: false }))
      expect(screen.getByTestId("bg-cached")).toHaveAttribute("data-rail", "false")
      expect(screen.getByTestId("bg-cached")).toHaveAttribute("data-sidebar", "false")
      view.unmount()
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevWidth })
    }
  })
})
