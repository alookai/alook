import React, { useRef } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import {
  collectMessageScrollableBlocks,
  computeHorizontalScrollFade,
  computeVerticalScrollFade,
  useMessageBlockScrollFade,
} from "./use-message-block-scroll-fade"

function setScrollMetrics(
  element: HTMLElement,
  metrics: Partial<{
    scrollTop: number
    scrollHeight: number
    clientHeight: number
    scrollLeft: number
    scrollWidth: number
    clientWidth: number
  }>,
) {
  for (const [key, value] of Object.entries(metrics)) {
    Object.defineProperty(element, key, {
      configurable: true,
      writable: true,
      value,
    })
  }
}

describe("useMessageBlockScrollFade — pure axis calculations", () => {
  it("disables fade when content fits within the 1px overflow epsilon", () => {
    expect(computeVerticalScrollFade({ scrollTop: 0, scrollHeight: 300, clientHeight: 300 })).toBe("none")
    expect(computeVerticalScrollFade({ scrollTop: 0, scrollHeight: 301, clientHeight: 300 })).toBe("none")
    expect(computeHorizontalScrollFade({ scrollLeft: 0, scrollWidth: 400, clientWidth: 400 })).toBe("none")
    expect(computeHorizontalScrollFade({ scrollLeft: 0, scrollWidth: 401, clientWidth: 400 })).toBe("none")
  })

  it("transitions vertical fade across top, middle, and bottom edges", () => {
    expect(computeVerticalScrollFade({ scrollTop: 0, scrollHeight: 600, clientHeight: 300 })).toBe("bottom")
    expect(computeVerticalScrollFade({ scrollTop: 1, scrollHeight: 600, clientHeight: 300 })).toBe("bottom")
    expect(computeVerticalScrollFade({ scrollTop: 120, scrollHeight: 600, clientHeight: 300 })).toBe("both")
    expect(computeVerticalScrollFade({ scrollTop: 299, scrollHeight: 600, clientHeight: 300 })).toBe("top")
    expect(computeVerticalScrollFade({ scrollTop: 300, scrollHeight: 600, clientHeight: 300 })).toBe("top")
  })

  it("transitions horizontal fade in LTR and RTL directions", () => {
    expect(computeHorizontalScrollFade({ scrollLeft: 0, scrollWidth: 800, clientWidth: 400 })).toBe("right")
    expect(computeHorizontalScrollFade({ scrollLeft: 160, scrollWidth: 800, clientWidth: 400 })).toBe("both")
    expect(computeHorizontalScrollFade({ scrollLeft: 400, scrollWidth: 800, clientWidth: 400 })).toBe("left")

    expect(computeHorizontalScrollFade({ scrollLeft: 0, scrollWidth: 800, clientWidth: 400, rtl: true })).toBe("left")
    expect(computeHorizontalScrollFade({ scrollLeft: -160, scrollWidth: 800, clientWidth: 400, rtl: true })).toBe("both")
    expect(computeHorizontalScrollFade({ scrollLeft: -400, scrollWidth: 800, clientWidth: 400, rtl: true })).toBe("right")
  })
})

describe("useMessageBlockScrollFade — DOM lifecycle", () => {
  function Fixture({ contentKey = "v1" }: { contentKey?: string }) {
    const rootRef = useRef<HTMLDivElement>(null)
    useMessageBlockScrollFade(rootRef, contentKey)
    return (
      <div ref={rootRef} data-community-message-body>
        <div data-streamdown="table-wrapper">
          <div data-testid="table-actions">
            <button type="button">Copy</button>
          </div>
          <div data-testid="table-scroll" style={{ maxHeight: "300px" }}>
            <table data-streamdown="table">
              <tbody>
                <tr><td>cell</td></tr>
              </tbody>
            </table>
          </div>
        </div>
        <div data-streamdown="code-block">
          <div data-streamdown="code-block-actions">
            <button type="button">Copy</button>
          </div>
          <div data-streamdown="code-block-body" data-testid="code-scroll">
            <pre><code>line 1</code></pre>
          </div>
        </div>
      </div>
    )
  }

  it("targets only table inner scroll containers and code-block bodies, leaving actions unmasked", async () => {
    const view = render(<Fixture />)
    await Promise.resolve()
    const root = view.container.querySelector<HTMLElement>("[data-community-message-body]")!
    const tableScroll = view.getByTestId("table-scroll")
    const codeScroll = view.getByTestId("code-scroll")
    const tableActions = view.getByTestId("table-actions")
    const codeActions = root.querySelector<HTMLElement>('[data-streamdown="code-block-actions"]')!

    expect(collectMessageScrollableBlocks(root)).toEqual([codeScroll, tableScroll])
    expect(tableScroll).toHaveAttribute("data-scroll-fade-y", "none")
    expect(tableScroll).toHaveAttribute("data-scroll-fade-x", "none")
    expect(codeScroll).toHaveAttribute("data-scroll-fade-y", "none")
    expect(codeScroll).toHaveAttribute("data-scroll-fade-x", "none")
    expect(tableActions).not.toHaveAttribute("data-scroll-fade-y")
    expect(tableActions).not.toHaveAttribute("data-scroll-fade-x")
    expect(codeActions).not.toHaveAttribute("data-scroll-fade-y")
    expect(codeActions).not.toHaveAttribute("data-scroll-fade-x")
  })

  it("updates both axes independently on scroll and ResizeObserver changes, then cleans up on unmount", () => {
    const resizeCallbacks: ResizeObserverCallback[] = []
    const disconnect = vi.fn()
    const observe = vi.fn()
    const unobserve = vi.fn()

    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeCallbacks.push(callback)
      }
      observe = observe
      unobserve = unobserve
      disconnect = disconnect
    }

    vi.stubGlobal("ResizeObserver", MockResizeObserver)
    try {
      const view = render(<Fixture />)
      const tableScroll = view.getByTestId("table-scroll")
      const codeScroll = view.getByTestId("code-scroll")

      setScrollMetrics(tableScroll, {
        clientHeight: 300,
        scrollHeight: 620,
        scrollTop: 0,
        clientWidth: 400,
        scrollWidth: 760,
        scrollLeft: 0,
      })
      setScrollMetrics(codeScroll, {
        clientHeight: 448,
        scrollHeight: 448,
        scrollTop: 0,
        clientWidth: 400,
        scrollWidth: 820,
        scrollLeft: 0,
      })

      act(() => {
        for (const callback of resizeCallbacks) {
          callback([], {} as ResizeObserver)
        }
      })

      expect(tableScroll).toHaveAttribute("data-scroll-fade-y", "bottom")
      expect(tableScroll).toHaveAttribute("data-scroll-fade-x", "right")
      expect(codeScroll).toHaveAttribute("data-scroll-fade-y", "none")
      expect(codeScroll).toHaveAttribute("data-scroll-fade-x", "right")

      setScrollMetrics(tableScroll, { scrollTop: 140, scrollLeft: 120 })
      act(() => { fireEvent.scroll(tableScroll) })
      expect(tableScroll).toHaveAttribute("data-scroll-fade-y", "both")
      expect(tableScroll).toHaveAttribute("data-scroll-fade-x", "both")

      setScrollMetrics(tableScroll, { scrollTop: 320, scrollLeft: 360 })
      act(() => { fireEvent.scroll(tableScroll) })
      expect(tableScroll).toHaveAttribute("data-scroll-fade-y", "top")
      expect(tableScroll).toHaveAttribute("data-scroll-fade-x", "left")

      setScrollMetrics(codeScroll, { scrollLeft: 420 })
      act(() => { fireEvent.scroll(codeScroll) })
      expect(codeScroll).toHaveAttribute("data-scroll-fade-x", "left")

      setScrollMetrics(codeScroll, { scrollWidth: 400, scrollLeft: 0 })
      act(() => {
        for (const callback of resizeCallbacks) {
          callback([], {} as ResizeObserver)
        }
      })
      expect(codeScroll).toHaveAttribute("data-scroll-fade-x", "none")

      view.unmount()
      expect(disconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("shares one ResizeObserver across multiple message rows and batches all reads before writes", () => {
    const callbacks: ResizeObserverCallback[] = []
    let observerCount = 0
    class SharedMockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observerCount += 1
        callbacks.push(callback)
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", SharedMockResizeObserver)

    try {
      function MultiRowHarness() {
        const refA = useRef<HTMLDivElement>(null)
        const refB = useRef<HTMLDivElement>(null)
        useMessageBlockScrollFade(refA, "row-a")
        useMessageBlockScrollFade(refB, "row-b")
        return (
          <>
            <div ref={refA}>
              <div data-streamdown="code-block-body" data-testid="code-a">
                <pre>a</pre>
              </div>
            </div>
            <div ref={refB}>
              <div data-streamdown="code-block-body" data-testid="code-b">
                <pre>b</pre>
              </div>
            </div>
          </>
        )
      }

      const view = render(<MultiRowHarness />)
      expect(observerCount).toBe(1)

      const codeA = view.getByTestId("code-a")
      const codeB = view.getByTestId("code-b")
      const ops: string[] = []
      for (const [label, el] of [["a", codeA], ["b", codeB]] as const) {
        Object.defineProperty(el, "scrollWidth", {
          configurable: true,
          get: () => {
            ops.push(`read:${label}`)
            return 500
          },
        })
        Object.defineProperty(el, "clientWidth", { configurable: true, value: 200 })
        Object.defineProperty(el, "scrollHeight", { configurable: true, value: 120 })
        Object.defineProperty(el, "clientHeight", { configurable: true, value: 120 })
        Object.defineProperty(el, "scrollTop", { configurable: true, value: 0 })
        Object.defineProperty(el, "scrollLeft", { configurable: true, value: 0 })
        const origSetAttr = el.setAttribute.bind(el)
        Object.defineProperty(el, "setAttribute", {
          configurable: true,
          value(name: string, value: string) {
            ops.push(`write:${label}:${name}`)
            origSetAttr(name, value)
          },
        })
      }

      act(() => {
        callbacks[0]!([
          { target: codeA } as unknown as ResizeObserverEntry,
          { target: codeB } as unknown as ResizeObserverEntry,
        ], {} as ResizeObserver)
      })

      const lastRead = Math.max(ops.lastIndexOf("read:a"), ops.lastIndexOf("read:b"))
      const firstWrite = ops.findIndex((op) => op.startsWith("write:"))
      expect(lastRead).toBeGreaterThanOrEqual(0)
      expect(firstWrite).toBeGreaterThan(lastRead)
      expect(codeA).toHaveAttribute("data-scroll-fade-x", "right")
      expect(codeB).toHaveAttribute("data-scroll-fade-x", "right")

      // Stale unobserved entries must return early without scanning live targets.
      ops.length = 0
      const detached = document.createElement("div")
      act(() => {
        callbacks[0]!([{ target: detached } as unknown as ResizeObserverEntry], {} as ResizeObserver)
      })
      expect(ops).toEqual([])
      view.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
