import React, { useCallback, useLayoutEffect, useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import type { FlatItem } from "@/lib/community/message-list-items"
import {
  clearMessageListHeightCache,
  normalizeViewportWidthBucket,
  recordMeasuredItemSize,
  resolveItemSize,
} from "@/components/community/messages/message-list-height-cache"
import { useMessageListVirtualizer } from "./use-message-list-virtualizer"
import type { ScrollBridgeControl } from "./use-conversation-scroll"

const HEIGHT_CACHE = {
  normalizeViewportWidthBucket,
  recordMeasuredItemSize,
  resolveItemSize,
}

type MockRoInstance = {
  callback: ResizeObserverCallback
  targets: Set<Element>
}

const roInstances: MockRoInstance[] = []

class SilentResizeObserver implements ResizeObserver {
  private readonly record: MockRoInstance

  constructor(callback: ResizeObserverCallback) {
    this.record = { callback, targets: new Set() }
    roInstances.push(this.record)
  }

  observe(target: Element): void {
    this.record.targets.add(target)
  }

  unobserve(target: Element): void {
    this.record.targets.delete(target)
  }

  disconnect(): void {
    this.record.targets.clear()
  }
}

function makeMessageItem(id: string, seq: number, hasThread = false): FlatItem {
  return {
    kind: "message",
    key: `msg:${id}`,
    m: {
      id,
      type: "chat",
      seq,
      authorId: "demo-gus",
      content: `Message ${id}`,
      createdAt: "2026-10-21T01:00:00Z",
      grouped: false,
      ...(hasThread
        ? {
            thread: {
              id: "storybook-thread",
              name: "Project review",
              messageCount: 1,
              lastReplyAt: "2026-11-01T12:00:00Z",
            },
          }
        : {}),
    },
  }
}

function makeInitialItems(row2HasThread = false): FlatItem[] {
  return [
    { kind: "leading", key: "leading", hidden: false },
    { kind: "divider", key: "date:2026-10-21", dateLabel: "Oct 21, 2026", messageId: "general-0" },
    makeMessageItem("general-0", 1, row2HasThread),
    makeMessageItem("general-1", 2, false),
  ]
}

const rowHeightByKey = new Map<string, number>()
let scrollerSize = { width: 446, height: 700 }

function installScrollerMetrics(el: HTMLElement): void {
  Object.defineProperty(el, "clientWidth", { configurable: true, get: () => scrollerSize.width })
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => scrollerSize.height })
  Object.defineProperty(el, "offsetWidth", { configurable: true, get: () => scrollerSize.width })
  Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => scrollerSize.height })
  el.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: scrollerSize.width,
      bottom: scrollerSize.height,
      width: scrollerSize.width,
      height: scrollerSize.height,
      toJSON: () => ({}),
    }) as DOMRect
}

function VirtualListHarness({
  items,
  scrollBridgeControl,
}: {
  items: FlatItem[]
  scrollBridgeControl: ScrollBridgeControl
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const bindScroller = useCallback((node: HTMLDivElement | null) => {
    if (node) installScrollerMetrics(node)
    scrollRef.current = node
  }, [])
  const getScrollElement = useCallback(() => scrollRef.current, [])
  const virtualizer = useMessageListVirtualizer({
    getScrollElement,
    items,
    scopeKey: "test:demo-general",
    tailPaddingEnd: 0,
    heightCache: HEIGHT_CACHE,
    scrollBridgeControl,
  })

  const bindContainer = useCallback((node: HTMLDivElement | null) => {
    virtualizer.containerRef(node)
  }, [virtualizer])

  const rows = virtualizer.getVirtualItems()
  return (
    <div ref={bindScroller} data-testid="scroller">
      <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
        {rows.map((virtualRow) => {
          const item = items[virtualRow.index]
          if (!item) return null
          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              data-row-key={item.key}
              ref={virtualizer.measureElement}
              className="absolute left-0 w-full"
            >
              {item.kind === "message" ? item.m.content : item.key}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function createMockScrollBridgeControl(): ScrollBridgeControl {
  return {
    writeFencedScrollTop: vi.fn(),
    getMode: vi.fn(() => "following" as const),
    getAnchorKey: vi.fn(() => null),
    getAnchorId: vi.fn(() => null),
    getJumpTargetKey: vi.fn(() => null),
    shouldAdjustScrollPositionOnItemSizeChange: vi.fn(() => false),
    notifyTotalSizeChanged: vi.fn(),
    getPrependPinKey: vi.fn(() => null),
  }
}

function parsePx(value: string): number {
  return Number.parseFloat(value || "0")
}

function triggerScrollerResize(scroller: HTMLElement): void {
  for (const instance of roInstances) {
    if (instance.targets.has(scroller)) {
      instance.callback([], {} as ResizeObserver)
    }
  }
}

describe("useMessageListVirtualizer synchronous item-update measurement", () => {
  const originalResizeObserver = globalThis.ResizeObserver
  const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")

  beforeEach(() => {
    clearMessageListHeightCache()
    roInstances.length = 0
    scrollerSize = { width: 446, height: 700 }
    rowHeightByKey.clear()
    rowHeightByKey.set("leading", 194)
    rowHeightByKey.set("date:2026-10-21", 34)
    rowHeightByKey.set("msg:general-0", 117)
    rowHeightByKey.set("msg:general-1", 93)
    globalThis.ResizeObserver = SilentResizeObserver
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        const key = this.getAttribute("data-row-key")
        if (key) {
          return scrollerSize.width > 0 && scrollerSize.height > 0 ? (rowHeightByKey.get(key) ?? 72) : 0
        }
        return originalOffsetHeight?.get ? Number(originalOffsetHeight.get.call(this)) : 0
      },
    })
  })

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver
    if (originalOffsetHeight) {
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalOffsetHeight)
    }
    clearMessageListHeightCache()
  })

  it("synchronously shifts following rows when a mounted row grows on items update before ResizeObserver fires", () => {
    const control = createMockScrollBridgeControl()
    const view = render(<VirtualListHarness items={makeInitialItems(false)} scrollBridgeControl={control} />)

    const container = view.container.querySelector<HTMLElement>("[data-message-rows]")!
    const row2 = view.container.querySelector<HTMLElement>('[data-index="2"]')!
    const row3 = view.container.querySelector<HTMLElement>('[data-index="3"]')!

    expect(parsePx(row2.style.top)).toBe(228)
    expect(parsePx(row3.style.top)).toBe(345)
    expect(parsePx(container.style.height)).toBe(438)

    vi.mocked(control.notifyTotalSizeChanged).mockClear()
    vi.mocked(control.shouldAdjustScrollPositionOnItemSizeChange).mockClear()

    rowHeightByKey.set("msg:general-0", 151)
    view.rerender(<VirtualListHarness items={makeInitialItems(true)} scrollBridgeControl={control} />)

    expect(parsePx(row2.style.top)).toBe(228)
    expect(parsePx(row3.style.top)).toBe(379)
    expect(parsePx(row3.style.top)).toBeGreaterThanOrEqual(parsePx(row2.style.top) + 151)
    expect(parsePx(container.style.height)).toBe(472)
    expect(control.shouldAdjustScrollPositionOnItemSizeChange).toHaveBeenCalledTimes(1)
    expect(control.notifyTotalSizeChanged).toHaveBeenCalledTimes(1)
  })

  it("synchronously shifts following rows up when a mounted row shrinks on items update", () => {
    const control = createMockScrollBridgeControl()
    rowHeightByKey.set("msg:general-0", 151)
    const view = render(<VirtualListHarness items={makeInitialItems(true)} scrollBridgeControl={control} />)

    const container = view.container.querySelector<HTMLElement>("[data-message-rows]")!
    const row3 = view.container.querySelector<HTMLElement>('[data-index="3"]')!
    expect(parsePx(row3.style.top)).toBe(379)
    expect(parsePx(container.style.height)).toBe(472)

    rowHeightByKey.set("msg:general-0", 117)
    view.rerender(<VirtualListHarness items={makeInitialItems(false)} scrollBridgeControl={control} />)

    expect(parsePx(row3.style.top)).toBe(345)
    expect(parsePx(container.style.height)).toBe(438)
  })

  it("does not re-notify when items changes without any mounted row height change", () => {
    const control = createMockScrollBridgeControl()
    const view = render(<VirtualListHarness items={makeInitialItems(false)} scrollBridgeControl={control} />)

    vi.mocked(control.notifyTotalSizeChanged).mockClear()
    vi.mocked(control.shouldAdjustScrollPositionOnItemSizeChange).mockClear()

    view.rerender(<VirtualListHarness items={makeInitialItems(false)} scrollBridgeControl={control} />)

    expect(control.shouldAdjustScrollPositionOnItemSizeChange).not.toHaveBeenCalled()
    expect(control.notifyTotalSizeChanged).not.toHaveBeenCalled()
  })

  it("skips item-update re-measure while scroll container is hidden and re-measures on visibility restore", () => {
    const control = createMockScrollBridgeControl()
    const view = render(<VirtualListHarness items={makeInitialItems(false)} scrollBridgeControl={control} />)
    const scroller = view.getByTestId("scroller")
    const row3 = view.container.querySelector<HTMLElement>('[data-index="3"]')!
    expect(parsePx(row3.style.top)).toBe(345)

    scrollerSize = { width: 0, height: 0 }
    rowHeightByKey.set("msg:general-0", 151)
    view.rerender(<VirtualListHarness items={makeInitialItems(true)} scrollBridgeControl={control} />)
    expect(parsePx(row3.style.top)).toBe(345)

    scrollerSize = { width: 446, height: 700 }
    act(() => {
      triggerScrollerResize(scroller)
    })
    expect(parsePx(row3.style.top)).toBe(379)
  })

  it("preserves non-zero scrollTop when mounting onto an already-scrolled container and keeps scrollOffset synced on scroll", () => {
    const scroller = document.createElement("div")
    installScrollerMetrics(scroller)
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 20000 })
    scroller.scrollTop = 2400
    document.body.appendChild(scroller)

    const manyItems: FlatItem[] = Array.from({ length: 200 }, (_, i) => makeMessageItem(`row-${i}`, i + 1, false))
    const control = createMockScrollBridgeControl()
    vi.mocked(control.writeFencedScrollTop).mockImplementation((top) => {
      scroller.scrollTop = top
    })

    const virtualizerRef: { current: ReturnType<typeof useMessageListVirtualizer> | null } = { current: null }
    function MountedOnScrolledRoot({
      onVirtualizer,
    }: {
      onVirtualizer: (instance: ReturnType<typeof useMessageListVirtualizer>) => void
    }) {
      const getScrollElement = useCallback(() => scroller, [])
      const virtualizer = useMessageListVirtualizer({
        getScrollElement,
        items: manyItems,
        scopeKey: "test:pre-scrolled",
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
      })
      useLayoutEffect(() => {
        onVirtualizer(virtualizer)
      }, [onVirtualizer, virtualizer])
      const bindContainer = useCallback((node: HTMLDivElement | null) => {
        virtualizer.containerRef(node)
      }, [virtualizer])
      const rows = virtualizer.getVirtualItems()
      return (
        <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
          {rows.map((virtualRow) => {
            const item = manyItems[virtualRow.index]
            if (!item) return null
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                data-row-key={item.key}
                ref={virtualizer.measureElement}
                className="absolute left-0 w-full"
              >
                {item.key}
              </div>
            )
          })}
        </div>
      )
    }

    const captureVirtualizer = (instance: ReturnType<typeof useMessageListVirtualizer>) => {
      virtualizerRef.current = instance
    }
    const view = render(<MountedOnScrolledRoot onVirtualizer={captureVirtualizer} />, { container: scroller })
    try {
      expect(scroller.scrollTop).toBe(2400)
      expect(control.writeFencedScrollTop).not.toHaveBeenCalledWith(0, expect.anything())
      expect(virtualizerRef.current?.scrollOffset).toBe(2400)

      act(() => {
        scroller.scrollTop = 1800
        scroller.dispatchEvent(new Event("scroll"))
      })
      expect(virtualizerRef.current?.scrollOffset).toBe(1800)
    } finally {
      view.unmount()
      scroller.remove()
    }
  })

  it("anchors relative scroll adjustments to live root.scrollTop and resyncs stale virtualizer scrollOffset", () => {
    const scroller = document.createElement("div")
    installScrollerMetrics(scroller)
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => 20000 })
    scroller.scrollTop = 1000
    document.body.appendChild(scroller)

    const items = makeInitialItems(false)
    const control = createMockScrollBridgeControl()
    vi.mocked(control.shouldAdjustScrollPositionOnItemSizeChange).mockReturnValue(false)
    vi.mocked(control.writeFencedScrollTop).mockImplementation((top) => {
      scroller.scrollTop = top
    })

    const virtualizerRef: { current: ReturnType<typeof useMessageListVirtualizer> | null } = { current: null }
    function Harness({
      currentItems,
      onVirtualizer,
    }: {
      currentItems: FlatItem[]
      onVirtualizer: (instance: ReturnType<typeof useMessageListVirtualizer>) => void
    }) {
      const getScrollElement = useCallback(() => scroller, [])
      const virtualizer = useMessageListVirtualizer({
        getScrollElement,
        items: currentItems,
        scopeKey: "test:live-adjustment",
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
      })
      useLayoutEffect(() => {
        onVirtualizer(virtualizer)
      }, [onVirtualizer, virtualizer])
      const bindContainer = useCallback((node: HTMLDivElement | null) => {
        virtualizer.containerRef(node)
      }, [virtualizer])
      const rows = virtualizer.getVirtualItems()
      return (
        <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
          {rows.map((virtualRow) => {
            const item = currentItems[virtualRow.index]
            if (!item) return null
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                data-row-key={item.key}
                ref={virtualizer.measureElement}
                className="absolute left-0 w-full"
              >
                {item.key}
              </div>
            )
          })}
        </div>
      )
    }

    const captureVirtualizer = (instance: ReturnType<typeof useMessageListVirtualizer>) => {
      virtualizerRef.current = instance
    }
    const view = render(<Harness currentItems={items} onVirtualizer={captureVirtualizer} />, { container: scroller })
    try {
      expect(virtualizerRef.current?.scrollOffset).toBe(1000)

      vi.mocked(control.shouldAdjustScrollPositionOnItemSizeChange).mockReturnValue(true)
      scroller.scrollTop = 3500
      vi.mocked(control.writeFencedScrollTop).mockClear()

      rowHeightByKey.set("msg:general-0", 157)
      view.rerender(<Harness currentItems={makeInitialItems(true)} onVirtualizer={captureVirtualizer} />)

      expect(control.writeFencedScrollTop).toHaveBeenCalledWith(3540, undefined)
      expect(scroller.scrollTop).toBe(3540)
      expect(virtualizerRef.current?.scrollOffset).toBe(3540)
    } finally {
      view.unmount()
      scroller.remove()
    }
  })
})
