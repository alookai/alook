import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { Skeleton } from "./skeleton"
import { SkeletonGroup } from "./skeleton-group"

type ResizeObserverCallbackEntry = {
  callback: ResizeObserverCallback
  target: Element | null
  disconnected: boolean
}

function mockRect(el: Element, rect: { left: number; width: number }) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: rect.left,
    y: 0,
    left: rect.left,
    top: 0,
    right: rect.left + rect.width,
    bottom: 20,
    width: rect.width,
    height: 20,
    toJSON: () => ({}),
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("SkeletonGroup", () => {
  it("synchronizes group sweep width and per-bar horizontal offsets across direct skeleton descendants", () => {
    const observers: ResizeObserverCallbackEntry[] = []
    class FakeResizeObserver {
      entry: ResizeObserverCallbackEntry
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null, disconnected: false }
        observers.push(this.entry)
      }
      observe(target: Element) {
        this.entry.target = target
      }
      unobserve() {}
      disconnect() {
        this.entry.disconnected = true
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)

    const view = render(
      <SkeletonGroup data-testid="group">
        <Skeleton data-testid="avatar" className="size-10 rounded-full" />
        <Skeleton data-testid="back-slot" data-slot="loading-back-placeholder" className="size-7" />
        <Skeleton data-testid="author" className="h-4 w-24" />
        <Skeleton data-testid="static-slot" data-slot="loading-back-placeholder" className="h-4 w-12 animate-none" />
        <span data-testid="identity-placeholder" data-skeleton-shimmer="true" />
      </SkeletonGroup>,
    )

    const group = view.getByTestId("group")
    const avatar = view.getByTestId("avatar")
    const backSlot = view.getByTestId("back-slot")
    const author = view.getByTestId("author")
    const staticSlot = view.getByTestId("static-slot")
    const identity = view.getByTestId("identity-placeholder")

    expect(group).toHaveAttribute("data-slot", "skeleton-group")
    expect(group).toHaveAttribute("data-skeleton-group", "")
    expect(backSlot).toHaveAttribute("data-slot", "loading-back-placeholder")
    expect(backSlot).toHaveAttribute("data-skeleton-shimmer", "true")
    expect(staticSlot).toHaveAttribute("data-slot", "loading-back-placeholder")
    expect(staticSlot).toHaveAttribute("data-skeleton-shimmer", "true")
    expect(staticSlot).toHaveClass("animate-none")

    mockRect(group, { left: 100, width: 420 })
    mockRect(avatar, { left: 100, width: 40 })
    mockRect(backSlot, { left: 112, width: 28 })
    mockRect(author, { left: 152.5, width: 96 })
    mockRect(staticSlot, { left: 210, width: 48 })
    mockRect(identity, { left: 260, width: 32 })

    act(() => {
      observers[0]!.callback([], {} as ResizeObserver)
    })

    expect(group.style.getPropertyValue("--skeleton-sweep-width")).toBe("420px")
    expect(avatar.style.getPropertyValue("--skeleton-offset-x")).toBe("0px")
    expect(backSlot.style.getPropertyValue("--skeleton-offset-x")).toBe("12px")
    expect(author.style.getPropertyValue("--skeleton-offset-x")).toBe("52.5px")
    expect(identity.style.getPropertyValue("--skeleton-offset-x")).toBe("160px")

    // Updates cleanly on resize.
    mockRect(group, { left: 20, width: 300 })
    mockRect(author, { left: 84, width: 96 })
    act(() => {
      observers[0]!.callback([], {} as ResizeObserver)
    })

    expect(group.style.getPropertyValue("--skeleton-sweep-width")).toBe("300px")
    expect(author.style.getPropertyValue("--skeleton-offset-x")).toBe("64px")

    view.unmount()
    expect(observers[0]!.disconnected).toBe(true)
  })

  it("isolates nested SkeletonGroups and preserves custom data-slot props", () => {
    vi.stubGlobal("ResizeObserver", undefined)

    const view = render(
      <SkeletonGroup data-testid="outer" data-slot="community-forum-post-skeleton">
        <Skeleton data-testid="outer-bar" />
        <SkeletonGroup data-testid="inner">
          <Skeleton data-testid="inner-bar" />
        </SkeletonGroup>
      </SkeletonGroup>,
    )

    const outer = view.getByTestId("outer")
    const inner = view.getByTestId("inner")
    const outerBar = view.getByTestId("outer-bar")
    const innerBar = view.getByTestId("inner-bar")

    expect(outer).toHaveAttribute("data-slot", "community-forum-post-skeleton")
    expect(outer).toHaveAttribute("data-skeleton-group", "")

    // Zero-width rects (JSDOM default) must not write 0px and collapse CSS fallbacks.
    expect(outer.style.getPropertyValue("--skeleton-sweep-width")).toBe("")
    expect(outerBar.style.getPropertyValue("--skeleton-offset-x")).toBe("")
    expect(innerBar.style.getPropertyValue("--skeleton-offset-x")).toBe("")

    // Re-sync with non-zero rects verifies outer does not overwrite inner bar.
    const observers: ResizeObserverCallbackEntry[] = []
    class FakeResizeObserver {
      entry: ResizeObserverCallbackEntry
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null, disconnected: false }
        observers.push(this.entry)
      }
      observe(target: Element) {
        this.entry.target = target
      }
      unobserve() {}
      disconnect() {
        this.entry.disconnected = true
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)

    const nested = render(
      <SkeletonGroup data-testid="outer-2">
        <Skeleton data-testid="outer-bar-2" />
        <SkeletonGroup data-testid="inner-2">
          <Skeleton data-testid="inner-bar-2" />
        </SkeletonGroup>
      </SkeletonGroup>,
    )

    const outer2 = nested.getByTestId("outer-2")
    const inner2 = nested.getByTestId("inner-2")
    const outerBar2 = nested.getByTestId("outer-bar-2")
    const innerBar2 = nested.getByTestId("inner-bar-2")

    mockRect(outer2, { left: 0, width: 600 })
    mockRect(outerBar2, { left: 20, width: 120 })
    mockRect(inner2, { left: 200, width: 240 })
    mockRect(innerBar2, { left: 216, width: 80 })

    act(() => {
      for (const entry of observers) {
        entry.callback([], {} as ResizeObserver)
      }
    })

    expect(outer2.style.getPropertyValue("--skeleton-sweep-width")).toBe("600px")
    expect(outerBar2.style.getPropertyValue("--skeleton-offset-x")).toBe("20px")
    expect(inner2.style.getPropertyValue("--skeleton-sweep-width")).toBe("240px")
    expect(innerBar2.style.getPropertyValue("--skeleton-offset-x")).toBe("16px")
  })

  it("synchronizes deterministic global shimmer phase delay across staggered mounts and keeps it stable on resize", () => {
    const observers: ResizeObserverCallbackEntry[] = []
    class FakeResizeObserver {
      entry: ResizeObserverCallbackEntry
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, target: null, disconnected: false }
        observers.push(this.entry)
      }
      observe(target: Element) {
        this.entry.target = target
      }
      unobserve() {}
      disconnect() {
        this.entry.disconnected = true
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)

    let fakeNow = 2500
    const timelineDescriptor = Object.getOwnPropertyDescriptor(document, "timeline")
    Object.defineProperty(document, "timeline", {
      configurable: true,
      get: () => ({ currentTime: fakeNow }),
    })

    try {
      const first = render(
        <SkeletonGroup data-testid="phase-a">
          <Skeleton className="h-4 w-24" />
        </SkeletonGroup>,
      )
      const groupA = first.getByTestId("phase-a")
      // 2500 % 1800 = 700 -> -700ms
      expect(groupA.style.getPropertyValue("--skeleton-phase-delay")).toBe("-700ms")

      // Advancing clock and resizing must NOT overwrite or restart phase on an already-mounted group.
      fakeNow = 3000
      mockRect(groupA, { left: 0, width: 320 })
      act(() => {
        observers[0]!.callback([], {} as ResizeObserver)
      })
      expect(groupA.style.getPropertyValue("--skeleton-phase-delay")).toBe("-700ms")

      // A second group mounted 500ms later gets -1200ms (3000 % 1800 = 1200), matching group A's live phase.
      const second = render(
        <SkeletonGroup data-testid="phase-b">
          <Skeleton className="h-4 w-24" />
        </SkeletonGroup>,
      )
      const groupB = second.getByTestId("phase-b")
      expect(groupB.style.getPropertyValue("--skeleton-phase-delay")).toBe("-1200ms")

      // Exact period boundary wraps cleanly to 0ms (never -1800ms or -0ms).
      fakeNow = 3600
      const third = render(
        <SkeletonGroup data-testid="phase-c">
          <Skeleton className="h-4 w-24" />
        </SkeletonGroup>,
      )
      expect(third.getByTestId("phase-c").style.getPropertyValue("--skeleton-phase-delay")).toBe("0ms")

      first.unmount()
      expect(groupA.style.getPropertyValue("--skeleton-phase-delay")).toBe("")
      second.unmount()
      third.unmount()
    } finally {
      if (timelineDescriptor) {
        Object.defineProperty(document, "timeline", timelineDescriptor)
      } else {
        Reflect.deleteProperty(document, "timeline")
      }
    }
  })
})
