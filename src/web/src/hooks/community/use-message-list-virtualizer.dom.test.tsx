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

type VirtualizerInstance = ReturnType<typeof useMessageListVirtualizer>["virtualizer"]
type HeightCacheAdapter = Parameters<typeof useMessageListVirtualizer>[0]["heightCache"]
type MockRoInstance = { callback: ResizeObserverCallback; targets: Set<Element> }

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

function makeMessageItems(prefix: string, count: number, fixedSeq?: number): FlatItem[] {
  return Array.from({ length: count }, (_, i) => makeMessageItem(`${prefix}-${i}`, fixedSeq ?? i + 1, false))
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

function setFixedClientSize(el: HTMLElement, width: number, height: number): void {
  Object.defineProperty(el, "clientWidth", { configurable: true, get: () => width })
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => height })
}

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

function createPreScrolledRoot(scrollTop: number, scrollHeight = 20000): HTMLDivElement {
  const scroller = document.createElement("div")
  installScrollerMetrics(scroller)
  Object.defineProperty(scroller, "scrollHeight", { configurable: true, get: () => scrollHeight })
  scroller.scrollTop = scrollTop
  document.body.appendChild(scroller)
  return scroller
}

function seedWarmScope(scopeKey: string, items: FlatItem[], width: number, height: number, itemHeight: number, trackRowHeight = true): void {
  for (const item of items) {
    if (trackRowHeight) rowHeightByKey.set(item.key, itemHeight)
    recordMeasuredItemSize(scopeKey, resolveItemCacheKey(item)!, itemHeight, width)
  }
  recordObservedScrollRect(scopeKey, width, height)
}

function mockRowOffsetHeight(getter: (el: HTMLElement, key: string | null, prev: () => number) => number): () => void {
  const prevDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      const prev = () => (prevDesc?.get ? Number(prevDesc.get.call(this)) : 0)
      return getter(this, this.getAttribute("data-row-key"), prev)
    },
  })
  return () => {
    if (prevDesc) Object.defineProperty(HTMLElement.prototype, "offsetHeight", prevDesc)
  }
}

async function flushPostPaintTimer() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function installMockRaf() {
  const callbacks = new Map<number, FrameRequestCallback>()
  let nextId = 1
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextId++
    callbacks.set(id, cb)
    return id
  })
  const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    callbacks.delete(id)
  })
  return {
    rafSpy,
    cancelSpy,
    flushBatch(time = performance.now()) {
      act(() => {
        const queued = [...callbacks.values()]
        callbacks.clear()
        for (const cb of queued) cb(time)
      })
    },
    flushNext(time = performance.now()) {
      act(() => {
        const first = callbacks.entries().next()
        if (!first.done) {
          callbacks.delete(first.value[0])
          first.value[1](time)
        }
      })
    },
    drainAll(time = performance.now()) {
      act(() => {
        while (callbacks.size > 0) {
          const first = callbacks.entries().next()
          if (first.done) break
          callbacks.delete(first.value[0])
          first.value[1](time)
        }
      })
    },
    restore() {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    },
  }
}

type VirtualListHarnessProps = {
  items: FlatItem[]
  scrollBridgeControl: ScrollBridgeControl
  scopeKey?: string
  tailPaddingEnd?: number
  heightCache?: HeightCacheAdapter
  hasInitialPositionTarget?: boolean
  hasExplicitJumpTarget?: boolean
  bridgeProxy?: ReturnType<typeof createVirtualizerBridgeProxy>
  deferWarmScrollAttach?: boolean
  deferInitialRowRead?: boolean
  pinnedMessageIds?: readonly string[]
  compactOverscan?: boolean
  scrollElement?: HTMLDivElement | null
  scrollerStyle?: React.CSSProperties
  setupScroller?: (node: HTMLDivElement) => void
  onVirtualizer?: (instance: VirtualizerInstance) => void
  onMountLayout?: (scroller: HTMLElement | null) => void
  onRowsLayout?: (rows: number[], totalSize: number) => void
  onRowRef?: (node: HTMLElement | null, measureRowElement: (node: HTMLElement | null) => void) => void
  renderRows?: boolean
}

function VirtualListHarness({
  items,
  scrollBridgeControl,
  scopeKey = "test:demo-general",
  tailPaddingEnd = 0,
  heightCache = HEIGHT_CACHE,
  hasInitialPositionTarget,
  hasExplicitJumpTarget,
  bridgeProxy,
  deferWarmScrollAttach,
  deferInitialRowRead,
  pinnedMessageIds,
  compactOverscan,
  scrollElement,
  scrollerStyle,
  setupScroller = installScrollerMetrics,
  onVirtualizer,
  onMountLayout,
  onRowsLayout,
  onRowRef,
  renderRows = true,
}: VirtualListHarnessProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const bindScroller = useCallback((node: HTMLDivElement | null) => {
    if (node) setupScroller(node)
    scrollRef.current = node
  }, [setupScroller])
  const getScrollElement = useCallback(() => scrollElement ?? scrollRef.current, [scrollElement])
  const { virtualizer, measureRowElement } = useMessageListVirtualizer({
    getScrollElement,
    items,
    scopeKey,
    tailPaddingEnd,
    heightCache,
    scrollBridgeControl,
    hasInitialPositionTarget,
    hasExplicitJumpTarget,
    bridgeProxy,
    deferWarmScrollAttach,
    deferInitialRowRead,
    pinnedMessageIds,
    compactOverscan,
  })

  const bindContainer = useCallback((node: HTMLDivElement | null) => {
    virtualizer.containerRef(node)
  }, [virtualizer])

  const bindRow = useCallback((node: HTMLElement | null) => {
    if (onRowRef) {
      onRowRef(node, measureRowElement)
    } else {
      measureRowElement(node)
    }
  }, [measureRowElement, onRowRef])

  const rows = virtualizer.getVirtualItems()
  const rowIndexes = rows.map((row) => row.index)
  const totalSize = virtualizer.getTotalSize()

  const didMountLayoutRef = useRef(false)

  useLayoutEffect(() => {
    onVirtualizer?.(virtualizer)
  }, [onVirtualizer, virtualizer])

  useLayoutEffect(() => {
    if (didMountLayoutRef.current) return
    didMountLayoutRef.current = true
    onMountLayout?.(scrollElement ?? scrollRef.current)
  }, [onMountLayout, scrollElement])

  useLayoutEffect(() => {
    onRowsLayout?.(rowIndexes, totalSize)
  }, [onRowsLayout, rowIndexes, totalSize])

  const rowsContent = renderRows ? (
    <div ref={bindContainer} data-message-rows style={{ position: "relative" }}>
      {rows.map((virtualRow) => {
        const item = items[virtualRow.index]
        if (!item) return null
        return (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            data-row-key={item.key}
            ref={bindRow}
            className="absolute left-0 w-full"
          >
            {item.kind === "leading" && item.hidden ? null : item.kind === "message" ? item.m.content : item.key}
          </div>
        )
      })}
    </div>
  ) : null

  if (scrollElement) return rowsContent
  return (
    <div ref={bindScroller} data-testid="scroller" style={scrollerStyle}>
      {rowsContent}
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

function findResizeObserver(target: Element): MockRoInstance | undefined {
  return roInstances.find((inst) => inst.targets.has(target))
}

function triggerScrollerResize(scroller: HTMLElement): void {
  for (const instance of roInstances) {
    if (instance.targets.has(scroller)) {
      instance.callback([], {} as ResizeObserver)
    }
  }
}

function triggerResizeEntry(observer: MockRoInstance, entry: Record<string, unknown>): void {
  act(() => {
    observer.callback([entry as unknown as ResizeObserverEntry], {} as ResizeObserver)
  })
}

function makePerIndexOffsetHeightRef(
  readsByIndex: Map<number, number>,
  heightForIndex: (idx: number) => number,
) {
  return (node: HTMLElement | null, measureRowElement: (el: HTMLElement | null) => void) => {
    if (node) {
      const idx = Number(node.getAttribute("data-index"))
      Object.defineProperty(node, "offsetHeight", {
        configurable: true,
        get() {
          readsByIndex.set(idx, (readsByIndex.get(idx) ?? 0) + 1)
          return heightForIndex(idx)
        },
      })
    }
    measureRowElement(node)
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
    const scroller = createPreScrolledRoot(2400)
    const manyItems = makeMessageItems("row", 200)
    const control = createMockScrollBridgeControl()
    vi.mocked(control.writeFencedScrollTop).mockImplementation((top) => {
      scroller.scrollTop = top
    })

    const virtualizerRef: { current: VirtualizerInstance | null } = { current: null }
    const capture = (instance: VirtualizerInstance) => { virtualizerRef.current = instance }
    const view = render(
      <VirtualListHarness
        items={manyItems}
        scopeKey="test:pre-scrolled"
        scrollElement={scroller}
        scrollBridgeControl={control}
        onVirtualizer={capture}
      />,
      { container: scroller },
    )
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
    const scroller = createPreScrolledRoot(1000)
    const items = makeInitialItems(false)
    const control = createMockScrollBridgeControl()
    vi.mocked(control.shouldAdjustScrollPositionOnItemSizeChange).mockReturnValue(false)
    vi.mocked(control.writeFencedScrollTop).mockImplementation((top) => {
      scroller.scrollTop = top
    })

    const virtualizerRef: { current: VirtualizerInstance | null } = { current: null }
    const capture = (instance: VirtualizerInstance) => { virtualizerRef.current = instance }
    const renderHarness = (currentItems: FlatItem[]) => (
      <VirtualListHarness
        items={currentItems}
        scopeKey="test:live-adjustment"
        scrollElement={scroller}
        scrollBridgeControl={control}
        onVirtualizer={capture}
      />
    )
    const view = render(renderHarness(items), { container: scroller })
    try {
      expect(virtualizerRef.current?.scrollOffset).toBe(1000)

      vi.mocked(control.shouldAdjustScrollPositionOnItemSizeChange).mockReturnValue(true)
      scroller.scrollTop = 3500
      vi.mocked(control.writeFencedScrollTop).mockClear()

      rowHeightByKey.set("msg:general-0", 157)
      view.rerender(renderHarness(makeInitialItems(true)))

      expect(control.writeFencedScrollTop).toHaveBeenCalledWith(3540, undefined)
      expect(scroller.scrollTop).toBe(3540)
      expect(virtualizerRef.current?.scrollOffset).toBe(3540)
    } finally {
      view.unmount()
      scroller.remove()
    }
  })

  it("batches commit size notification and skips layout reads for unchanged items", () => {
    const items = makeMessageItems("m", 40)
    scrollerSize = { width: 1120, height: 700 }
    for (const item of items) {
      rowHeightByKey.set(item.key, 90)
      recordMeasuredItemSize("test:demo-general", item.key, 90, 1120)
    }

    let rowOffsetHeightReads = 0
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key, prev) => {
      if (key) {
        rowOffsetHeightReads += 1
        return rowHeightByKey.get(key) ?? 90
      }
      return prev()
    })

    try {
      const control = createMockScrollBridgeControl()
      const view = render(<VirtualListHarness items={items} scrollBridgeControl={control} />)

      expect(control.notifyTotalSizeChanged).toHaveBeenCalledTimes(1)

      // Rerendering with a fresh array containing identical item objects skips DOM offsetHeight reads.
      const readsAfterMount = rowOffsetHeightReads
      view.rerender(<VirtualListHarness items={[...items]} scrollBridgeControl={control} />)
      expect(rowOffsetHeightReads).toBe(readsAfterMount)
    } finally {
      restoreOffsetHeight()
    }
  })

  it("reads every row offsetHeight at most once per batch before any style.top write on mount and width resize", () => {
    const items = makeMessageItems("r", 12)
    scrollerSize = { width: 960, height: 700 }
    for (const item of items) rowHeightByKey.set(item.key, 84)

    const opLog: Array<"read" | "write"> = []
    let rowReads = 0
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key, prev) => {
      if (key) {
        rowReads += 1
        opLog.push("read")
        return rowHeightByKey.get(key) ?? 84
      }
      return prev()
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
      for (const item of items) rowHeightByKey.set(item.key, 108)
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
      restoreOffsetHeight()
      if (originalTopDesc) {
        Object.defineProperty(CSSStyleDeclaration.prototype, "top", originalTopDesc)
      }
    }
  })

  it("mounts warm cached scopes directly at the tail unless an initial position target is requested", () => {
    const scopeKey = "test:warm-tail"
    const manyItems = makeMessageItems("warm", 40)
    seedWarmScope(scopeKey, manyItems, 446, 700, 100)

    const control = createMockScrollBridgeControl()
    const style = { overflow: "auto", height: 700, width: 446 } as const

    const warmView = render(
      <VirtualListHarness
        items={manyItems}
        scopeKey={scopeKey}
        scrollBridgeControl={control}
        hasInitialPositionTarget={false}
        scrollerStyle={style}
      />,
    )
    expect(warmView.container.querySelector('[data-index="39"]')).not.toBeNull()
    expect(warmView.container.querySelector('[data-index="0"]')).toBeNull()
    warmView.unmount()

    let warmRowOffsetHeightReads = 0
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key, prev) => {
      if (key) warmRowOffsetHeightReads += 1
      return prev()
    })
    try {
      const zeroReadWarmView = render(
        <VirtualListHarness
          items={manyItems}
          scopeKey={scopeKey}
          scrollBridgeControl={control}
          hasInitialPositionTarget={false}
          scrollerStyle={style}
        />,
      )
      expect(warmRowOffsetHeightReads).toBe(0)
      zeroReadWarmView.unmount()

      // Even when items start empty on Render 1, a warm scope's first row batch
      // (including hidden 0px leading) skips offsetHeight reads.
      const delayedItemsWithHiddenLeading: FlatItem[] = [
        { kind: "leading", key: "rail:leading", hidden: true },
        ...manyItems,
      ]
      const delayedView = render(
        <VirtualListHarness items={[]} scopeKey={scopeKey} scrollBridgeControl={control} scrollerStyle={style} />,
      )
      delayedView.rerender(
        <VirtualListHarness
          items={delayedItemsWithHiddenLeading}
          scopeKey={scopeKey}
          scrollBridgeControl={control}
          scrollerStyle={style}
        />,
      )
      expect(warmRowOffsetHeightReads).toBe(0)
      delayedView.unmount()
    } finally {
      restoreOffsetHeight()
    }

    const targetedView = render(
      <VirtualListHarness
        items={manyItems}
        scopeKey={scopeKey}
        scrollBridgeControl={control}
        hasInitialPositionTarget
        scrollerStyle={style}
      />,
    )
    expect(targetedView.container.querySelector('[data-index="0"]')).not.toBeNull()
    expect(targetedView.container.querySelector('[data-index="39"]')).toBeNull()
    targetedView.unmount()
  })

  it("seeds warm observeRect without synchronous clientWidth/clientHeight reads and updates from ResizeObserver contentRect", async () => {
    const scopeKey = "test:warm-observe-rect"
    recordObservedScrollRect(scopeKey, 446, 700)
    const stableItems = makeInitialItems(false)
    const lastMessage = stableItems.findLast((item) => item.kind === "message")!
    recordMeasuredItemSize(scopeKey, resolveItemCacheKey(lastMessage)!, 93, 446)
    const control = createMockScrollBridgeControl()
    let scrollerClientWidthReads = 0

    const setupCountingScroller = (node: HTMLDivElement) => {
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

    const raf = installMockRaf()
    try {
      const renderHarness = () => (
        <VirtualListHarness
          items={stableItems}
          scopeKey={scopeKey}
          scrollBridgeControl={control}
          setupScroller={setupCountingScroller}
        />
      )
      const view = render(renderHarness())
      expect(scrollerClientWidthReads).toBe(0)

      const scroller = view.getByTestId("scroller")
      // Warm virtualizer defers attaching scrollElement into Frame 1's clean
      // post-paint valley (1 rAF + macrotask) before Frame 2 overscan expands.
      expect(findResizeObserver(scroller)).toBeUndefined()

      raf.flushBatch()
      expect(scrollerClientWidthReads).toBe(0)
      expect(findResizeObserver(scroller)).toBeUndefined()

      await flushPostPaintTimer()
      expect(scrollerClientWidthReads).toBe(0)

      const observerRecord = findResizeObserver(scroller)
      expect(observerRecord).toBeDefined()

      triggerResizeEntry(observerRecord!, { target: scroller, contentRect: { width: 446, height: 700 } as DOMRectReadOnly })
      expect(scrollerClientWidthReads).toBe(0)

      triggerResizeEntry(observerRecord!, { target: scroller, contentRect: { width: 0, height: 0 } as DOMRectReadOnly })
      triggerResizeEntry(observerRecord!, { target: scroller, contentRect: { width: 640, height: 720 } as DOMRectReadOnly })
      expect(getInitialObservedScrollRect(scopeKey)).toMatchObject({ width: 640, height: 720 })
      view.unmount()

      // Unmounting before the deferred rAF fires cancels the pending frame cleanly.
      const cancelledView = render(renderHarness())
      cancelledView.unmount()
      expect(raf.cancelSpy).toHaveBeenCalled()

      // Unmounting between rAF and post-paint timer cancels the timer cleanly.
      const timerCancelView = render(renderHarness())
      raf.flushBatch()
      timerCancelView.unmount()
      await flushPostPaintTimer()
    } finally {
      raf.restore()
    }
  })

  it("keeps cold scopes at top while pre-positioning rows during commit, and mounts warm cached scopes at tail", () => {
    recordObservedScrollRect("test:other-mobile-channel", 390, 700)
    const coldScopeKey = "test:cold-mobile-channel"
    const warmScopeKey = "test:warm-mobile-channel"
    const manyItems = makeMessageItems("m", 40)
    seedWarmScope(warmScopeKey, manyItems, 390, 700, 64, false)
    const control = createMockScrollBridgeControl()
    let prePositionedDuringRef = 0
    let preLayoutTops: string[] = []

    const onRowRef = (node: HTMLElement | null, measureRowElement: (el: HTMLElement | null) => void) => {
      measureRowElement(node)
      if (node && node.style.top !== "") prePositionedDuringRef += 1
    }
    const onMountLayout = (scroller: HTMLElement | null) => {
      preLayoutTops = Array.from(scroller?.querySelectorAll<HTMLElement>("[data-index]") ?? []).map((el) => el.style.top)
    }
    const style = { overflow: "auto", height: 700, width: 390 } as const

    const coldView = render(
      <VirtualListHarness
        items={manyItems}
        scopeKey={coldScopeKey}
        scrollBridgeControl={control}
        hasInitialPositionTarget={false}
        scrollerStyle={style}
        onRowRef={onRowRef}
        onMountLayout={onMountLayout}
      />,
    )
    expect(coldView.container.querySelector('[data-index="0"]')).not.toBeNull()
    expect(coldView.container.querySelector('[data-index="39"]')).toBeNull()
    expect(prePositionedDuringRef).toBeGreaterThan(0)
    expect(preLayoutTops.length).toBeGreaterThan(0)
    expect(preLayoutTops.every((top) => top.endsWith("px"))).toBe(true)
    coldView.unmount()

    prePositionedDuringRef = 0
    preLayoutTops = []
    const warmView = render(
      <VirtualListHarness
        items={manyItems}
        scopeKey={warmScopeKey}
        scrollBridgeControl={control}
        hasInitialPositionTarget={false}
        scrollerStyle={style}
        onRowRef={onRowRef}
        onMountLayout={onMountLayout}
      />,
    )
    expect(warmView.container.querySelector('[data-index="39"]')).not.toBeNull()
    expect(warmView.container.querySelector('[data-index="0"]')).toBeNull()
    expect(prePositionedDuringRef).toBeGreaterThan(0)
    expect(preLayoutTops.length).toBeGreaterThan(0)
    expect(preLayoutTops.every((top) => top.endsWith("px"))).toBe(true)
    warmView.unmount()

    const targetedView = render(
      <VirtualListHarness
        items={manyItems}
        scopeKey={warmScopeKey}
        scrollBridgeControl={control}
        hasInitialPositionTarget
        scrollerStyle={style}
        onRowRef={onRowRef}
        onMountLayout={onMountLayout}
      />,
    )
    expect(targetedView.container.querySelector('[data-index="0"]')).not.toBeNull()
    expect(targetedView.container.querySelector('[data-index="39"]')).toBeNull()
    targetedView.unmount()
  })

  it("reuses cached warm-mount row heights without offsetHeight reads while measuring uncached rows accurately", () => {
    const scopeKey = "test:warm-mixed-cached-uncached"
    const items: FlatItem[] = [makeMessageItem("m-cached", 1), makeMessageItem("m-uncached", 2)]
    recordObservedScrollRect(scopeKey, 480, 640)
    recordMeasuredItemSize(scopeKey, resolveItemCacheKey(items[0]!)!, 92, 480)

    const offsetHeightReadsByIndex = new Map<number, number>()
    const view = render(
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        scrollBridgeControl={createMockScrollBridgeControl()}
        scrollerStyle={{ overflow: "auto", height: 640, width: 480 }}
        onRowRef={makePerIndexOffsetHeightRef(offsetHeightReadsByIndex, (idx) => (idx === 0 ? 92 : 118))}
      />,
    )
    expect(offsetHeightReadsByIndex.get(0) ?? 0).toBe(0)
    expect(offsetHeightReadsByIndex.get(1) ?? 0).toBeGreaterThan(0)
    expect(HEIGHT_CACHE.getCachedItemSize?.(scopeKey, items[1]!.key, 480)).toBe(118)
    view.unmount()
  })

  it("does not drop warm tail rows on deferred scroll attach while initial tail entry is still pending", async () => {
    const scopeKey = "test:warm-tail-pending-guard"
    const manyItems = makeMessageItems("guard", 40)
    seedWarmScope(scopeKey, manyItems, 446, 700, 100)

    let pendingTail = true
    const control: ScrollBridgeControl = {
      ...createMockScrollBridgeControl(),
      isInitialTailPending: vi.fn(() => pendingTail),
    }
    const raf = installMockRaf()

    try {
      const view = render(
        <VirtualListHarness
          items={manyItems}
          scopeKey={scopeKey}
          scrollBridgeControl={control}
          scrollerStyle={{ overflow: "auto", height: 700, width: 446 }}
        />,
      )
      expect(view.container.querySelector('[data-index="39"]')).not.toBeNull()
      expect(view.container.querySelector('[data-index="0"]')).toBeNull()

      // Flush Frame 1 rAF + post-paint attach while scroller.scrollTop is still 0 and initial tail entry is pending.
      raf.flushBatch()
      await flushPostPaintTimer()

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
      raf.restore()
    }
  })

  it("attaches immediately on non-exact fallback rect and switches width bucket via bridgeProxy.syncObservedRect", () => {
    recordObservedScrollRect("test:other-full-scope", 900, 700)
    const fallbackScope = "test:fallback-unseen-scope"
    const items = makeInitialItems(false)
    const control = createMockScrollBridgeControl()
    const raf = installMockRaf()
    const bridgeProxy = createVirtualizerBridgeProxy()

    try {
      // Non-exact fallback rect attaches scrollElement immediately on Frame 1 (ResizeObserver present before rAF).
      const fallbackView = render(
        <VirtualListHarness items={items} scopeKey={fallbackScope} scrollBridgeControl={control} bridgeProxy={bridgeProxy} />,
      )
      const fallbackScroller = fallbackView.getByTestId("scroller")
      expect(findResizeObserver(fallbackScroller)).toBeDefined()
      fallbackView.unmount()

      // Exact warm scope defers attach on Frame 1, and syncObservedRect switches width bucket & attaches immediately.
      const warmScope = "test:exact-warm-sync-rect"
      recordObservedScrollRect(warmScope, 446, 700)
      recordMeasuredItemSize(warmScope, resolveItemCacheKey(items[items.length - 1]!)!, 93, 446)
      const warmView = render(
        <VirtualListHarness items={items} scopeKey={warmScope} scrollBridgeControl={control} bridgeProxy={bridgeProxy} />,
      )
      const warmScroller = warmView.getByTestId("scroller")
      expect(findResizeObserver(warmScroller)).toBeUndefined()

      scrollerSize = { width: 920, height: 700 }
      act(() => {
        bridgeProxy.syncObservedRect?.(920, 700)
      })
      expect(findResizeObserver(warmScroller)).toBeDefined()
      expect(getInitialObservedScrollRect(warmScope)).toMatchObject({ width: 920, height: 700, exact: true })
      warmView.unmount()
    } finally {
      raf.restore()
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

    let scrollerClientWidthReads = 0
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key, prev) => {
      if (key) return scrollerSize.width === 920 ? 120 : 96
      return prev()
    })

    const setupScroller = (node: HTMLDivElement) => {
      installScrollerMetrics(node)
      Object.defineProperty(node, "clientWidth", {
        configurable: true,
        get: () => {
          scrollerClientWidthReads += 1
          return scrollerSize.width
        },
      })
    }

    const view = render(
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        scrollBridgeControl={createMockScrollBridgeControl()}
        deferWarmScrollAttach={false}
        setupScroller={setupScroller}
      />,
    )
    try {
      const scroller = view.getByTestId("scroller")
      const scrollerRo = findResizeObserver(scroller)
      expect(scrollerRo).toBeDefined()

      // Toggle width 446 -> 920: skips redundant scroller clientWidth read and uses live 120px height (not stale 48px cache).
      scrollerClientWidthReads = 0
      scrollerSize = { width: 920, height: 700 }
      triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 920, height: 700 } })
      expect(scrollerClientWidthReads).toBe(0)
      const firstRow = view.container.querySelector<HTMLElement>("[data-row-key]")!
      const secondRow = view.container.querySelectorAll<HTMLElement>("[data-row-key]")[1]!
      expect(getCachedItemSize(scopeKey, firstRow.getAttribute("data-row-key")!, 920)).toBe(120)
      expect(Number.parseFloat(secondRow.style.top)).toBeGreaterThanOrEqual(120)

      scrollerSize = { width: 446, height: 700 }
      triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 446, height: 700 } })
      expect(scrollerClientWidthReads).toBe(0)

      // ResizeObserver row measurements matching the existing size still populate
      // the height cache immediately even when TanStack Virtual skips onChange.
      const rowNode = view.container.querySelector<HTMLElement>("[data-row-key]")!
      const rowKey = rowNode.getAttribute("data-row-key")!
      const rowRo = findResizeObserver(rowNode)
      expect(rowRo).toBeDefined()
      clearMessageListHeightCache()
      expect(getCachedItemSize(scopeKey, rowKey, 446)).toBeUndefined()
      triggerResizeEntry(rowRo!, { target: rowNode, borderBoxSize: [{ blockSize: 96, inlineSize: 446 }] })
      expect(getCachedItemSize(scopeKey, rowKey, 446)).toBe(96)
    } finally {
      view.unmount()
      restoreOffsetHeight()
    }
  })

  it("re-measures rail:leading across hidden (0px), loading (56px), hero (150px), and back to hidden (0px) without stale cache bleed", () => {
    const scopeKey = "test:leading-transitions"
    let leadingLiveHeight = 0
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key) => {
      if (key === "rail:leading") return leadingLiveHeight
      if (key) return 60
      return 700
    })

    const control = createMockScrollBridgeControl()
    let latestVirtualizer: VirtualizerInstance | null = null
    const capture = (instance: VirtualizerInstance) => { latestVirtualizer = instance }
    const setupScroller = (node: HTMLDivElement) => setFixedClientSize(node, 640, 700)

    const baseMessages = makeInitialItems(false).filter((item) => item.kind !== "leading")
    const renderLeading = (leading: Extract<FlatItem, { kind: "leading" }>) => (
      <VirtualListHarness
        items={[leading, ...baseMessages]}
        scopeKey={scopeKey}
        scrollBridgeControl={control}
        deferWarmScrollAttach={false}
        setupScroller={setupScroller}
        onVirtualizer={capture}
      />
    )

    const view = render(renderLeading({ kind: "leading", key: "rail:leading", hidden: true, leadingState: "hidden" }))
    try {
      expect(latestVirtualizer!.measurementsCache[0]?.size).toBe(0)
      expect(getCachedItemSize(scopeKey, "rail:leading", 640)).toBeUndefined()

      leadingLiveHeight = 56
      view.rerender(renderLeading({ kind: "leading", key: "rail:leading", leadingState: "loading" }))
      expect(latestVirtualizer!.measurementsCache[0]?.size).toBe(56)
      expect(getCachedItemSize(scopeKey, "rail:leading:loading", 640)).toBe(56)
      expect(getCachedItemSize(scopeKey, "rail:leading", 640)).toBeUndefined()

      leadingLiveHeight = 150
      view.rerender(renderLeading({ kind: "leading", key: "rail:leading", leadingState: "hero" }))
      expect(latestVirtualizer!.measurementsCache[0]?.size).toBe(150)
      expect(getCachedItemSize(scopeKey, "rail:leading", 640)).toBe(150)
      expect(getCachedItemSize(scopeKey, "rail:leading:loading", 640)).toBe(56)

      leadingLiveHeight = 0
      view.rerender(renderLeading({ kind: "leading", key: "rail:leading", hidden: true, leadingState: "hidden" }))
      expect(latestVirtualizer!.measurementsCache[0]?.size).toBe(0)
    } finally {
      view.unmount()
      restoreOffsetHeight()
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
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key) => {
      if (key === tailKey) return liveTailHeight
      if (key) return 64
      return 700
    })

    const control = createMockScrollBridgeControl()
    let latestVirtualizer: VirtualizerInstance | null = null
    const capture = (instance: VirtualizerInstance) => { latestVirtualizer = instance }
    const setupScroller = (node: HTMLDivElement) => setFixedClientSize(node, 390, 700)
    const mutatedMsg = (patch: Partial<Extract<FlatItem, { kind: "message" }>["m"]>, extra?: { paddingTop?: number }): FlatItem => ({
      kind: "message",
      key: tailKey,
      ...extra,
      m: { ...plainTailItem.m, ...patch },
    })

    const mutations: Array<{ label: string; item: FlatItem; liveHeight: number }> = [
      {
        label: "thread added",
        liveHeight: 96,
        item: mutatedMsg({ thread: { id: "th-tail", name: "New thread", messageCount: 1, lastReplyAt: "2026-01-01T00:00:00Z" } }),
      },
      {
        label: "reactions added",
        liveHeight: 128,
        item: mutatedMsg({ reactions: [{ emoji: "👍", count: 1, me: true, userIds: ["u1"] }] }),
      },
      {
        label: "content edited",
        liveHeight: 142,
        item: mutatedMsg({ content: "Expanded edited content\nLine 2\nLine 3" }),
      },
      {
        label: "soft-deleted tombstone",
        liveHeight: 74,
        item: mutatedMsg({
          deletedAt: "2026-01-02T00:00:00Z",
          thread: { id: "th-tail", name: "New thread", messageCount: 1, lastReplyAt: "2026-01-01T00:00:00Z" },
        }),
      },
      {
        label: "grouped toggled",
        liveHeight: 52,
        item: mutatedMsg({ grouped: true }, { paddingTop: 4 }),
      },
      {
        label: "embed unfurled",
        liveHeight: 224,
        item: mutatedMsg({ embeds: [{ title: "Release Notes", image: { url: "https://example.com/release.png" } }] }),
      },
      {
        label: "decision card answered",
        liveHeight: 164,
        item: mutatedMsg({
          type: "question",
          decisionCard: {
            kind: "decision_card",
            version: 1,
            assignees: [],
            questions: [{ id: "q1", question: "Ship?", multiSelect: false, allowOther: false, options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }] }],
            respondedUserIds: ["u1"],
          },
        }),
      },
      {
        label: "fold expanded",
        liveHeight: 38,
        item: { kind: "private_event_fold", key: tailKey, groupId: "g1", count: 4, expanded: true },
      },
    ]

    try {
      let prevKey = plainTailCacheKey
      for (const { label, item, liveHeight } of mutations) {
        liveTailHeight = liveHeight
        const view = render(
          <VirtualListHarness
            items={[item]}
            scopeKey={scopeKey}
            tailPaddingEnd={32}
            scrollBridgeControl={control}
            deferWarmScrollAttach={false}
            setupScroller={setupScroller}
            onVirtualizer={capture}
          />,
        )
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
      restoreOffsetHeight()
    }
  })

  it("seeds live multi-line tall tail arrivals without synchronous offsetHeight reads and settles to exact height via ResizeObserver", () => {
    const scopeKey = "test:live-tall-tail-arrival"
    const initialItems: FlatItem[] = [makeMessageItem("m-1", 1), makeMessageItem("m-2", 2)]
    const tallTailItem = makeMessageItem("m-tall-3", 3)
    seedWarmScope(scopeKey, initialItems, 480, 640, 92, false)

    const offsetHeightReadsByIndex = new Map<number, number>()
    const control = createMockScrollBridgeControl()
    let virtualizer: VirtualizerInstance | null = null
    const capture = (instance: VirtualizerInstance) => { virtualizer = instance }
    const onRowRef = makePerIndexOffsetHeightRef(offsetHeightReadsByIndex, (idx) => (idx === 2 ? 220 : 92))
    const renderTail = (items: FlatItem[]) => (
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        scrollBridgeControl={control}
        deferWarmScrollAttach={false}
        scrollerStyle={{ overflow: "auto", height: 640, width: 480 }}
        onVirtualizer={capture}
        onRowRef={onRowRef}
      />
    )

    const view = render(renderTail(initialItems))
    offsetHeightReadsByIndex.clear()
    vi.mocked(control.writeFencedScrollTop).mockClear()

    view.rerender(renderTail([...initialItems, tallTailItem]))
    // Zero synchronous offsetHeight forced layout read on newly appended tail row!
    expect(offsetHeightReadsByIndex.get(2) ?? 0).toBe(0)
    // Estimate must NOT pollute the height cache before ResizeObserver fires.
    expect(HEIGHT_CACHE.getCachedItemSize?.(scopeKey, resolveItemCacheKey(tallTailItem)!, 480)).toBeUndefined()

    const tailNode = view.container.querySelector<HTMLElement>('[data-index="2"]')!
    expect(tailNode).not.toBeNull()
    const rowRo = findResizeObserver(tailNode)
    expect(rowRo).toBeDefined()

    triggerResizeEntry(rowRo!, { target: tailNode, borderBoxSize: [{ blockSize: 220, inlineSize: 480 }] })

    expect(virtualizer!.measurementsCache[2]?.size).toBe(220)
    expect(HEIGHT_CACHE.getCachedItemSize?.(scopeKey, resolveItemCacheKey(tallTailItem)!, 480)).toBe(220)
    expect(control.writeFencedScrollTop).not.toHaveBeenCalled()
    view.unmount()
  })

  it("skips pin index map scans when no pins are active while still pinning requested message ids", () => {
    const scopeKey = JSON.stringify([null, "chan-pin-map-skip", null])
    const control = createMockScrollBridgeControl()
    let offscreenMessageIdReads = 0
    const initialItems: FlatItem[] = Array.from({ length: 40 }, (_, idx) => {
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

    let latestRows: number[] = []
    const onRowsLayout = (rows: number[]) => { latestRows = rows }
    const renderPins = (items: FlatItem[], pinnedMessageIds?: readonly string[]) => (
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        pinnedMessageIds={pinnedMessageIds}
        scrollBridgeControl={control}
        deferWarmScrollAttach={false}
        scrollerStyle={{ overflow: "auto", height: 300, width: 480 }}
        renderRows={false}
        onRowsLayout={onRowsLayout}
      />
    )

    const view = render(renderPins(initialItems))
    expect(latestRows).not.toContain(35)

    // With no active pins, appending a tail item performs 0 reads of off-screen message ids for pin maps.
    const nextItems = [...initialItems, makeMessageItem("m-tail-40", 41)]
    offscreenMessageIdReads = 0
    view.rerender(renderPins(nextItems))
    expect(offscreenMessageIdReads).toBe(0)

    // Providing a far-away pinned message id builds the pin lookup and pins that index into virtual rows.
    view.rerender(renderPins(nextItems, ["m35"]))
    expect(offscreenMessageIdReads).toBeGreaterThan(0)
    expect(latestRows).toContain(35)
    view.unmount()
  })

  it("progressively expands compactOverscan across initial animation frames without changing total height", () => {
    const scopeKey = "test:compact-initial-window"
    const items = makeMessageItems("cmp", 30)
    seedWarmScope(scopeKey, items, 480, 600, 60)

    const raf = installMockRaf()
    let latestRows: number[] = []
    let latestTotalSize = 0

    try {
      const view = render(
        <VirtualListHarness
          items={items}
          scopeKey={scopeKey}
          scrollBridgeControl={createMockScrollBridgeControl()}
          compactOverscan
          deferWarmScrollAttach={false}
          scrollerStyle={{ overflow: "auto", height: 600, width: 480 }}
          renderRows={false}
          onRowsLayout={(rows, totalSize) => {
            latestRows = rows
            latestTotalSize = totalSize
          }}
        />,
      )
      // Frame 0: total height stays exact (30 * 60 = 1800) while materialized rows stay bounded to 2 tail rows.
      expect(latestTotalSize).toBe(1800)
      expect(latestRows.length).toBeLessThanOrEqual(2)
      expect(latestRows).toContain(29)

      // Frame 1 steps upward (up to 6 rows) without changing totalSize.
      raf.flushNext(16)
      expect(latestTotalSize).toBe(1800)
      expect(latestRows.length).toBeGreaterThan(2)
      expect(latestRows.length).toBeLessThanOrEqual(6)

      // Frame 2 expands to full viewport + compact overscan without changing totalSize.
      raf.drainAll(32)
      expect(latestTotalSize).toBe(1800)
      expect(latestRows.length).toBeGreaterThan(6)
      expect(latestRows).toContain(29)
      view.unmount()
    } finally {
      raf.restore()
    }
  })

  it("recomputes warm-tail eligibility per scopeKey and does not truncate jump-target channel B to 5 rows on frame 0", () => {
    const scopeA = "test:warm-switch-a"
    const scopeB = "test:warm-switch-b-jump"
    const itemsA = makeMessageItems("a", 20, 60)
    const itemsB = makeMessageItems("b", 20, 60)
    const adapter: HeightCacheAdapter = {
      normalizeViewportWidthBucket: () => 640,
      recordMeasuredItemSize: () => {},
      resolveItemSize: () => 60,
      getCachedItemSize: () => 60,
      getInitialObservedScrollRect: () => ({ width: 640, height: 600, exact: true }),
    }
    const raf = installMockRaf()
    const control = createMockScrollBridgeControl()
    let latestRows: number[] = []
    const setupScroller = (node: HTMLDivElement) => setFixedClientSize(node, 640, 600)
    const onRowsLayout = (rows: number[]) => { latestRows = rows }
    const renderSwitch = (scopeKey: string, items: FlatItem[], hasTarget: boolean) => (
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        heightCache={adapter}
        scrollBridgeControl={control}
        hasInitialPositionTarget={hasTarget}
        deferWarmScrollAttach={false}
        setupScroller={setupScroller}
        scrollerStyle={{ overflow: "auto", height: 600, width: 640 }}
        renderRows={false}
        onRowsLayout={onRowsLayout}
      />
    )

    try {
      const view = render(renderSwitch(scopeA, itemsA, false))
      // Frame 0 on warm tail channel A budgets tail rows to fill the 600px viewport (60px * 10 = 600px, capped at [5, 14]).
      expect(latestRows.length).toBe(10)

      // Switching to jump-target channel B must NOT truncate frame 0 to the warm tail cap.
      view.rerender(renderSwitch(scopeB, itemsB, true))
      expect(latestRows.length).toBeGreaterThan(10)
      view.unmount()
    } finally {
      raf.restore()
    }
  })

  it("preserves unmounted measured row heights and keeps visible tail rows mounted across width-bucket resizes", () => {
    const scopeKey = "test:width-resize-preserves-visible-rows"
    const items = makeMessageItems("img", 100)
    const measuredHeight = 180
    for (const item of items) {
      rowHeightByKey.set(item.key, measuredHeight)
      recordMeasuredItemSize(scopeKey, resolveItemCacheKey(item)!, measuredHeight, 1200)
    }
    recordObservedScrollRect(scopeKey, 1200, 700)
    scrollerSize = { width: 1200, height: 700 }
    const scroller = createPreScrolledRoot(100 * measuredHeight - 700)
    Object.defineProperty(scroller, "clientWidth", { configurable: true, get: () => scrollerSize.width })
    Object.defineProperty(scroller, "offsetWidth", { configurable: true, get: () => scrollerSize.width })

    const virtualizerRef: { current: VirtualizerInstance | null } = { current: null }
    const capture = (instance: VirtualizerInstance) => { virtualizerRef.current = instance }
    const view = render(
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        scrollElement={scroller}
        scrollBridgeControl={createMockScrollBridgeControl()}
        deferWarmScrollAttach={false}
        onVirtualizer={capture}
      />,
      { container: scroller },
    )
    try {
      const virtualizer = virtualizerRef.current!
      const scrollerRo = findResizeObserver(scroller)
      expect(scrollerRo).toBeDefined()

      // Seed measured sizes in TanStack's itemSizeCache for unmounted prefix rows
      // (simulating a user who scrolled down through a long image-rich channel).
      for (let i = 0; i < 80; i += 1) {
        virtualizer.itemSizeCache.set(items[i]!.key, measuredHeight)
      }

      const tailBefore = [96, 97, 98, 99].map((idx) => view.container.querySelector<HTMLElement>(`[data-index="${idx}"]`))
      expect(tailBefore.every((node) => node !== null && node.isConnected)).toBe(true)

      // Resize across multiple 16px width buckets (1200 -> 1000 -> 800) with slight mounted-row wrap growth.
      for (const [nextWidth, nextMountedHeight] of [[1000, 188], [800, 196]] as const) {
        scrollerSize = { width: nextWidth, height: 700 }
        for (let i = 85; i < items.length; i += 1) {
          rowHeightByKey.set(items[i]!.key, nextMountedHeight)
        }
        act(() => {
          triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: nextWidth, height: 700 } })
        })

        // Unmounted prefix rows must retain their measured sizes (not wiped by virtualizer.measure()).
        expect(virtualizer.itemSizeCache.get(items[0]!.key)).toBe(measuredHeight)
        expect(virtualizer.itemSizeCache.get(items[40]!.key)).toBe(measuredHeight)

        // Visible tail rows must remain the exact same connected DOM nodes (zero unmount/remount).
        tailBefore.forEach((originalNode, offset) => {
          const idx = 96 + offset
          const currentNode = view.container.querySelector<HTMLElement>(`[data-index="${idx}"]`)
          expect(currentNode).toBe(originalNode)
          expect(currentNode?.isConnected).toBe(true)
        })
        expect(getCachedItemSize(scopeKey, resolveItemCacheKey(items[99]!)!, nextWidth)).toBe(nextMountedHeight)
      }

      // Returning to the previously measured 1200px width bucket immediately restores
      // cached 1200px heights for unmounted prefix rows without unmounting visible tail rows.
      virtualizer.itemSizeCache.set(items[0]!.key, 240)
      virtualizer.itemSizeCache.set(items[1]!.key, 240)
      scrollerSize = { width: 1200, height: 700 }
      for (let i = 85; i < items.length; i += 1) {
        rowHeightByKey.set(items[i]!.key, measuredHeight)
      }
      act(() => {
        triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 1200, height: 700 } })
      })
      expect(virtualizer.itemSizeCache.get(items[0]!.key)).toBe(measuredHeight)
      expect(virtualizer.itemSizeCache.get(items[1]!.key)).toBe(measuredHeight)
      expect(virtualizer.measurementsCache[0]?.size).toBe(measuredHeight)
      expect(virtualizer.measurementsCache[1]?.size).toBe(measuredHeight)
      tailBefore.forEach((originalNode, offset) => {
        const idx = 96 + offset
        expect(view.container.querySelector<HTMLElement>(`[data-index="${idx}"]`)).toBe(originalNode)
      })
    } finally {
      view.unmount()
      scroller.remove()
    }
  })

  it("keeps overscan rows mounted when resizing desktop width below 640px and preserves measured sizes on far-offscreen remount", () => {
    const scopeKey = "test:desktop-to-mobile-width-overscan"
    const items: FlatItem[] = [
      { kind: "divider", key: "date:msg:0", messageId: "narrow-0", dateLabel: "Today" },
      ...makeMessageItems("narrow", 20),
    ]
    rowHeightByKey.set("date:msg:0", 38)
    for (let i = 1; i < items.length; i += 1) {
      rowHeightByKey.set(items[i]!.key, 120)
    }

    const prevInnerWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 })
    scrollerSize = { width: 760, height: 480 }
    const scroller = createPreScrolledRoot(520)
    Object.defineProperty(scroller, "clientWidth", { configurable: true, get: () => scrollerSize.width })
    Object.defineProperty(scroller, "offsetWidth", { configurable: true, get: () => scrollerSize.width })

    const control = createMockScrollBridgeControl()
    vi.mocked(control.getMode).mockReturnValue("detached")
    const virtualizerRef: { current: VirtualizerInstance | null } = { current: null }
    const capture = (instance: VirtualizerInstance) => { virtualizerRef.current = instance }

    const view = render(
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        scrollElement={scroller}
        scrollBridgeControl={control}
        deferWarmScrollAttach={false}
        onVirtualizer={capture}
      />,
      { container: scroller },
    )
    try {
      const virtualizer = virtualizerRef.current!
      const scrollerRo = findResizeObserver(scroller)
      expect(scrollerRo).toBeDefined()

      const dividerBefore = view.container.querySelector<HTMLElement>('[data-index="0"]')
      const row1Before = view.container.querySelector<HTMLElement>('[data-index="1"]')
      expect(dividerBefore).not.toBeNull()
      expect(row1Before).not.toBeNull()
      expect(virtualizer.itemSizeCache.get("date:msg:0")).toBe(38)

      // Resizing desktop window below 640px must NOT regress warmSwitchOverscanReady to false
      // or drop overscan to 0 and unmount offscreen rows.
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 })
      scrollerSize = { width: 356, height: 480 }
      act(() => {
        triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 356, height: 480 } })
      })

      expect(virtualizer.options.overscan).toBe(8)
      expect(view.container.querySelector<HTMLElement>('[data-index="0"]')).toBe(dividerBefore)
      expect(view.container.querySelector<HTMLElement>('[data-index="1"]')).toBe(row1Before)
      expect(parsePx(row1Before!.style.top)).toBeGreaterThanOrEqual(38)

      // Scroll far enough down to unmount index 0, then scroll back until index 0 remounts
      // in far-offscreen overscan (while bucket 352 has no heightCache entry for date:msg:0).
      act(() => {
        scroller.scrollTop = 1800
        scroller.dispatchEvent(new Event("scroll"))
      })
      expect(view.container.querySelector<HTMLElement>('[data-index="0"]')).toBeNull()
      expect(virtualizer.itemSizeCache.get("date:msg:0")).toBe(38)

      act(() => {
        scroller.scrollTop = 620
        scroller.dispatchEvent(new Event("scroll"))
      })
      const dividerRemounted = view.container.querySelector<HTMLElement>('[data-index="0"]')
      const row1After = view.container.querySelector<HTMLElement>('[data-index="1"]')
      expect(dividerRemounted).not.toBeNull()
      expect(virtualizer.itemSizeCache.get("date:msg:0")).toBe(38)
      expect(parsePx(row1After!.style.top)).toBeGreaterThanOrEqual(38)
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevInnerWidth })
      view.unmount()
      scroller.remove()
    }
  })

  it("reads settled post-commit row heights on width resize instead of stale pre-commit ResizeObserver heights", () => {
    const scopeKey = "test:post-commit-resize-no-overlap"
    const items = makeInitialItems(false)
    scrollerSize = { width: 1120, height: 700 }
    for (const item of items) {
      rowHeightByKey.set(item.key, 80)
      recordMeasuredItemSize(scopeKey, resolveItemCacheKey(item)!, 80, 1120)
    }
    recordObservedScrollRect(scopeKey, 1120, 700)

    // Simulate a responsive/theme transition where row heights are still stale (80px)
    // when scroller ResizeObserver fires, then grow (+22px wrapped line) once React commits
    // the new viewportWidthBucket before useLayoutEffect runs.
    let widthCommitted = false
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key, prev) => {
      if (key) return widthCommitted ? 102 : 80
      return prev()
    })

    const view = render(
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        scrollBridgeControl={createMockScrollBridgeControl()}
        deferWarmScrollAttach={false}
      />,
    )
    try {
      const scroller = view.getByTestId("scroller")
      const scrollerRo = findResizeObserver(scroller)
      expect(scrollerRo).toBeDefined()

      // Inside scroller ResizeObserver, height is still 80px; row heights settle to 102px
      // before React flushes commit/useLayoutEffect.
      act(() => {
        scrollerSize = { width: 390, height: 700 }
        scrollerRo!.callback(
          [{ target: scroller, contentRect: { width: 390, height: 700 } } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        )
        widthCommitted = true
      })

      const rows = Array.from(view.container.querySelectorAll<HTMLElement>("[data-index]"))
        .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
      expect(rows.length).toBe(items.length)
      for (let i = 1; i < rows.length; i += 1) {
        const prevTop = parsePx(rows[i - 1]!.style.top)
        const nextTop = parsePx(rows[i]!.style.top)
        expect(nextTop).toBeGreaterThanOrEqual(prevTop + 102)
      }
      expect(getCachedItemSize(scopeKey, resolveItemCacheKey(items[0]!)!, 390)).toBe(102)
    } finally {
      view.unmount()
      restoreOffsetHeight()
    }
  })

  it("avoids synchronous scrollTop and offsetHeight forced layouts on warm mount, overscan expansion, and -240px upward scroll", async () => {
    const scopeKey = "test:zero-sync-layout-warm-and-upward-scroll"
    const items = makeMessageItems("perf", 40)
    const prevInnerWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 })
    // Seed exact viewport rect and cached tail rows (35..39), leaving upper rows (0..34) uncached
    // to mirror warm channel switches, thread toggles, and upward wheel scrolling.
    recordObservedScrollRect(scopeKey, 640, 700)
    for (let i = 35; i < items.length; i += 1) {
      rowHeightByKey.set(items[i]!.key, 90)
      recordMeasuredItemSize(scopeKey, resolveItemCacheKey(items[i]!)!, 90, 640)
    }
    for (let i = 0; i < 35; i += 1) {
      rowHeightByKey.set(items[i]!.key, 110)
    }

    let scrollTopReads = 0
    let offsetHeightReads = 0
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key, prev) => {
      if (key) {
        offsetHeightReads += 1
        return rowHeightByKey.get(key) ?? 110
      }
      return prev()
    })

    let currentScrollTop = 0
    const setupCountingScroller = (node: HTMLDivElement) => {
      installScrollerMetrics(node)
      Object.defineProperty(node, "scrollTop", {
        configurable: true,
        get: () => {
          scrollTopReads += 1
          return currentScrollTop
        },
        set: (value: number) => {
          currentScrollTop = value
        },
      })
    }

    const control = createMockScrollBridgeControl()
    let mode: "following" | "detached" = "following"
    vi.mocked(control.getMode).mockImplementation(() => mode)
    const raf = installMockRaf()

    try {
      const view = render(
        <VirtualListHarness
          items={items}
          scopeKey={scopeKey}
          scrollBridgeControl={control}
          setupScroller={setupCountingScroller}
        />,
      )
      // Frame 0 warm mount: zero synchronous scrollTop or offsetHeight reads.
      expect(scrollTopReads).toBe(0)
      expect(offsetHeightReads).toBe(0)

      // Frame 1 rAF + post-paint macrotask attaches scrollElement cleanly before Frame 2 overscan expands.
      raf.flushBatch()
      expect(scrollTopReads).toBe(0)
      expect(offsetHeightReads).toBe(0)
      await flushPostPaintTimer()
      expect(offsetHeightReads).toBe(0)

      // Frame 2 rAF expands warm overscan above viewport without sync offsetHeight reads.
      raf.flushBatch()
      expect(offsetHeightReads).toBe(0)

      // Simulate -240px upward wheel steps from tail while detached: newly exposed offscreen rows
      // inside [scrollOffset - 260, scrollOffset] must NOT trigger synchronous offsetHeight reads.
      const scroller = view.getByTestId("scroller")
      mode = "detached"
      currentScrollTop = 2400
      act(() => {
        scroller.dispatchEvent(new Event("scroll"))
      })
      offsetHeightReads = 0
      for (let step = 1; step <= 4; step += 1) {
        currentScrollTop = 2400 - step * 240
        act(() => {
          scroller.dispatchEvent(new Event("scroll"))
        })
      }
      expect(offsetHeightReads).toBe(0)

      // ResizeObserver settles exact uncached row height into heightCache cleanly.
      const sampleRow = view.container.querySelector<HTMLElement>('[data-index="20"]')
      expect(sampleRow).not.toBeNull()
      const rowRo = findResizeObserver(sampleRow!)
      expect(rowRo).toBeDefined()
      triggerResizeEntry(rowRo!, { target: sampleRow!, borderBoxSize: [{ blockSize: 110, inlineSize: 640 }] })
      expect(getCachedItemSize(scopeKey, resolveItemCacheKey(items[20]!)!, 640)).toBe(110)

      view.unmount()
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevInnerWidth })
      raf.restore()
      restoreOffsetHeight()
    }
  })

  it("defers _elementMaxScrollOffset (scrollHeight) past overscan and Frame 1 passive commits on thread toggle open and parent return", async () => {
    const prevInnerWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 })
    const raf = installMockRaf()
    try {
      // (a) Thread panel open: exact observed rect, uncached tail (shouldDeferWarmOverscan === false).
      // Must wait 2 rAFs + post-paint macrotask before attaching scrollElement and reading scrollHeight.
      const threadScope = "test:thread-toggle-open-uncached"
      const threadItems = makeMessageItems("thread", 15)
      recordObservedScrollRect(threadScope, 900, 700)
      let scrollHeightReads = 0
      const setupHeightCountingScroller = (node: HTMLDivElement) => {
        installScrollerMetrics(node)
        Object.defineProperty(node, "scrollHeight", {
          configurable: true,
          get: () => {
            scrollHeightReads += 1
            return 2400
          },
        })
      }

      const renderTracked = (
        items: FlatItem[],
        scopeKey: string,
        bridgeProxy?: ReturnType<typeof createVirtualizerBridgeProxy>,
      ) => {
        scrollHeightReads = 0
        const control = createMockScrollBridgeControl()
        const buildElement = (nextItems: FlatItem[]) => (
          <VirtualListHarness
            items={nextItems}
            scopeKey={scopeKey}
            scrollBridgeControl={control}
            bridgeProxy={bridgeProxy}
            setupScroller={setupHeightCountingScroller}
          />
        )
        const view = render(buildElement(items))
        return { view, rerenderItems: (nextItems: FlatItem[]) => view.rerender(buildElement(nextItems)) }
      }

      const { view: threadView, rerenderItems: rerenderThreadItems } = renderTracked(threadItems, threadScope)
      expect(scrollHeightReads).toBe(0)
      raf.flushBatch()
      await flushPostPaintTimer()
      expect(scrollHeightReads).toBe(0)
      raf.flushBatch()
      expect(scrollHeightReads).toBe(0)
      await flushPostPaintTimer()
      expect(scrollHeightReads).toBeGreaterThan(0)

      // Steady state (warmStage === 2): flipping shouldDeferWarmOverscan false -> true via a
      // newly cached tail arrival must keep warmStage at 2 with zero row unmount/remounts.
      const steadyRowsBefore = Array.from(threadView.container.querySelectorAll<HTMLElement>("[data-index]"))
      expect(steadyRowsBefore.length).toBeGreaterThan(5)
      const arrivedTail = makeMessageItem("thread-arrived-tail", 16)
      recordMeasuredItemSize(threadScope, resolveItemCacheKey(arrivedTail)!, 90, 900)
      rerenderThreadItems([...threadItems, arrivedTail])
      raf.flushBatch()
      await flushPostPaintTimer()
      raf.flushBatch()
      expect(steadyRowsBefore.every((row) => row.isConnected)).toBe(true)
      expect(threadView.container.querySelectorAll("[data-index]").length).toBeGreaterThan(5)
      threadView.unmount()

      // Unmounting between rAF #1 and rAF #2 cancels frame2 cleanly without attaching.
      const { view: cancelledThreadView } = renderTracked(threadItems, threadScope)
      raf.flushBatch()
      cancelledThreadView.unmount()
      raf.flushBatch()
      await flushPostPaintTimer()
      expect(scrollHeightReads).toBe(0)

      // (b) Warm deferred-overscan mount (exact observed rect + warm cached tail, shouldDeferWarmOverscan === true):
      // Must attach in Frame 1's post-paint valley (1 rAF + macrotask) while overscan stays 0,
      // then expand overscan on the following rAF so `_elementMaxScrollOffset` never races with overscan.
      const parentScope = "test:thread-toggle-parent-return"
      const parentItems = makeMessageItems("parent", 40)
      seedWarmScope(parentScope, parentItems, 900, 700, 90)
      const { view: parentView } = renderTracked(parentItems, parentScope)
      const initialRowCount = parentView.container.querySelectorAll("[data-index]").length
      expect(scrollHeightReads).toBe(0)
      raf.flushBatch()
      expect(scrollHeightReads).toBe(0)
      await flushPostPaintTimer()
      expect(scrollHeightReads).toBeGreaterThan(0)
      expect(parentView.container.querySelectorAll("[data-index]").length).toBe(initialRowCount)
      raf.flushBatch()
      expect(parentView.container.querySelectorAll("[data-index]").length).toBeGreaterThan(initialRowCount)
      parentView.unmount()

      // (c) Slow Frame 1 race guard: if rAF #2 fires before Frame 1's post-paint attach timer,
      // overscan stays deferred until after attach and then expands on the following rAF.
      const { view: raceView } = renderTracked(parentItems, parentScope)
      raf.flushBatch()
      raf.flushBatch()
      expect(scrollHeightReads).toBe(0)
      expect(raceView.container.querySelectorAll("[data-index]").length).toBe(initialRowCount)
      await flushPostPaintTimer()
      expect(scrollHeightReads).toBeGreaterThan(0)
      expect(raceView.container.querySelectorAll("[data-index]").length).toBe(initialRowCount)
      raf.flushBatch()
      expect(raceView.container.querySelectorAll("[data-index]").length).toBeGreaterThan(initialRowCount)
      raceView.unmount()

      // (d) Early syncObservedRect advancing warmStage to 2 before the armed Frame 1 attach timer
      // fires must stay monotonically at 2 without regressing overscan back to stage 1.
      const syncBridgeProxy = createVirtualizerBridgeProxy()
      const { view: earlySyncView } = renderTracked(parentItems, parentScope, syncBridgeProxy)
      raf.flushBatch()
      act(() => {
        syncBridgeProxy.syncObservedRect?.(640, 700)
      })
      const expandedRowsAfterSync = Array.from(earlySyncView.container.querySelectorAll<HTMLElement>("[data-index]"))
      expect(expandedRowsAfterSync.length).toBeGreaterThan(initialRowCount)
      await flushPostPaintTimer()
      expect(earlySyncView.container.querySelectorAll("[data-index]").length).toBeGreaterThan(initialRowCount)
      expect(expandedRowsAfterSync.every((row) => row.isConnected)).toBe(true)
      earlySyncView.unmount()
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevInnerWidth })
      raf.restore()
    }
  })

  it("skips recording expanded bot_memory_updated row heights in persistent heightCache while recording collapsed heights", () => {
    const scopeKey = "test:memory-update-expanded-cache-guard"
    const memItem: FlatItem = {
      kind: "message",
      key: "msg:id:mem-guard-1",
      m: {
        id: "mem-guard-1",
        seq: 1,
        type: "chat",
        grouped: false,
        authorId: "bot-1",
        authorName: "Elwira",
        content: "Updated memory (2 lines)",
        createdAt: "2026-12-19T08:30:00.000Z",
        botMemoryUpdate: {
          kind: "bot_memory_updated",
          version: 1,
          botId: "bot-1",
          eventId: "ev-mem-guard-1",
          occurredAt: "2026-12-19T08:30:00.000Z",
          memoryChanged: true,
          addedLines: 2,
          removedLines: 0,
        },
      },
    }
    const cacheKey = resolveItemCacheKey(memItem)!
    const control = createMockScrollBridgeControl()
    let liveHeight = 280
    let isExpanded = true
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key) => (key === memItem.key ? liveHeight : 500))
    const setupScroller = (el: HTMLDivElement) => setFixedClientSize(el, 390, 500)
    const onRowRef = (el: HTMLElement | null, measureRowElement: (node: HTMLElement | null) => void) => {
      if (el) {
        let marker = el.querySelector("[data-private-system-event='memory']") as HTMLDivElement | null
        if (!marker) {
          marker = document.createElement("div")
          marker.setAttribute("data-private-system-event", "memory")
          el.appendChild(marker)
        }
        if (isExpanded) marker.setAttribute("data-memory-update-expanded", "true")
        else marker.removeAttribute("data-memory-update-expanded")
      }
      measureRowElement(el)
    }

    try {
      const expandedView = render(
        <VirtualListHarness
          items={[memItem]}
          scopeKey={scopeKey}
          scrollBridgeControl={control}
          deferWarmScrollAttach={false}
          setupScroller={setupScroller}
          onRowRef={onRowRef}
        />,
      )
      expect(getCachedItemSize(scopeKey, cacheKey, 390)).toBeUndefined()
      expandedView.unmount()

      isExpanded = false
      liveHeight = 28
      const collapsedView = render(
        <VirtualListHarness
          items={[memItem]}
          scopeKey={scopeKey}
          scrollBridgeControl={control}
          deferWarmScrollAttach={false}
          setupScroller={setupScroller}
          onRowRef={onRowRef}
        />,
      )
      expect(getCachedItemSize(scopeKey, cacheKey, 390)).toBe(28)
      collapsedView.unmount()
    } finally {
      restoreOffsetHeight()
    }
  })

  it("defers synchronous offsetHeight reads and scroll attach on Commit #1 for cold desktop switches (deferInitialRowRead) without affecting default/WorkThread/mobile mounts", async () => {
    const prevInnerWidth = window.innerWidth
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 })
    let offsetHeightReads = 0
    const restoreOffsetHeight = mockRowOffsetHeight(() => {
      offsetHeightReads += 1
      return 84
    })
    try {
      // 1) Cold desktop switch with known fallback viewport (e.g. cold thread open or Inbox jump to unvisited text channel):
      // defers scrollElement attach, caps Commit #1 to <= 5 rows, and performs 0 sync offsetHeight reads.
      recordObservedScrollRect("test:other-desktop-channel", 900, 700)
      const coldThreadScope = "test:cold-desktop-thread-no-sync-read"
      const threadItems = makeMessageItems("cold-thread", 30)
      const coldVirtualizer: { current: VirtualizerInstance | null } = { current: null }
      const threadView = render(
        <VirtualListHarness
          items={threadItems}
          scopeKey={coldThreadScope}
          deferInitialRowRead
          scrollBridgeControl={createMockScrollBridgeControl()}
          setupScroller={installScrollerMetrics}
          onVirtualizer={(instance) => { coldVirtualizer.current = instance }}
        />,
      )
      expect(offsetHeightReads).toBe(0)
      expect(coldVirtualizer.current?.scrollElement).toBeNull()
      // Cold desktop switch budgets tail rows within [5, 14] to cover the 700px fallback viewport cleanly.
      const coldRowCount = threadView.container.querySelectorAll("[data-index]").length
      expect(coldRowCount).toBeGreaterThanOrEqual(5)
      expect(coldRowCount).toBeLessThanOrEqual(14)
      threadView.unmount()

      // 2) Default cold mount (e.g. WorkThreadView / mobile, deferInitialRowRead=false):
      // preserves synchronous Commit #1 measurement so exact row heights are available immediately.
      offsetHeightReads = 0
      const coldDefaultScope = "test:cold-default-sync-read"
      const defaultItems = makeMessageItems("cold-default", 5)
      const defaultView = render(
        <VirtualListHarness
          items={defaultItems}
          scopeKey={coldDefaultScope}
          scrollBridgeControl={createMockScrollBridgeControl()}
          setupScroller={installScrollerMetrics}
        />,
      )
      expect(offsetHeightReads).toBeGreaterThan(0)
      defaultView.unmount()

      // 3) P1-4: Cold desktop switch with an explicit jump target (?seq= / scrollToMessageId):
      // MUST still read actual DOM offsetHeight on Commit #1 so anchor positioning does not drift.
      offsetHeightReads = 0
      const coldJumpScope = "test:cold-desktop-explicit-jump-sync-read"
      const jumpItems = makeMessageItems("cold-jump", 10)
      const jumpView = render(
        <VirtualListHarness
          items={jumpItems}
          scopeKey={coldJumpScope}
          deferInitialRowRead
          hasExplicitJumpTarget
          scrollBridgeControl={createMockScrollBridgeControl()}
          setupScroller={installScrollerMetrics}
        />,
      )
      expect(offsetHeightReads).toBeGreaterThan(0)
      jumpView.unmount()

      // 4) Cold desktop unread channel (inbox_channel_jump: fallback rect, hasInitialPositionTarget=true
      // from unread divider, !hasExplicitJumpTarget): must mount directly at the estimated tail (not index 0),
      // defer pending scrollOffset delivery out of _willUpdate before _elementMaxScrollOffset(), and keep
      // synchronous offsetHeight reads at 0 through deferred attach + overscan expansion.
      offsetHeightReads = 0
      const coldUnreadScope = "test:cold-desktop-unread-tail-inbox-jump"
      const unreadItems = makeMessageItems("cold-unread", 40)
      const bridgeProxy = createVirtualizerBridgeProxy()
      const unreadVirtualizer: { current: VirtualizerInstance | null } = { current: null }
      const raf = installMockRaf()
      let scrollHeightReadDuringAttach = false
      let scrollOffsetWhenScrollHeightRead: number | null = null
      try {
        const unreadView = render(
          <VirtualListHarness
            items={unreadItems}
            scopeKey={coldUnreadScope}
            deferInitialRowRead
            hasInitialPositionTarget
            hasExplicitJumpTarget={false}
            scrollBridgeControl={createMockScrollBridgeControl()}
            bridgeProxy={bridgeProxy}
            setupScroller={(node) => {
              installScrollerMetrics(node)
              Object.defineProperty(node, "scrollHeight", {
                configurable: true,
                get: () => {
                  scrollHeightReadDuringAttach = true
                  scrollOffsetWhenScrollHeightRead = unreadVirtualizer.current?.scrollOffset ?? null
                  return 3600
                },
              })
            }}
            onVirtualizer={(instance) => { unreadVirtualizer.current = instance }}
          />,
        )
        const mountedIndexes = Array.from(unreadView.container.querySelectorAll<HTMLElement>("[data-index]"))
          .map((el) => Number(el.dataset.index))
        expect(mountedIndexes.length).toBeGreaterThanOrEqual(5)
        expect(mountedIndexes.length).toBeLessThanOrEqual(14)
        expect(Math.max(...mountedIndexes)).toBe(unreadItems.length - 1)
        expect(mountedIndexes).not.toContain(0)
        expect(offsetHeightReads).toBe(0)
        expect(scrollHeightReadDuringAttach).toBe(false)

        // Simulate resolveInitialTailEntry syncing a refined tail scrollTop before deferred attach.
        const initialEstimatedOffset = unreadVirtualizer.current?.scrollOffset ?? 0
        const refinedTailOffset = initialEstimatedOffset + 180
        bridgeProxy.syncScrollOffset(refinedTailOffset)

        raf.flushBatch()
        await flushPostPaintTimer()
        expect(scrollHeightReadDuringAttach).toBe(true)
        // _elementMaxScrollOffset() must have run BEFORE pendingOffset mutated virtualizer state.
        expect(scrollOffsetWhenScrollHeightRead).toBe(initialEstimatedOffset)
        expect(unreadVirtualizer.current?.scrollOffset).toBe(refinedTailOffset)
        expect(offsetHeightReads).toBe(0)

        raf.flushBatch()
        expect(unreadView.container.querySelectorAll("[data-index]").length).toBeGreaterThan(5)
        expect(offsetHeightReads).toBe(0)
        unreadView.unmount()
      } finally {
        raf.restore()
      }
    } finally {
      restoreOffsetHeight()
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevInnerWidth })
    }
  })

  it("skips remeasure on equivalent message_chain_fold clone, invalidates only the toggled fold cache entry on expand, and preserves DOM identity", () => {
    const scopeKey = "chain-fold-virt-scope"
    scrollerSize = { width: 640, height: 700 }
    const foldCollapsed: FlatItem = {
      kind: "message_chain_fold",
      key: "message-chain-fold:a2",
      groupId: "a2",
      count: 3,
      expanded: false,
      memberIds: ["a2", "a3", "a4"],
      hiddenMessageIds: ["a2", "a3", "a4"],
      participants: [{ id: "bot-alli", name: "Alli" }],
      replyTo: { id: "a1", authorId: "human-gus", authorName: "Gus", text: "Fix export overflow" },
    }
    const foldExpanded: FlatItem = { ...foldCollapsed, expanded: true }
    const baseItems: FlatItem[] = [makeMessageItem("m1", 1), foldCollapsed, makeMessageItem("m5", 5)]
    const clonedEquivalent: FlatItem[] = [baseItems[0]!, { ...foldCollapsed }, baseItems[2]!]
    const expandedItems: FlatItem[] = [baseItems[0]!, foldExpanded, baseItems[2]!]

    let foldRowHeight = 54
    const readsByIndex = new Map<number, number>()
    const onRowRef = makePerIndexOffsetHeightRef(readsByIndex, (idx) => (idx === 1 ? foldRowHeight : 88))
    let virtInstance: VirtualizerInstance | null = null
    const bridgeProxy = createVirtualizerBridgeProxy()
    const scrollBridgeControl = createMockScrollBridgeControl()
    const renderList = (items: FlatItem[]) => (
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        scrollBridgeControl={scrollBridgeControl}
        bridgeProxy={bridgeProxy}
        setupScroller={installScrollerMetrics}
        onRowRef={onRowRef}
        onVirtualizer={(instance) => { virtInstance = instance }}
      />
    )
    const view = render(renderList(baseItems))
    const row0Before = view.container.querySelector('[data-index="0"]')
    const row1Before = view.container.querySelector('[data-index="1"]')
    expect(row0Before).not.toBeNull()
    expect(row1Before).not.toBeNull()
    expect(virtInstance!.itemSizeCache.get(foldCollapsed.key)).toBe(54)
    expect(virtInstance!.itemSizeCache.get(baseItems[0]!.key)).toBe(88)
    expect(getCachedItemSize(scopeKey, resolveItemCacheKey(foldCollapsed)!, 640)).toBe(54)

    const measureElementSpy = vi.spyOn(virtInstance!, "measureElement")
    const readsBeforeClone = new Map(readsByIndex)

    // Equivalent clone must skip DOM offsetHeight reads and measureElement completely while preserving DOM identity.
    view.rerender(renderList(clonedEquivalent))
    expect(measureElementSpy).not.toHaveBeenCalled()
    expect(readsByIndex.get(0)).toBe(readsBeforeClone.get(0))
    expect(readsByIndex.get(1)).toBe(readsBeforeClone.get(1))
    expect(readsByIndex.get(2)).toBe(readsBeforeClone.get(2))
    expect(view.container.querySelector('[data-index="1"]')).toBe(row1Before)
    expect(virtInstance!.itemSizeCache.get(foldCollapsed.key)).toBe(54)

    // Toggling expanded invalidates & remeasures ONLY the fold row (index 1), not unchanged sibling rows (index 0 / 2),
    // updates itemSizeCache + HEIGHT_CACHE under the expanded fingerprint, and never unmounts/remounts the row wrapper.
    foldRowHeight = 72
    view.rerender(renderList(expandedItems))
    expect(measureElementSpy).toHaveBeenCalledTimes(1)
    expect(measureElementSpy).toHaveBeenCalledWith(row1Before)
    expect(readsByIndex.get(1)).toBe((readsBeforeClone.get(1) ?? 0) + 1)
    expect(readsByIndex.get(0)).toBe(readsBeforeClone.get(0))
    expect(readsByIndex.get(2)).toBe(readsBeforeClone.get(2))
    expect(virtInstance!.itemSizeCache.get(foldExpanded.key)).toBe(72)
    expect(virtInstance!.itemSizeCache.get(baseItems[0]!.key)).toBe(88)
    expect(getCachedItemSize(scopeKey, resolveItemCacheKey(foldExpanded)!, 640)).toBe(72)
    expect(view.container.querySelector('[data-index="0"]')).toBe(row0Before)
    expect(view.container.querySelector('[data-index="1"]')).toBe(row1Before)

    measureElementSpy.mockRestore()
    view.unmount()
  })

  it("synchronously remeasures mounted rows and invalidates offscreen itemSizeCache when hasBotTask flips (P1-4)", () => {
    const scopeKey = "channel:has-bot-task-remeasure"
    const m0 = makeMessageItem("m0", 1)
    const m1 = makeMessageItem("m1", 2)
    // Add enough items so the last item is offscreen (> 700px viewport)
    const tail = makeMessageItems("tail", 20, 3)
    const baseItems: FlatItem[] = [m0, m1, ...tail]
    const offscreenIdx = baseItems.length - 1
    const offscreenPlain = baseItems[offscreenIdx]!
    const offscreenWithTask: FlatItem = offscreenPlain.kind === "message"
      ? { ...offscreenPlain, hasBotTask: true }
      : offscreenPlain
    const m1WithTask: FlatItem = m1.kind === "message" ? { ...m1, hasBotTask: true } : m1

    // Estimate increases when hasBotTask is true
    expect(resolveItemSize(scopeKey, m1WithTask, 640)).toBeGreaterThan(resolveItemSize(scopeKey, m1, 640))

    let m1Height = 88
    const readsByIndex = new Map<number, number>()
    const onRowRef = makePerIndexOffsetHeightRef(readsByIndex, (idx) => (idx === 1 ? m1Height : 88))
    let virtInstance: VirtualizerInstance | null = null
    const bridgeProxy = createVirtualizerBridgeProxy()
    const scrollBridgeControl = createMockScrollBridgeControl()
    const renderList = (items: FlatItem[]) => (
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        scrollBridgeControl={scrollBridgeControl}
        bridgeProxy={bridgeProxy}
        setupScroller={installScrollerMetrics}
        onRowRef={onRowRef}
        onVirtualizer={(instance) => { virtInstance = instance }}
      />
    )
    const view = render(renderList(baseItems))
    const row1 = view.container.querySelector('[data-index="1"]')
    expect(row1).not.toBeNull()
    expect(virtInstance!.itemSizeCache.get(m1.key)).toBe(88)

    // Pre-populate stale offscreen measurement in itemSizeCache
    virtInstance!.itemSizeCache.set(offscreenPlain.key, 88)
    const measureElementSpy = vi.spyOn(virtInstance!, "measureElement")

    // Flip hasBotTask on mounted row 1 (same m1.m reference!) AND offscreen tail row
    m1Height = 122
    const nextItems = baseItems.map((it, idx) => (idx === 1 ? m1WithTask : idx === offscreenIdx ? offscreenWithTask : it))
    view.rerender(renderList(nextItems))

    // Mounted row 1 was synchronously remeasured without remeasuring unchanged sibling row 0
    expect(measureElementSpy).toHaveBeenCalledTimes(1)
    expect(measureElementSpy).toHaveBeenCalledWith(row1)
    expect(virtInstance!.itemSizeCache.get(m1.key)).toBe(122)
    // Offscreen row's stale itemSizeCache entry (88) was evicted and resized to the new hasBotTask estimate
    const expectedOffscreenSize = resolveItemSize(scopeKey, offscreenWithTask, 640)
    expect(expectedOffscreenSize).not.toBe(88)
    expect(virtInstance!.itemSizeCache.get(offscreenPlain.key)).toBe(expectedOffscreenSize)
    expect(virtInstance!.measurementsCache[offscreenIdx]!.size).toBe(expectedOffscreenSize)

    measureElementSpy.mockRestore()
    view.unmount()
  })

  it("synchronously measures newly mounted fold-expanded rows shifted past prevItems.length and evicts stale pre-fold itemSizeCache on collapse", () => {
    const scopeKey = "test:fold-expand-sync-measure"
    scrollerSize = { width: 480, height: 640 }
    const m0 = makeMessageItem("m0", 1)
    const stepA: FlatItem = {
      kind: "message",
      key: "msg:step-a",
      m: {
        id: "step-a",
        type: "chat",
        seq: 2,
        authorId: "bot-1",
        content: "Expanded step A",
        createdAt: "2026-10-21T01:00:10Z",
        grouped: false,
        replyTo: { id: "m0", authorName: "Gus", text: "Root" },
      },
      paddingTop: 8,
      paddingBottom: 8,
    }
    const stepAExpanded: FlatItem = {
      kind: "message",
      key: "msg:step-a",
      chainRole: "step-first",
      m: {
        id: "step-a",
        type: "chat",
        seq: 2,
        authorId: "bot-1",
        content: "Expanded step A",
        createdAt: "2026-10-21T01:00:10Z",
        grouped: false,
        replyTo: undefined,
      },
      paddingTop: 4,
      paddingBottom: 4,
    }
    const stepBExpanded: FlatItem = {
      kind: "message",
      key: "msg:step-b",
      chainRole: "step-last",
      m: {
        id: "step-b",
        type: "chat",
        seq: 3,
        authorId: "bot-1",
        content: "Expanded step B",
        createdAt: "2026-10-21T01:00:20Z",
        grouped: true,
      },
      paddingTop: 4,
      paddingBottom: 4,
    }
    const foldCollapsed: FlatItem = {
      kind: "message_chain_fold",
      key: "message-chain-fold:step-a",
      groupId: "step-a",
      count: 2,
      expanded: false,
      memberIds: ["step-a", "step-b"],
      hiddenMessageIds: ["step-a", "step-b"],
      participants: [{ id: "bot-1", name: "Bot" }],
      replyTo: { id: "m0", authorId: "u1", authorName: "Gus", text: "Root" },
      paddingTop: 8,
      paddingBottom: 4,
    }
    const foldExpanded: FlatItem = { ...foldCollapsed, expanded: true }
    const conclusion = makeMessageItem("m4", 4)

    const heightByKey = new Map<string, number>([
      ["msg:m0", 88],
      ["msg:step-a", 136],
      ["msg:step-b", 184],
      ["message-chain-fold:step-a", 66],
      ["msg:m4", 96],
    ])
    const readsByKey = new Map<string, number>()
    let virtInstance: VirtualizerInstance | null = null
    const control = createMockScrollBridgeControl()
    const onRowRef = (node: HTMLElement | null, measureRowElement: (el: HTMLElement | null) => void) => {
      if (node) {
        const key = node.getAttribute("data-row-key") ?? ""
        Object.defineProperty(node, "offsetHeight", {
          configurable: true,
          get() {
            readsByKey.set(key, (readsByKey.get(key) ?? 0) + 1)
            return heightByKey.get(key) ?? 80
          },
        })
      }
      measureRowElement(node)
    }
    const renderList = (items: FlatItem[]) => (
      <VirtualListHarness
        items={items}
        scopeKey={scopeKey}
        scrollBridgeControl={control}
        deferWarmScrollAttach={false}
        scrollerStyle={{ overflow: "auto", height: 640, width: 480 }}
        onVirtualizer={(instance) => { virtInstance = instance }}
        onRowRef={onRowRef}
      />
    )

    // 1. Start unfolded so step-a (with replyTo, 136px) is recorded in itemSizeCache.
    const view = render(renderList([m0, stepA, conclusion]))
    expect(virtInstance!.itemSizeCache.get("msg:step-a")).toBe(136)

    // 2. Collapse into fold row -> step-a is removed from items and evicted from itemSizeCache!
    view.rerender(renderList([m0, foldCollapsed, conclusion]))
    expect(virtInstance!.itemSizeCache.has("msg:step-a")).toBe(false)

    // 3. Expand fold: step-a now has stripped replyTo (74px) and step-b mounts at idx=3 >= prevLen(3)!
    // Both MUST be measured synchronously (no ResizeObserver defer, no stale 136px pre-fold height!).
    heightByKey.set("msg:step-a", 74)
    readsByKey.clear()
    view.rerender(renderList([m0, foldExpanded, stepAExpanded, stepBExpanded, conclusion]))

    expect(readsByKey.get("msg:step-a") ?? 0).toBeGreaterThanOrEqual(1)
    expect(readsByKey.get("msg:step-b") ?? 0).toBeGreaterThanOrEqual(1)
    expect(virtInstance!.itemSizeCache.get("msg:step-a")).toBe(74)
    expect(virtInstance!.itemSizeCache.get("msg:step-b")).toBe(184)
    expect(virtInstance!.measurementsCache[2]?.size).toBe(74)
    expect(virtInstance!.measurementsCache[3]?.size).toBe(184)
    // Verify no overlap: conclusion top equals exact sum of preceding heights (88 + 66 + 74 + 184 = 412).
    const conclusionNode = view.container.querySelector<HTMLElement>('[data-row-key="msg:m4"]')!
    expect(parsePx(conclusionNode.style.top)).toBe(88 + 66 + 74 + 184)
    view.unmount()
  })

  it("marks first ResizeObserver measurement of an estimated row as initial estimate resolution and clears it on subsequent resizes", () => {
    const scopeKey = "scope-initial-estimate-resolution"
    recordObservedScrollRect(scopeKey, 390, 736)
    const items = Array.from({ length: 12 }, (_, idx) => makeMessageItem(`est-${idx}`, idx + 1))
    const calls: Array<{ key: string | number; isInitial?: boolean }> = []
    const control = createMockScrollBridgeControl()
    control.getMode = vi.fn(() => "detached" as const)
    control.shouldAdjustScrollPositionOnItemSizeChange = vi.fn((item, _d, _o, isInitial) => {
      calls.push({ key: item.key, isInitial })
      return Boolean(isInitial)
    })
    let virt: VirtualizerInstance | null = null
    const view = render(
      <VirtualListHarness
        items={items} scopeKey={scopeKey} scrollBridgeControl={control}
        deferWarmScrollAttach={false} deferInitialRowRead
        scrollerStyle={{ overflow: "auto", height: 736, width: 390 }}
        onVirtualizer={(instance) => { virt = instance }}
      />,
    )
    const row = view.container.querySelector<HTMLElement>('[data-row-key="msg:est-0"]')!
    const entry = (blockSize: number) => ({ borderBoxSize: [{ inlineSize: 390, blockSize }] }) as unknown as ResizeObserverEntry
    act(() => {
      virt!.resizeItem(0, virt!.options.measureElement!(row, entry(190), virt!))
      virt!.resizeItem(0, virt!.options.measureElement!(row, entry(240), virt!))
    })
    expect(calls).toEqual([{ key: "msg:est-0", isInitial: true }, { key: "msg:est-0", isInitial: false }])
    view.unmount()
  })

  it("defers overscan on cold mobile (!hasObserved, innerWidth < 640) and avoids innerWidth reads once scroll rect is cached", () => {
    const prevDescriptor = Object.getOwnPropertyDescriptor(window, "innerWidth")
    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
    try {
      // Cold mobile (!hasObserved): innerWidth = 390 defers overscan until 2 rAFs complete.
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 })
      const coldItems = Array.from({ length: 12 }, (_, idx) => makeMessageItem(`cold-mob-${idx}`, idx + 1))
      const coldControl = createMockScrollBridgeControl()
      let coldVirt: VirtualizerInstance | null = null
      const coldView = render(
        <VirtualListHarness
          items={coldItems}
          scopeKey="scope-cold-mobile-defer-overscan"
          scrollBridgeControl={coldControl}
          scrollerStyle={{ overflow: "auto", height: 736, width: 390 }}
          onVirtualizer={(instance) => { coldVirt = instance }}
        />,
      )
      expect(coldVirt!.options.overscan).toBe(0)
      act(() => { rafCallbacks.shift()?.(16) })
      expect(coldVirt!.options.overscan).toBe(0)
      act(() => { rafCallbacks.shift()?.(32) })
      expect(coldVirt!.options.overscan).toBeGreaterThan(0)
      coldView.unmount()

      // Warm mobile (hasObserved): rerender reads cached scopeObserved.rect.width with 0 window.innerWidth reads.
      const warmScopeKey = "scope-warm-mobile-no-inner-width"
      recordObservedScrollRect(warmScopeKey, 390, 736)
      const warmItems = Array.from({ length: 12 }, (_, idx) => makeMessageItem(`mob-${idx}`, idx + 1))
      const warmControl = createMockScrollBridgeControl()
      const warmView = render(
        <VirtualListHarness
          items={warmItems}
          scopeKey={warmScopeKey}
          scrollBridgeControl={warmControl}
          scrollerStyle={{ overflow: "auto", height: 736, width: 390 }}
        />,
      )
      const innerWidthGetter = vi.fn(() => 390)
      Object.defineProperty(window, "innerWidth", { configurable: true, get: innerWidthGetter })
      warmView.rerender(
        <VirtualListHarness
          items={[...warmItems, makeMessageItem("mob-12", 13)]}
          scopeKey={warmScopeKey}
          scrollBridgeControl={warmControl}
          scrollerStyle={{ overflow: "auto", height: 736, width: 390 }}
        />,
      )
      expect(innerWidthGetter).not.toHaveBeenCalled()
      warmView.unmount()
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
      if (prevDescriptor) Object.defineProperty(window, "innerWidth", prevDescriptor)
      else Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 })
    }
  })

  it("budgets compact fold-pill tail rows up to 14 to fill viewport and notifies total size synchronously while following", () => {
    const scopeKey = "test:fold-pill-budget-and-sync-following"
    const compactItems: FlatItem[] = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0
        ? {
            kind: "message_chain_fold" as const,
            key: `message-chain-fold:g-${i}`,
            groupId: `g-${i}`,
            count: 3,
            expanded: false,
            memberIds: [`m-${i}-1`, `m-${i}-2`, `m-${i}-3`],
            hiddenMessageIds: [`m-${i}-1`, `m-${i}-2`, `m-${i}-3`],
            participants: [{ id: "u-a", name: "Alex" }],
          }
        : makeMessageItem(`m-${i}`, i + 1),
    )
    const adapter: HeightCacheAdapter = {
      normalizeViewportWidthBucket: () => 800,
      recordMeasuredItemSize: () => {},
      resolveItemSize: () => 66,
      resolveItemCacheKey: (item) => item.key,
      getCachedItemSize: () => 66,
      getInitialObservedScrollRect: () => ({ width: 800, height: 960, exact: true }),
      recordObservedScrollRect: () => {},
    }
    const raf = installMockRaf()
    const notifyCalls: Array<{ defer: boolean; totalSize: number }> = []
    let mode: "following" | "detached" = "following"
    const control: ScrollBridgeControl = {
      ...createMockScrollBridgeControl(),
      getMode: () => mode,
      notifyTotalSizeChanged: (payload) => { notifyCalls.push({ defer: Boolean(payload?.defer), totalSize: payload?.totalSize ?? 0 }) },
    }
    let latestRows: number[] = []
    let virtualizerRef: VirtualizerInstance | null = null
    try {
      const view = render(
        <VirtualListHarness
          items={compactItems}
          scopeKey={scopeKey}
          heightCache={adapter}
          scrollBridgeControl={control}
          deferWarmScrollAttach={false}
          setupScroller={(node) => setFixedClientSize(node, 800, 960)}
          scrollerStyle={{ overflow: "auto", height: 960, width: 800 }}
          renderRows={false}
          onRowsLayout={(rows) => { latestRows = rows }}
          onVirtualizer={(v) => { virtualizerRef = v }}
        />,
      )
      // 960 / 66 = 14.54 -> capped cleanly at 14 tail rows on Frame 0
      expect(latestRows.length).toBe(14)

      notifyCalls.length = 0
      act(() => {
        virtualizerRef!.resizeItem(19, 132)
      })
      expect(notifyCalls.some((c) => c.defer === false)).toBe(true)

      notifyCalls.length = 0
      mode = "detached"
      act(() => {
        virtualizerRef!.resizeItem(18, 120)
      })
      expect(notifyCalls.some((c) => c.defer === true)).toBe(true)
      view.unmount()
    } finally {
      raf.restore()
    }
  })
})
