import { useRef } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { useSlidingListIndicator } from "./use-sliding-list-indicator"

function Harness({ activeId, indicatorKey = "k1" }: { activeId: string | undefined; indicatorKey?: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const indicatorRef = useRef<HTMLDivElement | null>(null)
  const itemNodesRef = useRef(new Map<string, HTMLElement>())
  useSlidingListIndicator(containerRef, indicatorRef, itemNodesRef, activeId, indicatorKey)
  return (
    <div ref={containerRef} data-testid="container">
      <div key={indicatorKey} ref={indicatorRef} data-testid="indicator" />
      {["a", "b", "c", "d"].map((id, idx) => (
        <div
          key={id}
          data-testid={`item-${id}`}
          ref={(el) => {
            if (el) {
              Object.defineProperty(el, "offsetTop", { configurable: true, value: idx * 40 })
              Object.defineProperty(el, "offsetHeight", { configurable: true, value: 40 })
              Object.defineProperty(el, "offsetParent", { configurable: true, value: containerRef.current })
              itemNodesRef.current.set(id, el)
            } else {
              itemNodesRef.current.delete(id)
            }
          }}
        >
          {id}
        </div>
      ))}
    </div>
  )
}

describe("useSlidingListIndicator", () => {
  it("moves smoothly across rapid key-hold activeId changes without cancelling in-flight frames", async () => {
    const rafQueue: FrameRequestCallback[] = []
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame

    try {
      const view = render(<Harness activeId="a" />)
      const indicator = view.getByTestId("indicator")
      expect(rafQueue).toHaveLength(1)

      // Rapid ArrowDown changes before frame 1 paints must NOT cancel or duplicate the in-flight frame.
      view.rerender(<Harness activeId="b" />)
      view.rerender(<Harness activeId="c" />)
      expect(rafQueue).toHaveLength(1)

      await act(async () => {
        rafQueue.shift()!(performance.now())
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(indicator.style.transform).toBe("translate3d(0, 80px, 0)")
      expect(indicator).toHaveAttribute("data-visible", "true")

      // Next held keystroke schedules cleanly and advances to "d".
      view.rerender(<Harness activeId="d" />)
      expect(rafQueue).toHaveLength(1)
      await act(async () => {
        rafQueue.shift()!(performance.now())
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(indicator.style.transform).toBe("translate3d(0, 120px, 0)")

      // Re-rendering with unchanged (y, h) skips redundant DOM style/attribute writes.
      const setAttrSpy = vi.spyOn(indicator, "setAttribute")
      const removeAttrSpy = vi.spyOn(indicator, "removeAttribute")
      view.rerender(<Harness activeId="d" />)
      if (rafQueue.length > 0) {
        await act(async () => {
          rafQueue.shift()!(performance.now())
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
      }
      expect(setAttrSpy).not.toHaveBeenCalled()

      // Missing item node hides the placed indicator cleanly inside rAF.
      view.rerender(<Harness activeId="missing" />)
      if (rafQueue.length > 0) {
        await act(async () => {
          rafQueue.shift()!(performance.now())
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
      }
      expect(removeAttrSpy).toHaveBeenCalledWith("data-visible")
      expect(indicator).not.toHaveAttribute("data-visible")

      // Re-acquiring a valid item restores data-visible, and remounting the indicator element
      // while activeId stays unchanged still applies data-visible and styles to the new DOM node.
      view.rerender(<Harness activeId="a" indicatorKey="k1" />)
      if (rafQueue.length > 0) {
        await act(async () => {
          rafQueue.shift()!(performance.now())
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
      }
      expect(indicator).toHaveAttribute("data-visible", "true")

      view.rerender(<Harness activeId="a" indicatorKey="k2" />)
      if (rafQueue.length > 0) {
        await act(async () => {
          rafQueue.shift()!(performance.now())
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
      }
      const remountedIndicator = view.getByTestId("indicator")
      expect(remountedIndicator).not.toBe(indicator)
      expect(remountedIndicator).toHaveAttribute("data-visible", "true")
      expect(remountedIndicator.style.transform).toBe("translate3d(0, 0px, 0)")
      expect(remountedIndicator.style.height).toBe("40px")

      view.rerender(<Harness activeId={undefined} indicatorKey="k2" />)
      expect(remountedIndicator).not.toHaveAttribute("data-visible")
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
    }
  })
})
