import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook } from "@/test/react-dom-harness"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import { Select, SelectContent, SelectTrigger } from "@/components/ui/select"
import { useSafeAreaBoundary, useWarmSafeAreaBoundary } from "./use-safe-area-boundary"

function makeRect(top: number, left: number, width: number, height: number): DOMRect {
  return {
    top,
    left,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

describe("useSafeAreaBoundary singleton", () => {
  afterEach(() => {
    document.body.innerHTML = ""
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("shares one ResizeObserver and window resize listener, deduplicates shallow-equal rects, and re-queries disconnected bounds", () => {
    const observed = new Set<Element>()
    let observerInstances = 0
    let triggerResizeObserver: (() => void) | null = null
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private callback: ResizeObserverCallback
        constructor(callback: ResizeObserverCallback) {
          observerInstances += 1
          this.callback = callback
          triggerResizeObserver = () => this.callback([], this as unknown as ResizeObserver)
        }
        observe(el: Element) { observed.add(el) }
        unobserve(el: Element) { observed.delete(el) }
        disconnect() { observed.clear() }
      },
    )

    const addWindowListener = vi.spyOn(window, "addEventListener")
    const removeWindowListener = vi.spyOn(window, "removeEventListener")

    const bounds1 = document.createElement("div")
    bounds1.setAttribute("data-slot", "app-safe-bounds")
    let currentRect = makeRect(10, 0, 390, 800)
    vi.spyOn(bounds1, "getBoundingClientRect").mockImplementation(() => ({ ...currentRect }))
    document.body.appendChild(bounds1)

    let renderCount1 = 0
    let renderCount2 = 0
    const h1 = renderHook(() => {
      renderCount1 += 1
      return useSafeAreaBoundary()
    })
    const h2 = renderHook(() => {
      renderCount2 += 1
      return useSafeAreaBoundary()
    })

    expect(observerInstances).toBe(1)
    expect(observed.has(bounds1)).toBe(true)
    expect(addWindowListener.mock.calls.filter(([type]) => String(type) === "resize")).toHaveLength(1)
    expect(h1.result.current).toMatchObject({ top: 10, width: 390, height: 800 })
    expect(h2.result.current).toBe(h1.result.current)

    const beforeNoop1 = renderCount1
    const beforeNoop2 = renderCount2
    const rectBefore = h1.result.current

    // Shallow-equal DOMRect returns the same reference without re-rendering consumers.
    act(() => {
      triggerResizeObserver?.()
      window.dispatchEvent(new Event("resize"))
    })
    expect(renderCount1).toBe(beforeNoop1)
    expect(renderCount2).toBe(beforeNoop2)
    expect(h1.result.current).toBe(rectBefore)

    // Changed rect notifies both consumers once.
    act(() => {
      currentRect = makeRect(10, 0, 390, 520)
      triggerResizeObserver?.()
    })
    expect(h1.result.current).toMatchObject({ height: 520 })
    expect(h2.result.current).toBe(h1.result.current)

    // Disconnect old element and mount a replacement; hook re-queries and observes the new node.
    bounds1.remove()
    const bounds2 = document.createElement("div")
    bounds2.setAttribute("data-slot", "app-safe-bounds")
    vi.spyOn(bounds2, "getBoundingClientRect").mockReturnValue(makeRect(20, 0, 410, 760))
    document.body.appendChild(bounds2)

    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(observed.has(bounds2)).toBe(true)
    expect(h1.result.current).toMatchObject({ top: 20, width: 410, height: 760 })

    h1.unmount()
    expect(observed.size).toBe(1)
    h2.unmount()
    expect(observed.size).toBe(0)
    expect(removeWindowListener.mock.calls.filter(([type]) => String(type) === "resize")).toHaveLength(1)
  })

  it("does not attach listeners when disabled or when popup portals are closed", () => {
    let observerInstances = 0
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor() { observerInstances += 1 }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    const addWindowListener = vi.spyOn(window, "addEventListener")

    const bounds = document.createElement("div")
    bounds.setAttribute("data-slot", "app-safe-bounds")
    vi.spyOn(bounds, "getBoundingClientRect").mockReturnValue(makeRect(0, 0, 1280, 800))
    document.body.appendChild(bounds)

    const disabledHook = renderHook(({ enabled }) => useSafeAreaBoundary(enabled), {
      initialProps: { enabled: false },
    })
    expect(disabledHook.result.current).toBeUndefined()
    expect(observerInstances).toBe(0)
    expect(addWindowListener.mock.calls.filter(([type]) => String(type) === "resize")).toHaveLength(0)

    const closedPopups = render(
      createElement(
        TooltipProvider,
        null,
        createElement(Tooltip, { open: false },
          createElement(TooltipTrigger, null, "tip"),
          createElement(TooltipContent, null, "tip body"),
        ),
        createElement(Popover, { open: false },
          createElement(PopoverTrigger, null, "pop"),
          createElement(PopoverContent, null, "pop body"),
        ),
        createElement(DropdownMenu, { open: false },
          createElement(DropdownMenuTrigger, null, "menu"),
          createElement(DropdownMenuContent, null, "menu body"),
        ),
        createElement(ContextMenu, { open: false },
          createElement(ContextMenuTrigger, null, "ctx"),
          createElement(ContextMenuContent, null, "ctx body"),
        ),
        createElement(Select, { open: false },
          createElement(SelectTrigger, null, "sel"),
          createElement(SelectContent, null, "sel body"),
        ),
      ),
    )

    expect(observerInstances).toBe(0)
    expect(addWindowListener.mock.calls.filter(([type]) => String(type) === "resize")).toHaveLength(0)

    disabledHook.rerender({ enabled: true })
    expect(observerInstances).toBe(1)
    expect(addWindowListener.mock.calls.filter(([type]) => String(type) === "resize")).toHaveLength(1)
    expect(disabledHook.result.current).toMatchObject({ width: 1280, height: 800 })

    closedPopups.unmount()
    disabledHook.unmount()
  })

  it("avoids redundant getBoundingClientRect calls on subscribe and additional consumers while connected", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )

    const bounds = document.createElement("div")
    bounds.setAttribute("data-slot", "app-safe-bounds")
    const getRectSpy = vi.spyOn(bounds, "getBoundingClientRect").mockReturnValue(makeRect(0, 0, 1280, 800))
    document.body.appendChild(bounds)

    const h1 = renderHook(() => useSafeAreaBoundary())
    const readsAfterFirstMount = getRectSpy.mock.calls.length
    expect(readsAfterFirstMount).toBe(1)
    expect(h1.result.current).toMatchObject({ width: 1280, height: 800 })

    const h2 = renderHook(() => useSafeAreaBoundary())
    expect(getRectSpy.mock.calls.length).toBe(readsAfterFirstMount)
    expect(h2.result.current).toBe(h1.result.current)

    h1.unmount()
    h2.unmount()

    // Re-mounting a transient popover while bounds stays connected reuses the cached rect with zero forced layout read.
    const h3 = renderHook(() => useSafeAreaBoundary())
    expect(getRectSpy.mock.calls.length).toBe(readsAfterFirstMount)
    expect(h3.result.current).toMatchObject({ width: 1280, height: 800 })
    h3.unmount()
  })

  it("invalidates cachedRect when geometry or keyboard shifts while 0 subscribers are mounted", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )

    const bounds = document.createElement("div")
    bounds.setAttribute("data-slot", "app-safe-bounds")
    let currentRect = makeRect(10, 0, 390, 800)
    const getRectSpy = vi.spyOn(bounds, "getBoundingClientRect").mockImplementation(() => ({ ...currentRect }))
    document.body.appendChild(bounds)

    const h1 = renderHook(() => useSafeAreaBoundary())
    expect(h1.result.current).toMatchObject({ top: 10, left: 0, width: 390, height: 800 })
    const readsAfterInitial = getRectSpy.mock.calls.length
    h1.unmount()

    // Pure x/y safe-area origin shift with identical width & height while 0 popovers are mounted.
    currentRect = makeRect(44, 16, 390, 800)
    window.dispatchEvent(new Event("alook:geometry-change"))
    // Passive invalidator detaches immediately after invalidating — no layout read occurs while unmounted.
    expect(getRectSpy.mock.calls.length).toBe(readsAfterInitial)

    const h2 = renderHook(() => useSafeAreaBoundary())
    expect(getRectSpy.mock.calls.length).toBe(readsAfterInitial + 1)
    expect(h2.result.current).toMatchObject({ top: 44, left: 16, width: 390, height: 800 })
    h2.unmount()

    // Keyboard height change while unmounted also invalidates cachedRect.
    currentRect = makeRect(44, 16, 390, 480)
    window.dispatchEvent(new Event("alook:keyboard-change"))
    const h3 = renderHook(() => useSafeAreaBoundary())
    expect(h3.result.current).toMatchObject({ top: 44, left: 16, width: 390, height: 480 })
    h3.unmount()

    // Window resize while unmounted invalidates cachedRect too.
    currentRect = makeRect(0, 0, 1024, 768)
    window.dispatchEvent(new Event("resize"))
    const h4 = renderHook(() => useSafeAreaBoundary())
    expect(h4.result.current).toMatchObject({ top: 0, left: 0, width: 1024, height: 768 })
    h4.unmount()
  })

  it("pre-warms cachedRect post-layout so cold popover opens skip sync getBoundingClientRect while preserving invalidation", () => {
    vi.useFakeTimers()
    try {
      let observerDisconnected = 0
      const observedCallbacks: ResizeObserverCallback[] = []
      vi.stubGlobal(
        "ResizeObserver",
        class {
          private readonly cb: ResizeObserverCallback
          constructor(cb: ResizeObserverCallback) { this.cb = cb }
          observe() { observedCallbacks.push(this.cb) }
          unobserve() {}
          disconnect() { observerDisconnected += 1 }
        },
      )

      const bounds = document.createElement("div")
      bounds.setAttribute("data-slot", "app-safe-bounds")
      let currentRect = makeRect(0, 0, 1280, 800)
      const getRectSpy = vi.spyOn(bounds, "getBoundingClientRect").mockImplementation(() => ({ ...currentRect }))
      document.body.appendChild(bounds)

      // Ensure module cache is cold before pre-warm.
      window.dispatchEvent(new Event("resize"))

      const rafQueue: FrameRequestCallback[] = []
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        rafQueue.push(cb)
        return rafQueue.length
      })
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})

      const warmer = renderHook(() => useWarmSafeAreaBoundary())
      expect(getRectSpy).not.toHaveBeenCalled()
      act(() => {
        while (rafQueue.length > 0) rafQueue.shift()!(16)
      })
      expect(observedCallbacks).toHaveLength(1)
      act(() => {
        observedCallbacks[0]!([], {} as ResizeObserver)
        observedCallbacks[0]!([], {} as ResizeObserver)
        vi.advanceTimersByTime(10)
      })
      expect(getRectSpy).toHaveBeenCalledTimes(1)
      expect(observerDisconnected).toBe(1)

      // Cold consumer mount hits the pre-warmed cache with 0 synchronous layout reads.
      const consumer = renderHook(() => useSafeAreaBoundary())
      expect(getRectSpy).toHaveBeenCalledTimes(1)
      expect(consumer.result.current).toMatchObject({ width: 1280, height: 800 })
      consumer.unmount()

      // Passive invalidation still clears cachedRect on keyboard change when unmounted.
      currentRect = makeRect(0, 0, 1280, 480)
      window.dispatchEvent(new Event("alook:keyboard-change"))
      const afterKb = renderHook(() => useSafeAreaBoundary())
      expect(getRectSpy).toHaveBeenCalledTimes(2)
      expect(afterKb.result.current).toMatchObject({ width: 1280, height: 480 })
      afterKb.unmount()
      warmer.unmount()

      // Unmounting while warm rAF is pending cancels cleanly without reading layout.
      window.dispatchEvent(new Event("resize"))
      const earlyWarmer = renderHook(() => useWarmSafeAreaBoundary())
      earlyWarmer.unmount()
      act(() => {
        vi.advanceTimersByTime(10)
      })
      expect(getRectSpy).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
