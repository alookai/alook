import React, { useCallback, useLayoutEffect, useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import {
  clearMessageListHeightCache,
  getCachedItemSize,
  getInitialObservedScrollRect,
  normalizeViewportWidthBucket,
  recordMeasuredItemSize,
  recordObservedScrollRect,
  resolveItemCacheKey,
  resolveItemSize,
} from "@/components/community/messages/list/message-list-height-cache"
import { createVirtualizerBridgeProxy, useMessageListVirtualizer } from "./use-message-list-virtualizer"
import type { ScrollBridgeControl } from "./use-conversation-scroll"

const HEIGHT_CACHE = {
  normalizeViewportWidthBucket,
  recordMeasuredItemSize,
  resolveItemSize,
  getCachedItemSize,
  getInitialObservedScrollRect,
  recordObservedScrollRect,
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
  const { virtualizer, measureRowElement } = useMessageListVirtualizer({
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
              ref={measureRowElement}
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

    const virtualizerRef: { current: ReturnType<typeof useMessageListVirtualizer>["virtualizer"] | null } = { current: null }
    function MountedOnScrolledRoot({
      onVirtualizer,
    }: {
      onVirtualizer: (instance: ReturnType<typeof useMessageListVirtualizer>["virtualizer"]) => void
    }) {
      const getScrollElement = useCallback(() => scroller, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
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
                ref={measureRowElement}
                className="absolute left-0 w-full"
              >
                {item.key}
              </div>
            )
          })}
        </div>
      )
    }

    const captureVirtualizer = (instance: ReturnType<typeof useMessageListVirtualizer>["virtualizer"]) => {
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

    const virtualizerRef: { current: ReturnType<typeof useMessageListVirtualizer>["virtualizer"] | null } = { current: null }
    function Harness({
      currentItems,
      onVirtualizer,
    }: {
      currentItems: FlatItem[]
      onVirtualizer: (instance: ReturnType<typeof useMessageListVirtualizer>["virtualizer"]) => void
    }) {
      const getScrollElement = useCallback(() => scroller, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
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
                ref={measureRowElement}
                className="absolute left-0 w-full"
              >
                {item.key}
              </div>
            )
          })}
        </div>
      )
    }

    const captureVirtualizer = (instance: ReturnType<typeof useMessageListVirtualizer>["virtualizer"]) => {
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

  it("batches commit size notification and skips layout reads for unchanged items", () => {
    const items: FlatItem[] = Array.from({ length: 40 }, (_, idx) => makeMessageItem(`m-${idx}`, idx + 1, false))
    scrollerSize = { width: 1120, height: 700 }
    for (const item of items) {
      rowHeightByKey.set(item.key, 90)
      recordMeasuredItemSize("test:demo-general", item.key, 90, 1120)
    }

    let rowOffsetHeightReads = 0
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        const key = this.getAttribute("data-row-key")
        if (key) {
          rowOffsetHeightReads += 1
          return rowHeightByKey.get(key) ?? 90
        }
        return originalOffsetHeight?.get ? Number(originalOffsetHeight.get.call(this)) : 0
      },
    })

    const control = createMockScrollBridgeControl()
    const view = render(<VirtualListHarness items={items} scrollBridgeControl={control} />)

    expect(control.notifyTotalSizeChanged).toHaveBeenCalledTimes(1)

    // Rerendering with a fresh array containing identical item objects skips DOM offsetHeight reads.
    const readsAfterMount = rowOffsetHeightReads
    view.rerender(<VirtualListHarness items={[...items]} scrollBridgeControl={control} />)
    expect(rowOffsetHeightReads).toBe(readsAfterMount)
  })

  it("reads every row offsetHeight at most once per batch before any style.top write on mount and width resize", () => {
    const items: FlatItem[] = Array.from({ length: 12 }, (_, idx) => makeMessageItem(`r-${idx}`, idx + 1, false))
    scrollerSize = { width: 960, height: 700 }
    for (const item of items) {
      rowHeightByKey.set(item.key, 84)
    }

    const opLog: Array<"read" | "write"> = []
    let rowReads = 0
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        const key = this.getAttribute("data-row-key")
        if (key) {
          rowReads += 1
          opLog.push("read")
          return rowHeightByKey.get(key) ?? 84
        }
        return originalOffsetHeight?.get ? Number(originalOffsetHeight.get.call(this)) : 0
      },
    })

    const originalTopDesc = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, "top")
    if (originalTopDesc?.set) {
      Object.defineProperty(CSSStyleDeclaration.prototype, "top", {
        configurable: true,
        get: originalTopDesc.get,
        set(this: CSSStyleDeclaration, value: string) {
          if (value) opLog.push("write")
          originalTopDesc.set!.call(this, value)
        },
      })
    }

    try {
      const control = createMockScrollBridgeControl()
      const view = render(<VirtualListHarness items={items} scrollBridgeControl={control} />)
      const scroller = view.getByTestId("scroller")
      const mountedCount = view.container.querySelectorAll<HTMLElement>("[data-index]").length

      // Initial mount: one offsetHeight read per mounted row, with zero reads after writes start.
      expect(rowReads).toBe(mountedCount)
      const firstMountWrite = opLog.indexOf("write")
      if (firstMountWrite !== -1) {
        expect(opLog.slice(firstMountWrite)).not.toContain("read")
      }

      // Width-bucket resize (e.g. opening the thread split panel): pure read pass then pure write pass.
      opLog.length = 0
      rowReads = 0
      scrollerSize = { width: 520, height: 700 }
      for (const item of items) {
        rowHeightByKey.set(item.key, 108)
      }
      act(() => {
        triggerScrollerResize(scroller)
      })

      expect(rowReads).toBe(mountedCount)
      const firstResizeWrite = opLog.indexOf("write")
      if (firstResizeWrite !== -1) {
        expect(opLog.slice(firstResizeWrite)).not.toContain("read")
      }
      const row2 = view.container.querySelector<HTMLElement>('[data-index="2"]')!
      expect(parsePx(row2.style.top)).toBe(216)
    } finally {
      if (originalTopDesc) {
        Object.defineProperty(CSSStyleDeclaration.prototype, "top", originalTopDesc)
      }
    }
  })

  it("mounts warm cached scopes directly at the tail unless an initial position target is requested", () => {
    const scopeKey = "test:warm-tail"
    const manyItems: FlatItem[] = Array.from({ length: 40 }, (_, i) => makeMessageItem(`warm-${i}`, i + 1, false))
    for (const item of manyItems) {
      rowHeightByKey.set(item.key, 100)
      recordMeasuredItemSize(scopeKey, resolveItemCacheKey(item)!, 100, 446)
    }
    recordObservedScrollRect(scopeKey, 446, 700)

    const control = createMockScrollBridgeControl()
    function WarmHarness({ hasInitialPositionTarget }: { hasInitialPositionTarget: boolean }) {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) installScrollerMetrics(node)
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
        getScrollElement,
        items: manyItems,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
        hasInitialPositionTarget,
      })
      const bindContainer = useCallback((node: HTMLDivElement | null) => {
        virtualizer.containerRef(node)
      }, [virtualizer])
      const rows = virtualizer.getVirtualItems()
      return (
        <div ref={bindScroller} data-testid="scroller" style={{ overflow: "auto", height: 700, width: 446 }}>
          <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
            {rows.map((virtualRow) => {
              const item = manyItems[virtualRow.index]
              if (!item) return null
              return (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  data-row-key={item.key}
                  ref={measureRowElement}
                  className="absolute left-0 w-full"
                >
                  {item.key}
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    const warmView = render(<WarmHarness hasInitialPositionTarget={false} />)
    expect(warmView.container.querySelector('[data-index="39"]')).not.toBeNull()
    expect(warmView.container.querySelector('[data-index="0"]')).toBeNull()
    warmView.unmount()

    let warmRowOffsetHeightReads = 0
    const prevOffsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.getAttribute("data-row-key")) warmRowOffsetHeightReads += 1
        return prevOffsetDesc?.get ? Number(prevOffsetDesc.get.call(this)) : 0
      },
    })
    try {
      const zeroReadWarmView = render(<WarmHarness hasInitialPositionTarget={false} />)
      expect(warmRowOffsetHeightReads).toBe(0)
      zeroReadWarmView.unmount()

      // Even when items start empty on Render 1, a warm scope's first row batch
      // (including hidden 0px leading) skips offsetHeight reads.
      function DelayedBatchHarness({ delayedItems }: { delayedItems: FlatItem[] }) {
        const scrollerRef = useRef<HTMLDivElement | null>(null)
        const bindScroller = useCallback((node: HTMLDivElement | null) => {
          if (node) installScrollerMetrics(node)
          scrollerRef.current = node
        }, [])
        const getScrollElement = useCallback(() => scrollerRef.current, [])
        const { virtualizer, measureRowElement } = useMessageListVirtualizer({
          getScrollElement,
          items: delayedItems,
          scopeKey,
          tailPaddingEnd: 0,
          heightCache: HEIGHT_CACHE,
          scrollBridgeControl: control,
        })
        const bindContainer = useCallback((node: HTMLDivElement | null) => {
          virtualizer.containerRef(node)
        }, [virtualizer])
        const rows = virtualizer.getVirtualItems()
        return (
          <div ref={bindScroller} data-testid="scroller" style={{ overflow: "auto", height: 700, width: 446 }}>
            <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
              {rows.map((virtualRow) => {
                const item = delayedItems[virtualRow.index]
                if (!item) return null
                return (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    data-row-key={item.key}
                    ref={measureRowElement}
                    className="absolute left-0 w-full"
                  >
                    {item.key}
                  </div>
                )
              })}
            </div>
          </div>
        )
      }
      const delayedItemsWithHiddenLeading: FlatItem[] = [
        { kind: "leading", key: "rail:leading", hidden: true },
        ...manyItems,
      ]
      const delayedView = render(<DelayedBatchHarness delayedItems={[]} />)
      delayedView.rerender(<DelayedBatchHarness delayedItems={delayedItemsWithHiddenLeading} />)
      expect(warmRowOffsetHeightReads).toBe(0)
      delayedView.unmount()
    } finally {
      if (prevOffsetDesc) {
        Object.defineProperty(HTMLElement.prototype, "offsetHeight", prevOffsetDesc)
      }
    }

    const targetedView = render(<WarmHarness hasInitialPositionTarget={true} />)
    expect(targetedView.container.querySelector('[data-index="0"]')).not.toBeNull()
    expect(targetedView.container.querySelector('[data-index="39"]')).toBeNull()
    targetedView.unmount()
  })

  it("seeds warm observeRect without synchronous clientWidth/clientHeight reads and updates from ResizeObserver contentRect", () => {
    const scopeKey = "test:warm-observe-rect"
    recordObservedScrollRect(scopeKey, 446, 700)
    const stableItems = makeInitialItems(false)
    const lastMessage = stableItems.findLast((item) => item.kind === "message")!
    recordMeasuredItemSize(scopeKey, resolveItemCacheKey(lastMessage)!, 93, 446)
    const control = createMockScrollBridgeControl()
    let scrollerClientWidthReads = 0

    function CountingWarmHarness() {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) {
          Object.defineProperty(node, "clientWidth", {
            configurable: true,
            get: () => {
              scrollerClientWidthReads += 1
              return scrollerSize.width
            },
          })
          Object.defineProperty(node, "clientHeight", {
            configurable: true,
            get: () => scrollerSize.height,
          })
        }
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
        getScrollElement,
        items: stableItems,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
      })
      const bindContainer = useCallback((node: HTMLDivElement | null) => {
        virtualizer.containerRef(node)
      }, [virtualizer])
      const rows = virtualizer.getVirtualItems()
      return (
        <div ref={bindScroller} data-testid="scroller">
          <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
            {rows.map((virtualRow) => {
              const item = stableItems[virtualRow.index]
              if (!item) return null
              return (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  data-row-key={item.key}
                  ref={measureRowElement}
                  className="absolute left-0 w-full"
                >
                  {item.key}
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id)
    })

    try {
      const view = render(<CountingWarmHarness />)
      expect(scrollerClientWidthReads).toBe(0)

      const scroller = view.getByTestId("scroller")
      // On Frame 1, warm virtualizer defers attaching scrollElement until rAF
      // so `_willUpdate()` skips synchronous scrollTop / scrollHeight reads.
      expect(roInstances.find((inst) => inst.targets.has(scroller))).toBeUndefined()

      act(() => {
        const queued = [...rafCallbacks.values()]
        rafCallbacks.clear()
        for (const cb of queued) cb(performance.now())
      })
      expect(scrollerClientWidthReads).toBe(0)

      const observerRecord = roInstances.find((inst) => inst.targets.has(scroller))
      expect(observerRecord).toBeDefined()

      act(() => {
        observerRecord!.callback(
          [{ target: scroller, contentRect: { width: 446, height: 700 } as DOMRectReadOnly } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      })
      expect(scrollerClientWidthReads).toBe(0)

      act(() => {
        observerRecord!.callback(
          [{ target: scroller, contentRect: { width: 0, height: 0 } as DOMRectReadOnly } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      })
      act(() => {
        observerRecord!.callback(
          [{ target: scroller, contentRect: { width: 640, height: 720 } as DOMRectReadOnly } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      })
      expect(getInitialObservedScrollRect(scopeKey)).toMatchObject({ width: 640, height: 720 })
      view.unmount()

      // Unmounting before the deferred rAF fires cancels the pending frame cleanly.
      const cancelledView = render(<CountingWarmHarness />)
      cancelledView.unmount()
      expect(cancelRafSpy).toHaveBeenCalled()
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it("keeps cold scopes at top while pre-positioning rows during commit, and mounts warm cached scopes at tail", () => {
    recordObservedScrollRect("test:other-mobile-channel", 390, 700)
    const coldScopeKey = "test:cold-mobile-channel"
    const warmScopeKey = "test:warm-mobile-channel"
    const manyItems: FlatItem[] = Array.from({ length: 40 }, (_, i) => makeMessageItem(`m-${i}`, i + 1))
    recordObservedScrollRect(warmScopeKey, 390, 700)
    for (const item of manyItems) {
      recordMeasuredItemSize(warmScopeKey, resolveItemCacheKey(item)!, 64, 390)
    }
    const control = createMockScrollBridgeControl()
    let prePositionedDuringRef = 0
    let preLayoutTops: string[] = []

    function PrepositionHarness({
      scopeKey,
      hasInitialPositionTarget,
    }: {
      scopeKey: string
      hasInitialPositionTarget: boolean
    }) {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) installScrollerMetrics(node)
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
        getScrollElement,
        items: manyItems,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
        hasInitialPositionTarget,
      })
      const bindContainer = useCallback((node: HTMLDivElement | null) => {
        virtualizer.containerRef(node)
      }, [virtualizer])
      const bindRow = useCallback((node: HTMLElement | null) => {
        measureRowElement(node)
        if (node && node.style.top !== "") {
          prePositionedDuringRef += 1
        }
      }, [measureRowElement])
      useLayoutEffect(() => {
        preLayoutTops = Array.from(
          scrollerRef.current?.querySelectorAll<HTMLElement>("[data-index]") ?? [],
        ).map((el) => el.style.top)
      }, [])
      const rows = virtualizer.getVirtualItems()
      return (
        <div ref={bindScroller} data-testid="scroller" style={{ overflow: "auto", height: 700, width: 390 }}>
          <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
            {rows.map((virtualRow) => {
              const item = manyItems[virtualRow.index]
              if (!item) return null
              return (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  data-row-key={item.key}
                  ref={bindRow}
                  className="absolute left-0 w-full"
                >
                  {item.key}
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    const coldView = render(<PrepositionHarness scopeKey={coldScopeKey} hasInitialPositionTarget={false} />)
    expect(coldView.container.querySelector('[data-index="0"]')).not.toBeNull()
    expect(coldView.container.querySelector('[data-index="39"]')).toBeNull()
    expect(prePositionedDuringRef).toBeGreaterThan(0)
    expect(preLayoutTops.length).toBeGreaterThan(0)
    expect(preLayoutTops.every((top) => top.endsWith("px"))).toBe(true)
    coldView.unmount()

    prePositionedDuringRef = 0
    preLayoutTops = []
    const warmView = render(<PrepositionHarness scopeKey={warmScopeKey} hasInitialPositionTarget={false} />)
    expect(warmView.container.querySelector('[data-index="39"]')).not.toBeNull()
    expect(warmView.container.querySelector('[data-index="0"]')).toBeNull()
    expect(prePositionedDuringRef).toBeGreaterThan(0)
    expect(preLayoutTops.length).toBeGreaterThan(0)
    expect(preLayoutTops.every((top) => top.endsWith("px"))).toBe(true)
    warmView.unmount()

    const targetedView = render(<PrepositionHarness scopeKey={warmScopeKey} hasInitialPositionTarget={true} />)
    expect(targetedView.container.querySelector('[data-index="0"]')).not.toBeNull()
    expect(targetedView.container.querySelector('[data-index="39"]')).toBeNull()
    targetedView.unmount()
  })

  it("reuses cached warm-mount row heights without offsetHeight reads while measuring uncached rows accurately", () => {
    const scopeKey = "test:warm-mixed-cached-uncached"
    const items: FlatItem[] = [
      makeMessageItem("m-cached", 1),
      makeMessageItem("m-uncached", 2),
    ]
    recordObservedScrollRect(scopeKey, 480, 640)
    recordMeasuredItemSize(scopeKey, resolveItemCacheKey(items[0]!)!, 92, 480)

    const offsetHeightReadsByIndex = new Map<number, number>()
    const control = createMockScrollBridgeControl()

    function MixedWarmHarness() {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) installScrollerMetrics(node)
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
        getScrollElement,
        items,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
      })
      const bindContainer = useCallback((node: HTMLDivElement | null) => {
        virtualizer.containerRef(node)
      }, [virtualizer])
      const bindRow = useCallback((node: HTMLElement | null) => {
        if (node) {
          const idx = Number(node.getAttribute("data-index"))
          Object.defineProperty(node, "offsetHeight", {
            configurable: true,
            get() {
              offsetHeightReadsByIndex.set(idx, (offsetHeightReadsByIndex.get(idx) ?? 0) + 1)
              return idx === 0 ? 92 : 118
            },
          })
        }
        measureRowElement(node)
      }, [measureRowElement])
      const rows = virtualizer.getVirtualItems()
      return (
        <div ref={bindScroller} data-testid="scroller" style={{ overflow: "auto", height: 640, width: 480 }}>
          <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
            {rows.map((row) => (
              <div key={row.key} data-index={row.index} ref={bindRow}>
                {items[row.index]?.key}
              </div>
            ))}
          </div>
        </div>
      )
    }

    const view = render(<MixedWarmHarness />)
    expect(offsetHeightReadsByIndex.get(0) ?? 0).toBe(0)
    expect(offsetHeightReadsByIndex.get(1) ?? 0).toBeGreaterThan(0)
    expect(HEIGHT_CACHE.getCachedItemSize?.(scopeKey, items[1]!.key, 480)).toBe(118)
    view.unmount()
  })

  it("does not drop warm tail rows on deferred scroll attach while initial tail entry is still pending", () => {
    const scopeKey = "test:warm-tail-pending-guard"
    const manyItems: FlatItem[] = Array.from({ length: 40 }, (_, i) => makeMessageItem(`guard-${i}`, i + 1, false))
    for (const item of manyItems) {
      rowHeightByKey.set(item.key, 100)
      recordMeasuredItemSize(scopeKey, resolveItemCacheKey(item)!, 100, 446)
    }
    recordObservedScrollRect(scopeKey, 446, 700)

    let pendingTail = true
    const control: ScrollBridgeControl = {
      ...createMockScrollBridgeControl(),
      isInitialTailPending: vi.fn(() => pendingTail),
    }

    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id)
    })

    function GuardHarness() {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) installScrollerMetrics(node)
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
        getScrollElement,
        items: manyItems,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
      })
      const bindContainer = useCallback((node: HTMLDivElement | null) => {
        virtualizer.containerRef(node)
      }, [virtualizer])
      const rows = virtualizer.getVirtualItems()
      return (
        <div ref={bindScroller} data-testid="scroller" style={{ overflow: "auto", height: 700, width: 446 }}>
          <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
            {rows.map((virtualRow) => {
              const item = manyItems[virtualRow.index]
              if (!item) return null
              return (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  data-row-key={item.key}
                  ref={measureRowElement}
                  className="absolute left-0 w-full"
                >
                  {item.key}
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    try {
      const view = render(<GuardHarness />)
      expect(view.container.querySelector('[data-index="39"]')).not.toBeNull()
      expect(view.container.querySelector('[data-index="0"]')).toBeNull()

      // Flush deferred rAF while scroller.scrollTop is still 0 and initial tail entry is pending.
      act(() => {
        const queued = [...rafCallbacks.values()]
        rafCallbacks.clear()
        for (const cb of queued) cb(performance.now())
      })

      // Tail rows must stay mounted instead of flashing back to index 0.
      expect(view.container.querySelector('[data-index="39"]')).not.toBeNull()
      expect(view.container.querySelector('[data-index="0"]')).toBeNull()

      // Once initial tail entry finishes, real scroll-to-top events sync normally.
      pendingTail = false
      const scroller = view.getByTestId("scroller")
      act(() => {
        scroller.scrollTop = 0
        scroller.dispatchEvent(new Event("scroll"))
      })
      expect(view.container.querySelector('[data-index="0"]')).not.toBeNull()
      view.unmount()
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it("attaches immediately on non-exact fallback rect and switches width bucket via bridgeProxy.syncObservedRect", () => {
    recordObservedScrollRect("test:other-full-scope", 900, 700)
    const fallbackScope = "test:fallback-unseen-scope"
    const items = makeInitialItems(false)
    const control = createMockScrollBridgeControl()

    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id)
    })

    const bridgeProxy = createVirtualizerBridgeProxy()
    function ScopeHarness({ scopeKey }: { scopeKey: string }) {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) installScrollerMetrics(node)
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
        getScrollElement,
        items,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
        bridgeProxy,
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
                  ref={measureRowElement}
                  className="absolute left-0 w-full"
                >
                  {item.key}
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    try {
      // Non-exact fallback rect attaches scrollElement immediately on Frame 1 (ResizeObserver present before rAF).
      const fallbackView = render(<ScopeHarness scopeKey={fallbackScope} />)
      const fallbackScroller = fallbackView.getByTestId("scroller")
      expect(roInstances.find((inst) => inst.targets.has(fallbackScroller))).toBeDefined()
      fallbackView.unmount()

      // Exact warm scope defers attach on Frame 1, and syncObservedRect switches width bucket & attaches immediately.
      const warmScope = "test:exact-warm-sync-rect"
      recordObservedScrollRect(warmScope, 446, 700)
      recordMeasuredItemSize(warmScope, resolveItemCacheKey(items[items.length - 1]!)!, 93, 446)
      const warmView = render(<ScopeHarness scopeKey={warmScope} />)
      const warmScroller = warmView.getByTestId("scroller")
      expect(roInstances.find((inst) => inst.targets.has(warmScroller))).toBeUndefined()

      scrollerSize = { width: 920, height: 700 }
      act(() => {
        bridgeProxy.syncObservedRect?.(920, 700)
      })
      expect(roInstances.find((inst) => inst.targets.has(warmScroller))).toBeDefined()
      expect(getInitialObservedScrollRect(warmScope)).toMatchObject({ width: 920, height: 700, exact: true })
      warmView.unmount()
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it("skips redundant scroller clientWidth reads on width toggles, uses live row heights on resize, and records matching ResizeObserver sizes", () => {
    const scopeKey = "test:warm-width-toggle-live-resize"
    const items = makeInitialItems(false)
    for (const item of items) {
      recordMeasuredItemSize(scopeKey, item.key, 96, 446)
      // Seed a stale/smaller cached size at 920px to prove widthBucketChanged
      // reads live row heights instead of overwriting with stale cached heights.
      recordMeasuredItemSize(scopeKey, item.key, 48, 920)
    }
    recordObservedScrollRect(scopeKey, 446, 700)
    scrollerSize = { width: 446, height: 700 }
    const control = createMockScrollBridgeControl()

    let scrollerClientWidthReads = 0
    const prevOffsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        const key = this.getAttribute("data-row-key")
        if (key) return scrollerSize.width === 920 ? 120 : 96
        return prevOffsetDesc?.get ? Number(prevOffsetDesc.get.call(this)) : 0
      },
    })

    function Harness() {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) {
          installScrollerMetrics(node)
          Object.defineProperty(node, "clientWidth", {
            configurable: true,
            get: () => {
              scrollerClientWidthReads += 1
              return scrollerSize.width
            },
          })
        }
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
        getScrollElement,
        items,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
        deferWarmScrollAttach: false,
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
                  ref={measureRowElement}
                  className="absolute left-0 w-full"
                >
                  {item.key}
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    const view = render(<Harness />)
    try {
      const scroller = view.getByTestId("scroller")
      const scrollerRo = roInstances.find((inst) => inst.targets.has(scroller))
      expect(scrollerRo).toBeDefined()

      // Toggle width 446 -> 920: skips redundant scroller clientWidth read and uses live 120px height (not stale 48px cache).
      scrollerClientWidthReads = 0
      scrollerSize = { width: 920, height: 700 }
      act(() => {
        scrollerRo!.callback(
          [{ target: scroller, contentRect: { width: 920, height: 700 } } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      })
      expect(scrollerClientWidthReads).toBe(0)
      const firstRow = view.container.querySelector<HTMLElement>("[data-row-key]")!
      const secondRow = view.container.querySelectorAll<HTMLElement>("[data-row-key]")[1]!
      expect(getCachedItemSize(scopeKey, firstRow.getAttribute("data-row-key")!, 920)).toBe(120)
      expect(Number.parseFloat(secondRow.style.top)).toBeGreaterThanOrEqual(120)

      scrollerSize = { width: 446, height: 700 }
      act(() => {
        scrollerRo!.callback(
          [{ target: scroller, contentRect: { width: 446, height: 700 } } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      })
      expect(scrollerClientWidthReads).toBe(0)

      // ResizeObserver row measurements matching the existing size still populate
      // the height cache immediately even when TanStack Virtual skips onChange.
      const rowNode = view.container.querySelector<HTMLElement>("[data-row-key]")!
      const rowKey = rowNode.getAttribute("data-row-key")!
      const rowRo = roInstances.find((inst) => inst.targets.has(rowNode))
      expect(rowRo).toBeDefined()
      clearMessageListHeightCache()
      expect(getCachedItemSize(scopeKey, rowKey, 446)).toBeUndefined()
      act(() => {
        rowRo!.callback(
          [{ target: rowNode, borderBoxSize: [{ blockSize: 96, inlineSize: 446 }] } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      })
      expect(getCachedItemSize(scopeKey, rowKey, 446)).toBe(96)
    } finally {
      view.unmount()
      if (prevOffsetDesc) {
        Object.defineProperty(HTMLElement.prototype, "offsetHeight", prevOffsetDesc)
      }
    }
  })

  it("re-measures rail:leading across hidden (0px), loading (56px), hero (150px), and back to hidden (0px) without stale cache bleed", () => {
    const scopeKey = "test:leading-transitions"
    let leadingLiveHeight = 0
    const prevOffsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        const el = this as HTMLElement
        const key = el.getAttribute("data-row-key")
        if (key === "rail:leading") return leadingLiveHeight
        if (key) return 60
        return 700
      },
    })

    const control = createMockScrollBridgeControl()
    let latestVirtualizer: ReturnType<typeof useMessageListVirtualizer>["virtualizer"] | null = null

    function LeadingHarness({ items }: { items: FlatItem[] }) {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) {
          Object.defineProperty(node, "clientWidth", { configurable: true, get: () => 640 })
          Object.defineProperty(node, "clientHeight", { configurable: true, get: () => 700 })
        }
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
        getScrollElement,
        items,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
        deferWarmScrollAttach: false,
      })
      useLayoutEffect(() => {
        latestVirtualizer = virtualizer
      }, [virtualizer])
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
                  ref={measureRowElement}
                  className="absolute left-0 w-full"
                >
                  {item.kind === "leading" && item.hidden ? null : item.key}
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    const baseMessages = makeInitialItems(false).filter((item) => item.kind !== "leading")
    const makeList = (leading: Extract<FlatItem, { kind: "leading" }>): FlatItem[] => [leading, ...baseMessages]

    const view = render(<LeadingHarness items={makeList({ kind: "leading", key: "rail:leading", hidden: true, leadingState: "hidden" })} />)
    try {
      expect(latestVirtualizer!.measurementsCache[0]?.size).toBe(0)
      expect(getCachedItemSize(scopeKey, "rail:leading", 640)).toBeUndefined()

      leadingLiveHeight = 56
      view.rerender(<LeadingHarness items={makeList({ kind: "leading", key: "rail:leading", leadingState: "loading" })} />)
      expect(latestVirtualizer!.measurementsCache[0]?.size).toBe(56)
      expect(getCachedItemSize(scopeKey, "rail:leading:loading", 640)).toBe(56)
      expect(getCachedItemSize(scopeKey, "rail:leading", 640)).toBeUndefined()

      leadingLiveHeight = 150
      view.rerender(<LeadingHarness items={makeList({ kind: "leading", key: "rail:leading", leadingState: "hero" })} />)
      expect(latestVirtualizer!.measurementsCache[0]?.size).toBe(150)
      expect(getCachedItemSize(scopeKey, "rail:leading", 640)).toBe(150)
      expect(getCachedItemSize(scopeKey, "rail:leading:loading", 640)).toBe(56)

      leadingLiveHeight = 0
      view.rerender(<LeadingHarness items={makeList({ kind: "leading", key: "rail:leading", hidden: true, leadingState: "hidden" })} />)
      expect(latestVirtualizer!.measurementsCache[0]?.size).toBe(0)
    } finally {
      view.unmount()
      if (prevOffsetDesc) {
        Object.defineProperty(HTMLElement.prototype, "offsetHeight", prevOffsetDesc)
      }
    }
  })

  it("measures live mutated heights on warm mount instead of reusing stale pre-mutation cache entries and overwrites slots in place", () => {
    const scopeKey = "test:warm-structural-cache-key"
    const tailId = "msg-tail"
    const tailKey = `msg:id:${tailId}`
    const plainTailItem: FlatItem = {
      kind: "message",
      key: tailKey,
      m: {
        id: tailId,
        type: "chat",
        authorId: "u1",
        authorName: "Alice",
        content: "Tail message before mutation",
        grouped: false,
      },
    }
    const plainTailCacheKey = resolveItemCacheKey(plainTailItem)!
    recordObservedScrollRect(scopeKey, 390, 700)
    recordMeasuredItemSize(scopeKey, plainTailCacheKey, 64, 390)

    let liveTailHeight = 96
    const prevOffsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        const el = this as HTMLElement
        const key = el.getAttribute("data-row-key")
        if (key === tailKey) return liveTailHeight
        if (key) return 64
        return 700
      },
    })

    const control = createMockScrollBridgeControl()
    let latestVirtualizer: ReturnType<typeof useMessageListVirtualizer>["virtualizer"] | null = null

    function WarmMutationHarness({ items }: { items: FlatItem[] }) {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) {
          Object.defineProperty(node, "clientWidth", { configurable: true, get: () => 390 })
          Object.defineProperty(node, "clientHeight", { configurable: true, get: () => 700 })
        }
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
        getScrollElement,
        items,
        scopeKey,
        tailPaddingEnd: 32,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
        deferWarmScrollAttach: false,
      })
      useLayoutEffect(() => {
        latestVirtualizer = virtualizer
      }, [virtualizer])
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
                  ref={measureRowElement}
                  className="absolute left-0 w-full"
                >
                  {item.key}
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    const mutations: Array<{ label: string; item: FlatItem; liveHeight: number }> = [
      {
        label: "thread added",
        liveHeight: 96,
        item: {
          kind: "message",
          key: tailKey,
          m: {
            ...plainTailItem.m,
            thread: { id: "th-tail", name: "New thread", messageCount: 1, lastReplyAt: "2026-01-01T00:00:00Z" },
          },
        },
      },
      {
        label: "reactions added",
        liveHeight: 128,
        item: {
          kind: "message",
          key: tailKey,
          m: {
            ...plainTailItem.m,
            reactions: [{ emoji: "👍", count: 1, me: true, userIds: ["u1"] }],
          },
        },
      },
      {
        label: "content edited",
        liveHeight: 142,
        item: {
          kind: "message",
          key: tailKey,
          m: {
            ...plainTailItem.m,
            content: "Expanded edited content\nLine 2\nLine 3",
          },
        },
      },
      {
        label: "soft-deleted tombstone",
        liveHeight: 74,
        item: {
          kind: "message",
          key: tailKey,
          m: {
            ...plainTailItem.m,
            deletedAt: "2026-01-02T00:00:00Z",
            thread: { id: "th-tail", name: "New thread", messageCount: 1, lastReplyAt: "2026-01-01T00:00:00Z" },
          },
        },
      },
      {
        label: "grouped toggled",
        liveHeight: 52,
        item: {
          kind: "message",
          key: tailKey,
          paddingTop: 4,
          m: {
            ...plainTailItem.m,
            grouped: true,
          },
        },
      },
      {
        label: "embed unfurled",
        liveHeight: 224,
        item: {
          kind: "message",
          key: tailKey,
          m: {
            ...plainTailItem.m,
            embeds: [{ title: "Release Notes", image: { url: "https://example.com/release.png" } }],
          },
        },
      },
      {
        label: "decision card answered",
        liveHeight: 164,
        item: {
          kind: "message",
          key: tailKey,
          m: {
            ...plainTailItem.m,
            type: "question",
            decisionCard: {
              kind: "decision_card",
              version: 1,
              assignees: [],
              questions: [{ id: "q1", question: "Ship?", multiSelect: false, allowOther: false, options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }] }],
              respondedUserIds: ["u1"],
            },
          },
        },
      },
      {
        label: "fold expanded",
        liveHeight: 38,
        item: {
          kind: "private_event_fold",
          key: tailKey,
          groupId: "g1",
          count: 4,
          expanded: true,
        },
      },
    ]

    try {
      let prevKey = plainTailCacheKey
      for (const { label, item, liveHeight } of mutations) {
        liveTailHeight = liveHeight
        const view = render(<WarmMutationHarness items={[item]} />)
        try {
          expect(latestVirtualizer!.measurementsCache[0]?.size, label).toBe(liveHeight)
          const currentKey = resolveItemCacheKey(item)!
          expect(getCachedItemSize(scopeKey, currentKey, 390), label).toBe(liveHeight)
          expect(getCachedItemSize(scopeKey, tailKey, 390), label).toBe(liveHeight)
          // Stale previous structural fingerprint was replaced in place rather than retained.
          expect(getCachedItemSize(scopeKey, prevKey, 390), label).toBeUndefined()
          prevKey = currentKey
        } finally {
          view.unmount()
        }
      }
    } finally {
      if (prevOffsetDesc) {
        Object.defineProperty(HTMLElement.prototype, "offsetHeight", prevOffsetDesc)
      }
    }
  })

  it("seeds live multi-line tall tail arrivals without synchronous offsetHeight reads and settles to exact height via ResizeObserver", () => {
    const scopeKey = "test:live-tall-tail-arrival"
    const initialItems: FlatItem[] = [
      makeMessageItem("m-1", 1),
      makeMessageItem("m-2", 2),
    ]
    const tallTailItem = makeMessageItem("m-tall-3", 3)
    recordObservedScrollRect(scopeKey, 480, 640)
    recordMeasuredItemSize(scopeKey, resolveItemCacheKey(initialItems[0]!)!, 92, 480)
    recordMeasuredItemSize(scopeKey, resolveItemCacheKey(initialItems[1]!)!, 92, 480)

    const offsetHeightReadsByIndex = new Map<number, number>()
    const observedRows = new Map<HTMLElement, ResizeObserverCallback>()
    const PrevRO = globalThis.ResizeObserver
    class CapturingResizeObserver implements ResizeObserver {
      private readonly cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe(target: Element) { observedRows.set(target as HTMLElement, this.cb) }
      unobserve(target: Element) { observedRows.delete(target as HTMLElement) }
      disconnect() { observedRows.clear() }
    }
    globalThis.ResizeObserver = CapturingResizeObserver

    const control = createMockScrollBridgeControl()
    const virtualizerBox: { current: ReturnType<typeof useMessageListVirtualizer>["virtualizer"] | null } = { current: null }

    function LiveTailHarness({
      items,
      onVirtualizer,
    }: {
      items: FlatItem[]
      onVirtualizer: (instance: ReturnType<typeof useMessageListVirtualizer>["virtualizer"]) => void
    }) {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) installScrollerMetrics(node)
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer, measureRowElement } = useMessageListVirtualizer({
        getScrollElement,
        items,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
        deferWarmScrollAttach: false,
      })
      useLayoutEffect(() => {
        onVirtualizer(virtualizer)
      }, [onVirtualizer, virtualizer])
      const bindContainer = useCallback((node: HTMLDivElement | null) => {
        virtualizer.containerRef(node)
      }, [virtualizer])
      const bindRow = useCallback((node: HTMLElement | null) => {
        if (node) {
          const idx = Number(node.getAttribute("data-index"))
          Object.defineProperty(node, "offsetHeight", {
            configurable: true,
            get() {
              offsetHeightReadsByIndex.set(idx, (offsetHeightReadsByIndex.get(idx) ?? 0) + 1)
              return idx === 2 ? 220 : 92
            },
          })
        }
        measureRowElement(node)
      }, [measureRowElement])
      const rows = virtualizer.getVirtualItems()
      return (
        <div ref={bindScroller} data-testid="scroller" style={{ overflow: "auto", height: 640, width: 480 }}>
          <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
            {rows.map((row) => (
              <div key={row.key} data-index={row.index} ref={bindRow}>
                {items[row.index]?.key}
              </div>
            ))}
          </div>
        </div>
      )
    }

    const captureVirtualizer = (instance: ReturnType<typeof useMessageListVirtualizer>["virtualizer"]) => {
      virtualizerBox.current = instance
    }

    try {
      const view = render(<LiveTailHarness items={initialItems} onVirtualizer={captureVirtualizer} />)
      offsetHeightReadsByIndex.clear()
      vi.mocked(control.writeFencedScrollTop).mockClear()

      view.rerender(<LiveTailHarness items={[...initialItems, tallTailItem]} onVirtualizer={captureVirtualizer} />)
      // Zero synchronous offsetHeight forced layout read on newly appended tail row!
      expect(offsetHeightReadsByIndex.get(2) ?? 0).toBe(0)
      // Estimate must NOT pollute the height cache before ResizeObserver fires.
      expect(HEIGHT_CACHE.getCachedItemSize?.(scopeKey, resolveItemCacheKey(tallTailItem)!, 480)).toBeUndefined()

      const tailNode = view.container.querySelector<HTMLElement>('[data-index="2"]')!
      expect(tailNode).not.toBeNull()
      const rowCb = observedRows.get(tailNode)
      expect(rowCb).toBeDefined()

      act(() => {
        rowCb!(
          [{ target: tailNode, borderBoxSize: [{ blockSize: 220, inlineSize: 480 }] } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      })

      expect(virtualizerBox.current!.measurementsCache[2]?.size).toBe(220)
      expect(HEIGHT_CACHE.getCachedItemSize?.(scopeKey, resolveItemCacheKey(tallTailItem)!, 480)).toBe(220)
      expect(control.writeFencedScrollTop).not.toHaveBeenCalled()
      view.unmount()
    } finally {
      globalThis.ResizeObserver = PrevRO
    }
  })

  it("skips pin index map scans when no pins are active while still pinning requested message ids", () => {
    const scopeKey = JSON.stringify([null, "chan-pin-map-skip", null])
    const control = createMockScrollBridgeControl()
    let offscreenMessageIdReads = 0
    const makeTrackedItems = (count: number): FlatItem[] => Array.from({ length: count }, (_, idx) => {
      const base = makeMessageItem(`m${idx}`, idx + 1)
      if (base.kind === "message" && idx >= 20 && idx < 38) {
        const originalId = base.m.id
        Object.defineProperty(base.m, "id", {
          configurable: true,
          enumerable: true,
          get() {
            offscreenMessageIdReads += 1
            return originalId
          },
        })
      }
      return base
    })

    const initialItems = makeTrackedItems(40)
    let latestRows: number[] = []

    function PinHarness({ items, pinnedMessageIds }: { items: FlatItem[]; pinnedMessageIds?: readonly string[] }) {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) installScrollerMetrics(node)
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer } = useMessageListVirtualizer({
        getScrollElement,
        items,
        scopeKey,
        tailPaddingEnd: 0,
        pinnedMessageIds,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
        deferWarmScrollAttach: false,
      })
      const rows = virtualizer.getVirtualItems().map((row) => row.index)
      useLayoutEffect(() => {
        latestRows = rows
      }, [rows])
      return <div ref={bindScroller} style={{ overflow: "auto", height: 300, width: 480 }} />
    }

    const view = render(<PinHarness items={initialItems} />)
    expect(latestRows).not.toContain(35)

    // With no active pins, appending a tail item performs 0 reads of off-screen message ids for pin maps.
    const nextItems = [...initialItems, makeMessageItem("m-tail-40", 41)]
    offscreenMessageIdReads = 0
    view.rerender(<PinHarness items={nextItems} />)
    expect(offscreenMessageIdReads).toBe(0)

    // Providing a far-away pinned message id builds the pin lookup and pins that index into virtual rows.
    view.rerender(<PinHarness items={nextItems} pinnedMessageIds={["m35"]} />)
    expect(offscreenMessageIdReads).toBeGreaterThan(0)
    expect(latestRows).toContain(35)
    view.unmount()
  })

  it("progressively expands compactOverscan across initial animation frames without changing total height", () => {
    const scopeKey = "test:compact-initial-window"
    const items: FlatItem[] = Array.from({ length: 30 }, (_, i) => makeMessageItem(`cmp-${i}`, i + 1))
    for (const item of items) {
      rowHeightByKey.set(item.key, 60)
      recordMeasuredItemSize(scopeKey, resolveItemCacheKey(item)!, 60, 480)
    }
    recordObservedScrollRect(scopeKey, 480, 600)

    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    const control = createMockScrollBridgeControl()
    let latestRows: number[] = []
    let latestTotalSize = 0

    function CompactHarness() {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) installScrollerMetrics(node)
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer } = useMessageListVirtualizer({
        getScrollElement,
        items,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: HEIGHT_CACHE,
        scrollBridgeControl: control,
        compactOverscan: true,
        deferWarmScrollAttach: false,
      })
      const rows = virtualizer.getVirtualItems().map((row) => row.index)
      const totalSize = virtualizer.getTotalSize()
      useLayoutEffect(() => {
        latestRows = rows
        latestTotalSize = totalSize
      }, [rows, totalSize])
      return <div ref={bindScroller} style={{ overflow: "auto", height: 600, width: 480 }} />
    }

    try {
      const view = render(<CompactHarness />)
      // Frame 0: total height stays exact (30 * 60 = 1800) while materialized rows stay bounded to 2 tail rows.
      expect(latestTotalSize).toBe(1800)
      expect(latestRows.length).toBeLessThanOrEqual(2)
      expect(latestRows).toContain(29)

      // Frame 1 steps upward (up to 6 rows) without changing totalSize.
      act(() => {
        rafCallbacks.shift()?.(16)
      })
      expect(latestTotalSize).toBe(1800)
      expect(latestRows.length).toBeGreaterThan(2)
      expect(latestRows.length).toBeLessThanOrEqual(6)

      // Frame 2 expands to full viewport + compact overscan without changing totalSize.
      act(() => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(32)
        }
      })
      expect(latestTotalSize).toBe(1800)
      expect(latestRows.length).toBeGreaterThan(6)
      expect(latestRows).toContain(29)
      view.unmount()
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })

  it("recomputes warm-tail eligibility per scopeKey and does not truncate jump-target channel B to 5 rows on frame 0", () => {
    const scopeA = "test:warm-switch-a"
    const scopeB = "test:warm-switch-b-jump"
    const itemsA: FlatItem[] = Array.from({ length: 20 }, (_, i) => makeMessageItem(`a-${i}`, 60))
    const itemsB: FlatItem[] = Array.from({ length: 20 }, (_, i) => makeMessageItem(`b-${i}`, 60))
    const adapter: Parameters<typeof useMessageListVirtualizer>[0]["heightCache"] = {
      normalizeViewportWidthBucket: () => 640,
      recordMeasuredItemSize: () => {},
      resolveItemSize: () => 60,
      getCachedItemSize: () => 60,
      getInitialObservedScrollRect: () => ({ width: 640, height: 600, exact: true }),
    }
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1)
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    let latestRows: number[] = []
    function SwitchHarness({ scopeKey, items, hasTarget }: { scopeKey: string; items: FlatItem[]; hasTarget: boolean }) {
      const scrollerRef = useRef<HTMLDivElement | null>(null)
      const bindScroller = useCallback((node: HTMLDivElement | null) => {
        if (node) {
          Object.defineProperty(node, "clientWidth", { configurable: true, get: () => 640 })
          Object.defineProperty(node, "clientHeight", { configurable: true, get: () => 600 })
        }
        scrollerRef.current = node
      }, [])
      const getScrollElement = useCallback(() => scrollerRef.current, [])
      const { virtualizer } = useMessageListVirtualizer({
        getScrollElement,
        items,
        scopeKey,
        tailPaddingEnd: 0,
        heightCache: adapter,
        scrollBridgeControl: createMockScrollBridgeControl(),
        hasInitialPositionTarget: hasTarget,
        deferWarmScrollAttach: false,
      })
      const rows = virtualizer.getVirtualItems().map((row) => row.index)
      useLayoutEffect(() => { latestRows = rows }, [rows])
      return <div ref={bindScroller} style={{ overflow: "auto", height: 600, width: 640 }} />
    }
    try {
      const view = render(<SwitchHarness scopeKey={scopeA} items={itemsA} hasTarget={false} />)
      // Frame 0 on warm tail channel A caps to 5 rows.
      expect(latestRows.length).toBeLessThanOrEqual(5)

      // Switching to jump-target channel B must NOT truncate frame 0 to 5 rows.
      view.rerender(<SwitchHarness scopeKey={scopeB} items={itemsB} hasTarget />)
      expect(latestRows.length).toBeGreaterThan(5)
      view.unmount()
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })
})
