import { useRef } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import {
  isViewportAtBottom,
  useWorkTraceFollowLive,
  WORK_TRACE_FOLLOW_BOTTOM_THRESHOLD_PX,
} from "./use-work-trace-follow-live"

type MockObserverInstance = {
  observe: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  observed: Element[]
  trigger: () => void
}

function installMockResizeObserver() {
  const instances: MockObserverInstance[] = []
  const OriginalResizeObserver = globalThis.ResizeObserver

  class MockResizeObserver {
    observe = vi.fn((el: Element) => {
      this.observed.push(el)
    })
    unobserve = vi.fn()
    disconnect = vi.fn(() => {
      this.observed.length = 0
    })
    observed: Element[] = []
    private callback: ResizeObserverCallback

    constructor(cb: ResizeObserverCallback) {
      this.callback = cb
      instances.push(this)
    }

    trigger = () => {
      this.callback([], this as unknown as ResizeObserver)
    }
  }

  globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver
  return {
    instances,
    restore: () => {
      globalThis.ResizeObserver = OriginalResizeObserver
    },
  }
}

function setViewportMetrics(
  el: HTMLElement,
  metrics: { scrollHeight: number; clientHeight: number; scrollTop: number },
) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: metrics.scrollHeight })
  Object.defineProperty(el, "clientHeight", { configurable: true, value: metrics.clientHeight })
  el.scrollTop = metrics.scrollTop
}

function FollowLiveHarness({ active }: { active: boolean }) {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  useWorkTraceFollowLive({ viewportRef, active })
  return (
    <div ref={viewportRef} data-testid="trace-viewport">
      <div data-testid="trace-content">content</div>
    </div>
  )
}

describe("useWorkTraceFollowLive", () => {
  let restoreObserver: (() => void) | null = null

  afterEach(() => {
    restoreObserver?.()
    restoreObserver = null
  })

  it("evaluates bottom threshold accurately at 8px boundary", () => {
    expect(WORK_TRACE_FOLLOW_BOTTOM_THRESHOLD_PX).toBe(8)
    expect(isViewportAtBottom({ scrollHeight: 500, clientHeight: 200, scrollTop: 300 })).toBe(true)
    expect(isViewportAtBottom({ scrollHeight: 500, clientHeight: 200, scrollTop: 292 })).toBe(true)
    expect(isViewportAtBottom({ scrollHeight: 500, clientHeight: 200, scrollTop: 291 })).toBe(false)
  })

  it("pins to bottom on growth while active, disengages on user scroll up, re-engages within 8px, and cleans up with 0 leaks", () => {
    const mockRo = installMockResizeObserver()
    restoreObserver = mockRo.restore

    const addSpy = vi.spyOn(HTMLElement.prototype, "addEventListener")
    const removeSpy = vi.spyOn(HTMLElement.prototype, "removeEventListener")

    try {
      const view = render(<FollowLiveHarness active={false} />)
      const viewport = view.getByTestId("trace-viewport")
      const content = view.getByTestId("trace-content")
      setViewportMetrics(viewport, { scrollHeight: 400, clientHeight: 200, scrollTop: 0 })

      // Inactive: attaches no observer and no scroll listener
      expect(mockRo.instances).toHaveLength(0)

      // Activate (expanded && streaming): pins to bottom and observes viewport + content
      view.rerender(<FollowLiveHarness active />)
      expect(viewport.scrollTop).toBe(400)
      expect(mockRo.instances).toHaveLength(1)
      expect(mockRo.instances[0]!.observed).toEqual([viewport, content])

      const scrollAddCalls = addSpy.mock.calls.filter(
        ([type, , opts]) => type === "scroll" && typeof opts === "object" && opts?.passive === true,
      )
      expect(scrollAddCalls).toHaveLength(1)

      // Content grows -> ResizeObserver pins to new bottom
      setViewportMetrics(viewport, { scrollHeight: 560, clientHeight: 200, scrollTop: 200 })
      mockRo.instances[0]!.trigger()
      expect(viewport.scrollTop).toBe(560)

      // User scrolls up (> 8px away from bottom) -> disengages followLive
      setViewportMetrics(viewport, { scrollHeight: 560, clientHeight: 200, scrollTop: 120 })
      fireEvent.scroll(viewport)
      setViewportMetrics(viewport, { scrollHeight: 700, clientHeight: 200, scrollTop: 120 })
      mockRo.instances[0]!.trigger()
      expect(viewport.scrollTop).toBe(120)

      // User scrolls back within 8px of bottom -> re-engages followLive
      setViewportMetrics(viewport, { scrollHeight: 700, clientHeight: 200, scrollTop: 495 })
      fireEvent.scroll(viewport)
      setViewportMetrics(viewport, { scrollHeight: 820, clientHeight: 200, scrollTop: 495 })
      mockRo.instances[0]!.trigger()
      expect(viewport.scrollTop).toBe(820)

      // Deactivate / collapse -> detaches listener & disconnects observer cleanly
      view.rerender(<FollowLiveHarness active={false} />)
      expect(mockRo.instances[0]!.disconnect).toHaveBeenCalledTimes(1)
      const scrollRemoveCalls = removeSpy.mock.calls.filter(([type]) => type === "scroll")
      expect(scrollRemoveCalls).toHaveLength(1)
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
    }
  })
})
