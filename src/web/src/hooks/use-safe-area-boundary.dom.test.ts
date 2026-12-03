import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { useSafeAreaBoundary } from "./use-safe-area-boundary"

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
    expect(addWindowListener.mock.calls.filter(([type]) => type === "resize")).toHaveLength(1)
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
    expect(removeWindowListener.mock.calls.filter(([type]) => type === "resize")).toHaveLength(1)
  })
})
