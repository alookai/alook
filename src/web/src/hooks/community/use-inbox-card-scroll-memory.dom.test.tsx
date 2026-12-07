import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { useInboxCardScrollMemory } from "./use-inbox-card-scroll-memory"

function ScrollMemoryHarness({
  active,
  getSavedOffset,
  onSaveOffset,
}: {
  active: boolean
  getSavedOffset: () => number
  onSaveOffset: (scrollTop: number) => void
}) {
  const { viewportRef, handleScroll } = useInboxCardScrollMemory({
    active,
    getSavedOffset,
    onSaveOffset,
  })
  return (
    <div ref={viewportRef} data-testid="viewport" onScroll={handleScroll}>
      <div data-testid="content" />
    </div>
  )
}

function setViewportMetrics(viewport: HTMLElement, metrics: { clientHeight: number; scrollHeight: number }) {
  Object.defineProperty(viewport, "clientHeight", { configurable: true, value: metrics.clientHeight })
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: metrics.scrollHeight })
}

describe("useInboxCardScrollMemory", () => {
  it("ignores programmatic scroll events during progressive height growth and restores the full saved offset once content expands", () => {
    const observers: Array<{ callback: ResizeObserverCallback; disconnect: ReturnType<typeof vi.fn> }> = []
    const originalResizeObserver = globalThis.ResizeObserver
    class MockResizeObserver {
      callback: ResizeObserverCallback
      disconnect = vi.fn()
      observe = vi.fn()
      unobserve = vi.fn()
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
        observers.push({ callback, disconnect: this.disconnect })
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    let savedOffset = 240
    const onSaveOffset = vi.fn((scrollTop: number) => {
      savedOffset = scrollTop
    })

    try {
      const view = render(
        <ScrollMemoryHarness
          active={false}
          getSavedOffset={() => savedOffset}
          onSaveOffset={onSaveOffset}
        />,
      )
      const viewport = view.getByTestId("viewport")
      // Initial partial content: maxScroll = 80 (< saved 240)
      setViewportMetrics(viewport, { clientHeight: 200, scrollHeight: 280 })

      view.rerender(
        <ScrollMemoryHarness
          active
          getSavedOffset={() => savedOffset}
          onSaveOffset={onSaveOffset}
        />,
      )

      // Programmatic partial restore clamped to maxScroll = 80
      expect(viewport.scrollTop).toBe(80)
      expect(observers).toHaveLength(1)

      // Simulate native browser scroll event fired by programmatic scrollTop = 80
      fireEvent.scroll(viewport)
      expect(onSaveOffset).not.toHaveBeenCalled()
      expect(savedOffset).toBe(240)

      // Content finishes expanding: maxScroll = 400 (>= saved 240)
      setViewportMetrics(viewport, { clientHeight: 200, scrollHeight: 600 })
      act(() => {
        observers[0]!.callback([], {} as ResizeObserver)
      })

      expect(viewport.scrollTop).toBe(240)
      expect(observers[0]!.disconnect).toHaveBeenCalledOnce()

      // Native scroll event for the final programmatic restore (240) is also ignored
      fireEvent.scroll(viewport)
      expect(onSaveOffset).not.toHaveBeenCalled()

      // Subsequent real user scroll is persisted normally
      viewport.scrollTop = 310
      fireEvent.scroll(viewport)
      expect(onSaveOffset).toHaveBeenCalledWith(310)
      expect(savedOffset).toBe(310)
      view.unmount()
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })

  it("yields to genuine manual user scroll during progressive restore without snapping back on later ResizeObserver ticks", () => {
    const observers: Array<{ callback: ResizeObserverCallback; disconnect: ReturnType<typeof vi.fn> }> = []
    const originalResizeObserver = globalThis.ResizeObserver
    class MockResizeObserver {
      callback: ResizeObserverCallback
      disconnect = vi.fn()
      observe = vi.fn()
      unobserve = vi.fn()
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
        observers.push({ callback, disconnect: this.disconnect })
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    let savedOffset = 240
    const onSaveOffset = vi.fn((scrollTop: number) => {
      savedOffset = scrollTop
    })

    try {
      const view = render(
        <ScrollMemoryHarness
          active={false}
          getSavedOffset={() => savedOffset}
          onSaveOffset={onSaveOffset}
        />,
      )
      const viewport = view.getByTestId("viewport")
      setViewportMetrics(viewport, { clientHeight: 200, scrollHeight: 320 })

      view.rerender(
        <ScrollMemoryHarness
          active
          getSavedOffset={() => savedOffset}
          onSaveOffset={onSaveOffset}
        />,
      )
      expect(viewport.scrollTop).toBe(120)
      fireEvent.scroll(viewport)
      expect(onSaveOffset).not.toHaveBeenCalled()

      // User manually scrolls away to 40 before content finishes loading
      viewport.scrollTop = 40
      fireEvent.scroll(viewport)
      expect(onSaveOffset).toHaveBeenCalledWith(40)
      expect(savedOffset).toBe(40)

      // Later content expansion must NOT yank scrollTop back to 240
      setViewportMetrics(viewport, { clientHeight: 200, scrollHeight: 600 })
      act(() => {
        observers[0]!.callback([], {} as ResizeObserver)
      })
      expect(viewport.scrollTop).toBe(40)
      expect(observers[0]!.disconnect).toHaveBeenCalledOnce()
      view.unmount()
    } finally {
      globalThis.ResizeObserver = originalResizeObserver
    }
  })
})
