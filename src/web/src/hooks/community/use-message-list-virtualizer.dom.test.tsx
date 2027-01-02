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
  onRender?: () => void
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
  onRender,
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
  onRender?.()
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

const overflowStyle = (width: number, height: number): React.CSSProperties => ({ overflow: "auto", height, width })

const queryIndex = (view: ReturnType<typeof render>, idx: number) =>
  view.container.querySelector<HTMLElement>(`[data-index="${idx}"]`)

const dispatchScroll = (scroller: HTMLElement, top?: number) => {
  act(() => {
    if (top !== undefined) scroller.scrollTop = top
    scroller.dispatchEvent(new Event("scroll"))
  })
}

function stubWindowInnerWidth(width: number): () => void {
  const prevDescriptor = Object.getOwnPropertyDescriptor(window, "innerWidth")
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width })
  return () => {
    if (prevDescriptor) Object.defineProperty(window, "innerWidth", prevDescriptor)
    else Object.defineProperty(window, "innerWidth", { configurable: true, value: 1024 })
  }
}

type HarnessOverrides = Omit<VirtualListHarnessProps, "scrollBridgeControl"> & {
  scrollBridgeControl?: ScrollBridgeControl
}

function renderVirtualList(props: HarnessOverrides, options?: Parameters<typeof render>[1]) {
  const control = props.scrollBridgeControl ?? createMockScrollBridgeControl()
  let latestVirtualizer: VirtualizerInstance | null = null
  const build = (overrides: Partial<HarnessOverrides> = {}) => {
    const merged = { ...props, ...overrides }
    const userOnVirtualizer = merged.onVirtualizer
    return (
      <VirtualListHarness
        {...merged}
        scrollBridgeControl={merged.scrollBridgeControl ?? control}
        onVirtualizer={(instance) => {
          latestVirtualizer = instance
          userOnVirtualizer?.(instance)
        }}
      />
    )
  }
  const view = render(build(), options)
  return {
    view,
    control,
    getVirtualizer: () => latestVirtualizer,
    rerenderWith: (overrides: Partial<HarnessOverrides>) => view.rerender(build(overrides)),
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
    const { view, control, rerenderWith } = renderVirtualList({ items: makeInitialItems(false) })

    const container = view.container.querySelector<HTMLElement>("[data-message-rows]")!
    const row2 = queryIndex(view, 2)!
    const row3 = queryIndex(view, 3)!

    expect(parsePx(row2.style.top)).toBe(228)
    expect(parsePx(row3.style.top)).toBe(345)
    expect(parsePx(container.style.height)).toBe(438)

    vi.mocked(control.notifyTotalSizeChanged).mockClear()
    vi.mocked(control.shouldAdjustScrollPositionOnItemSizeChange).mockClear()

    rowHeightByKey.set("msg:general-0", 151)
    rerenderWith({ items: makeInitialItems(true) })

    expect(parsePx(row2.style.top)).toBe(228)
    expect(parsePx(row3.style.top)).toBe(379)
    expect(parsePx(row3.style.top)).toBeGreaterThanOrEqual(parsePx(row2.style.top) + 151)
    expect(parsePx(container.style.height)).toBe(472)
    expect(control.shouldAdjustScrollPositionOnItemSizeChange).toHaveBeenCalledTimes(1)
    expect(control.notifyTotalSizeChanged).toHaveBeenCalledTimes(1)
  })

  it("synchronously shifts following rows up when a mounted row shrinks on items update", () => {
    rowHeightByKey.set("msg:general-0", 151)
    const { view, rerenderWith } = renderVirtualList({ items: makeInitialItems(true) })

    const container = view.container.querySelector<HTMLElement>("[data-message-rows]")!
    const row3 = queryIndex(view, 3)!
    expect(parsePx(row3.style.top)).toBe(379)
    expect(parsePx(container.style.height)).toBe(472)

    rowHeightByKey.set("msg:general-0", 117)
    rerenderWith({ items: makeInitialItems(false) })

    expect(parsePx(row3.style.top)).toBe(345)
    expect(parsePx(container.style.height)).toBe(438)
  })

  it("does not re-notify when items changes without any mounted row height change", () => {
    const { control, rerenderWith } = renderVirtualList({ items: makeInitialItems(false) })

    vi.mocked(control.notifyTotalSizeChanged).mockClear()
    vi.mocked(control.shouldAdjustScrollPositionOnItemSizeChange).mockClear()

    rerenderWith({ items: makeInitialItems(false) })

    expect(control.shouldAdjustScrollPositionOnItemSizeChange).not.toHaveBeenCalled()
    expect(control.notifyTotalSizeChanged).not.toHaveBeenCalled()
  })

  it("skips item-update re-measure while scroll container is hidden and re-measures on visibility restore", () => {
    const { view, rerenderWith } = renderVirtualList({ items: makeInitialItems(false) })
    const scroller = view.getByTestId("scroller")
    const row3 = queryIndex(view, 3)!
    expect(parsePx(row3.style.top)).toBe(345)

    scrollerSize = { width: 0, height: 0 }
    rowHeightByKey.set("msg:general-0", 151)
    rerenderWith({ items: makeInitialItems(true) })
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

    const { view, getVirtualizer } = renderVirtualList(
      { items: manyItems, scopeKey: "test:pre-scrolled", scrollElement: scroller, scrollBridgeControl: control },
      { container: scroller },
    )
    try {
      expect(scroller.scrollTop).toBe(2400)
      expect(control.writeFencedScrollTop).not.toHaveBeenCalledWith(0, expect.anything())
      expect(getVirtualizer()?.scrollOffset).toBe(2400)

      dispatchScroll(scroller, 1800)
      expect(getVirtualizer()?.scrollOffset).toBe(1800)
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

    const { view, getVirtualizer, rerenderWith } = renderVirtualList(
      { items, scopeKey: "test:live-adjustment", scrollElement: scroller, scrollBridgeControl: control },
      { container: scroller },
    )
    try {
      expect(getVirtualizer()?.scrollOffset).toBe(1000)

      vi.mocked(control.shouldAdjustScrollPositionOnItemSizeChange).mockReturnValue(true)
      scroller.scrollTop = 3500
      vi.mocked(control.writeFencedScrollTop).mockClear()

      rowHeightByKey.set("msg:general-0", 157)
      rerenderWith({ items: makeInitialItems(true) })

      expect(control.writeFencedScrollTop).toHaveBeenCalledWith(3540, undefined)
      expect(scroller.scrollTop).toBe(3540)
      expect(getVirtualizer()?.scrollOffset).toBe(3540)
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
      const { control, rerenderWith } = renderVirtualList({ items })
      expect(control.notifyTotalSizeChanged).toHaveBeenCalledTimes(1)

      // Rerendering with a fresh array containing identical item objects skips DOM offsetHeight reads.
      const readsAfterMount = rowOffsetHeightReads
      rerenderWith({ items: [...items] })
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
      const { view } = renderVirtualList({ items })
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
      expect(parsePx(queryIndex(view, 2)!.style.top)).toBe(216)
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
    const baseProps = { scopeKey, scrollerStyle: overflowStyle(446, 700) }

    const { view: warmView } = renderVirtualList({ ...baseProps, items: manyItems, hasInitialPositionTarget: false })
    expect(queryIndex(warmView, 39)).not.toBeNull()
    expect(queryIndex(warmView, 0)).toBeNull()
    warmView.unmount()

    let warmRowOffsetHeightReads = 0
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key, prev) => {
      if (key) warmRowOffsetHeightReads += 1
      return prev()
    })
    try {
      const { view: zeroReadWarmView } = renderVirtualList({ ...baseProps, items: manyItems, hasInitialPositionTarget: false })
      expect(warmRowOffsetHeightReads).toBe(0)
      zeroReadWarmView.unmount()

      // Even when items start empty on Render 1, a warm scope's first row batch
      // (including hidden 0px leading) skips offsetHeight reads.
      const delayedItemsWithHiddenLeading: FlatItem[] = [
        { kind: "leading", key: "rail:leading", hidden: true },
        ...manyItems,
      ]
      const { view: delayedView, rerenderWith } = renderVirtualList({ ...baseProps, items: [] })
      rerenderWith({ items: delayedItemsWithHiddenLeading })
      expect(warmRowOffsetHeightReads).toBe(0)
      delayedView.unmount()
    } finally {
      restoreOffsetHeight()
    }

    const { view: targetedView } = renderVirtualList({ ...baseProps, items: manyItems, hasInitialPositionTarget: true })
    expect(queryIndex(targetedView, 0)).not.toBeNull()
    expect(queryIndex(targetedView, 39)).toBeNull()
    targetedView.unmount()
  })

  it("seeds warm observeRect without synchronous clientWidth/clientHeight reads and updates from ResizeObserver contentRect", async () => {
    const scopeKey = "test:warm-observe-rect"
    recordObservedScrollRect(scopeKey, 446, 700)
    const stableItems = makeInitialItems(false)
    const lastMessage = stableItems.findLast((item) => item.kind === "message")!
    recordMeasuredItemSize(scopeKey, resolveItemCacheKey(lastMessage)!, 93, 446)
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
    const mount = () => renderVirtualList({ items: stableItems, scopeKey, setupScroller: setupCountingScroller }).view
    try {
      const view = mount()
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
      mount().unmount()
      expect(raf.cancelSpy).toHaveBeenCalled()

      // Unmounting between rAF and post-paint timer cancels the timer cleanly.
      const timerCancelView = mount()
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
    let prePositionedDuringRef = 0
    let preLayoutTops: string[] = []

    const sharedProps = {
      items: manyItems,
      scrollerStyle: overflowStyle(390, 700),
      onRowRef: (node: HTMLElement | null, measureRowElement: (el: HTMLElement | null) => void) => {
        measureRowElement(node)
        if (node && node.style.top !== "") prePositionedDuringRef += 1
      },
      onMountLayout: (scroller: HTMLElement | null) => {
        preLayoutTops = Array.from(scroller?.querySelectorAll<HTMLElement>("[data-index]") ?? []).map((el) => el.style.top)
      },
    }

    const { view: coldView } = renderVirtualList({ ...sharedProps, scopeKey: coldScopeKey, hasInitialPositionTarget: false })
    expect(queryIndex(coldView, 0)).not.toBeNull()
    expect(queryIndex(coldView, 39)).toBeNull()
    expect(prePositionedDuringRef).toBeGreaterThan(0)
    expect(preLayoutTops.length).toBeGreaterThan(0)
    expect(preLayoutTops.every((top) => top.endsWith("px"))).toBe(true)
    coldView.unmount()

    prePositionedDuringRef = 0
    preLayoutTops = []
    const { view: warmView } = renderVirtualList({ ...sharedProps, scopeKey: warmScopeKey, hasInitialPositionTarget: false })
    expect(queryIndex(warmView, 39)).not.toBeNull()
    expect(queryIndex(warmView, 0)).toBeNull()
    expect(prePositionedDuringRef).toBeGreaterThan(0)
    expect(preLayoutTops.length).toBeGreaterThan(0)
    expect(preLayoutTops.every((top) => top.endsWith("px"))).toBe(true)
    warmView.unmount()

    const { view: targetedView } = renderVirtualList({ ...sharedProps, scopeKey: warmScopeKey, hasInitialPositionTarget: true })
    expect(queryIndex(targetedView, 0)).not.toBeNull()
    expect(queryIndex(targetedView, 39)).toBeNull()
    targetedView.unmount()
  })

  it("reuses cached warm-mount row heights without offsetHeight reads while measuring uncached rows accurately", () => {
    const scopeKey = "test:warm-mixed-cached-uncached"
    const items: FlatItem[] = [makeMessageItem("m-cached", 1), makeMessageItem("m-uncached", 2)]
    recordObservedScrollRect(scopeKey, 480, 640)
    recordMeasuredItemSize(scopeKey, resolveItemCacheKey(items[0]!)!, 92, 480)

    const offsetHeightReadsByIndex = new Map<number, number>()
    const { view } = renderVirtualList({
      items,
      scopeKey,
      scrollerStyle: overflowStyle(480, 640),
      onRowRef: makePerIndexOffsetHeightRef(offsetHeightReadsByIndex, (idx) => (idx === 0 ? 92 : 118)),
    })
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
      const { view } = renderVirtualList({
        items: manyItems,
        scopeKey,
        scrollBridgeControl: control,
        scrollerStyle: overflowStyle(446, 700),
      })
      expect(queryIndex(view, 39)).not.toBeNull()
      expect(queryIndex(view, 0)).toBeNull()

      // Flush Frame 1 rAF + post-paint attach while scroller.scrollTop is still 0 and initial tail entry is pending.
      raf.flushBatch()
      await flushPostPaintTimer()

      // Tail rows must stay mounted instead of flashing back to index 0.
      expect(queryIndex(view, 39)).not.toBeNull()
      expect(queryIndex(view, 0)).toBeNull()

      // Once initial tail entry finishes, real scroll-to-top events sync normally.
      pendingTail = false
      dispatchScroll(view.getByTestId("scroller"), 0)
      expect(queryIndex(view, 0)).not.toBeNull()
      view.unmount()
    } finally {
      raf.restore()
    }
  })

  it("attaches immediately on non-exact fallback rect and switches width bucket via bridgeProxy.syncObservedRect", () => {
    recordObservedScrollRect("test:other-full-scope", 900, 700)
    const fallbackScope = "test:fallback-unseen-scope"
    const items = makeInitialItems(false)
    const raf = installMockRaf()
    const bridgeProxy = createVirtualizerBridgeProxy()

    try {
      // Non-exact fallback rect attaches scrollElement immediately on Frame 1 (ResizeObserver present before rAF).
      const { view: fallbackView } = renderVirtualList({ items, scopeKey: fallbackScope, bridgeProxy })
      expect(findResizeObserver(fallbackView.getByTestId("scroller"))).toBeDefined()
      fallbackView.unmount()

      // Exact warm scope defers attach on Frame 1, and syncObservedRect switches width bucket & attaches immediately.
      const warmScope = "test:exact-warm-sync-rect"
      recordObservedScrollRect(warmScope, 446, 700)
      recordMeasuredItemSize(warmScope, resolveItemCacheKey(items[items.length - 1]!)!, 93, 446)
      const { view: warmView } = renderVirtualList({ items, scopeKey: warmScope, bridgeProxy })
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

    const { view } = renderVirtualList({ items, scopeKey, deferWarmScrollAttach: false, setupScroller })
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

    const baseMessages = makeInitialItems(false).filter((item) => item.kind !== "leading")
    const withLeading = (leading: Extract<FlatItem, { kind: "leading" }>) => [leading, ...baseMessages]
    const { view, getVirtualizer, rerenderWith } = renderVirtualList({
      items: withLeading({ kind: "leading", key: "rail:leading", hidden: true, leadingState: "hidden" }),
      scopeKey,
      deferWarmScrollAttach: false,
      setupScroller: (node) => setFixedClientSize(node, 640, 700),
    })
    try {
      expect(getVirtualizer()!.measurementsCache[0]?.size).toBe(0)
      expect(getCachedItemSize(scopeKey, "rail:leading", 640)).toBeUndefined()

      leadingLiveHeight = 56
      rerenderWith({ items: withLeading({ kind: "leading", key: "rail:leading", leadingState: "loading" }) })
      expect(getVirtualizer()!.measurementsCache[0]?.size).toBe(56)
      expect(getCachedItemSize(scopeKey, "rail:leading:loading", 640)).toBe(56)
      expect(getCachedItemSize(scopeKey, "rail:leading", 640)).toBeUndefined()

      leadingLiveHeight = 150
      rerenderWith({ items: withLeading({ kind: "leading", key: "rail:leading", leadingState: "hero" }) })
      expect(getVirtualizer()!.measurementsCache[0]?.size).toBe(150)
      expect(getCachedItemSize(scopeKey, "rail:leading", 640)).toBe(150)
      expect(getCachedItemSize(scopeKey, "rail:leading:loading", 640)).toBe(56)

      leadingLiveHeight = 0
      rerenderWith({ items: withLeading({ kind: "leading", key: "rail:leading", hidden: true, leadingState: "hidden" }) })
      expect(getVirtualizer()!.measurementsCache[0]?.size).toBe(0)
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
        const { view, getVirtualizer } = renderVirtualList({
          items: [item],
          scopeKey,
          tailPaddingEnd: 32,
          deferWarmScrollAttach: false,
          setupScroller: (node) => setFixedClientSize(node, 390, 700),
        })
        try {
          expect(getVirtualizer()!.measurementsCache[0]?.size, label).toBe(liveHeight)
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
    const { view, control, getVirtualizer, rerenderWith } = renderVirtualList({
      items: initialItems,
      scopeKey,
      deferWarmScrollAttach: false,
      scrollerStyle: overflowStyle(480, 640),
      onRowRef: makePerIndexOffsetHeightRef(offsetHeightReadsByIndex, (idx) => (idx === 2 ? 220 : 92)),
    })
    offsetHeightReadsByIndex.clear()
    vi.mocked(control.writeFencedScrollTop).mockClear()

    rerenderWith({ items: [...initialItems, tallTailItem] })
    // Zero synchronous offsetHeight forced layout read on newly appended tail row!
    expect(offsetHeightReadsByIndex.get(2) ?? 0).toBe(0)
    // Estimate must NOT pollute the height cache before ResizeObserver fires.
    expect(HEIGHT_CACHE.getCachedItemSize?.(scopeKey, resolveItemCacheKey(tallTailItem)!, 480)).toBeUndefined()

    const tailNode = queryIndex(view, 2)!
    expect(tailNode).not.toBeNull()
    const rowRo = findResizeObserver(tailNode)
    expect(rowRo).toBeDefined()

    triggerResizeEntry(rowRo!, { target: tailNode, borderBoxSize: [{ blockSize: 220, inlineSize: 480 }] })

    expect(getVirtualizer()!.measurementsCache[2]?.size).toBe(220)
    expect(HEIGHT_CACHE.getCachedItemSize?.(scopeKey, resolveItemCacheKey(tallTailItem)!, 480)).toBe(220)
    expect(control.writeFencedScrollTop).not.toHaveBeenCalled()
    view.unmount()
  })

  it("skips pin index map scans when no pins are active while still pinning requested message ids", () => {
    const scopeKey = JSON.stringify([null, "chan-pin-map-skip", null])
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
    const { view, rerenderWith } = renderVirtualList({
      items: initialItems,
      scopeKey,
      deferWarmScrollAttach: false,
      scrollerStyle: overflowStyle(480, 300),
      renderRows: false,
      onRowsLayout: (rows) => { latestRows = rows },
    })
    expect(latestRows).not.toContain(35)

    // With no active pins, appending a tail item performs 0 reads of off-screen message ids for pin maps.
    const nextItems = [...initialItems, makeMessageItem("m-tail-40", 41)]
    offscreenMessageIdReads = 0
    rerenderWith({ items: nextItems })
    expect(offscreenMessageIdReads).toBe(0)

    // Providing a far-away pinned message id builds the pin lookup and pins that index into virtual rows.
    rerenderWith({ items: nextItems, pinnedMessageIds: ["m35"] })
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
      const { view } = renderVirtualList({
        items,
        scopeKey,
        compactOverscan: true,
        deferWarmScrollAttach: false,
        scrollerStyle: overflowStyle(480, 600),
        renderRows: false,
        onRowsLayout: (rows, totalSize) => {
          latestRows = rows
          latestTotalSize = totalSize
        },
      })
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
    let latestRows: number[] = []

    try {
      const { view, rerenderWith } = renderVirtualList({
        items: itemsA,
        scopeKey: scopeA,
        heightCache: adapter,
        hasInitialPositionTarget: false,
        deferWarmScrollAttach: false,
        setupScroller: (node) => setFixedClientSize(node, 640, 600),
        scrollerStyle: overflowStyle(640, 600),
        renderRows: false,
        onRowsLayout: (rows) => { latestRows = rows },
      })
      // Frame 0 on warm tail channel A (no fold pills) caps to 5 rows.
      expect(latestRows.length).toBeLessThanOrEqual(5)

      // Switching to jump-target channel B must NOT truncate frame 0 to 5 rows.
      rerenderWith({ scopeKey: scopeB, items: itemsB, hasInitialPositionTarget: true })
      expect(latestRows.length).toBeGreaterThan(5)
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

    const { view, getVirtualizer } = renderVirtualList(
      { items, scopeKey, scrollElement: scroller, deferWarmScrollAttach: false },
      { container: scroller },
    )
    try {
      const virtualizer = getVirtualizer()!
      const scrollerRo = findResizeObserver(scroller)
      expect(scrollerRo).toBeDefined()

      // Seed measured sizes in TanStack's itemSizeCache for unmounted prefix rows
      // (simulating a user who scrolled down through a long image-rich channel).
      for (let i = 0; i < 80; i += 1) {
        virtualizer.itemSizeCache.set(items[i]!.key, measuredHeight)
      }

      const tailBefore = [96, 97, 98, 99].map((idx) => queryIndex(view, idx))
      expect(tailBefore.every((node) => node !== null && node.isConnected)).toBe(true)

      // Resize across multiple 16px width buckets (1200 -> 1000 -> 800) with slight mounted-row wrap growth.
      for (const [nextWidth, nextMountedHeight] of [[1000, 188], [800, 196]] as const) {
        scrollerSize = { width: nextWidth, height: 700 }
        for (let i = 85; i < items.length; i += 1) {
          rowHeightByKey.set(items[i]!.key, nextMountedHeight)
        }
        triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: nextWidth, height: 700 } })

        // Unmounted prefix rows must retain their measured sizes (not wiped by virtualizer.measure()).
        expect(virtualizer.itemSizeCache.get(items[0]!.key)).toBe(measuredHeight)
        expect(virtualizer.itemSizeCache.get(items[40]!.key)).toBe(measuredHeight)

        // Visible tail rows must remain the exact same connected DOM nodes (zero unmount/remount).
        tailBefore.forEach((originalNode, offset) => {
          const currentNode = queryIndex(view, 96 + offset)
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
      triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 1200, height: 700 } })
      expect(virtualizer.itemSizeCache.get(items[0]!.key)).toBe(measuredHeight)
      expect(virtualizer.itemSizeCache.get(items[1]!.key)).toBe(measuredHeight)
      expect(virtualizer.measurementsCache[0]?.size).toBe(measuredHeight)
      expect(virtualizer.measurementsCache[1]?.size).toBe(measuredHeight)
      tailBefore.forEach((originalNode, offset) => {
        expect(queryIndex(view, 96 + offset)).toBe(originalNode)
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

    const restoreInnerWidth = stubWindowInnerWidth(1200)
    scrollerSize = { width: 760, height: 480 }
    const scroller = createPreScrolledRoot(520)
    Object.defineProperty(scroller, "clientWidth", { configurable: true, get: () => scrollerSize.width })
    Object.defineProperty(scroller, "offsetWidth", { configurable: true, get: () => scrollerSize.width })

    const control = createMockScrollBridgeControl()
    vi.mocked(control.getMode).mockReturnValue("detached")

    const { view, getVirtualizer } = renderVirtualList(
      { items, scopeKey, scrollElement: scroller, scrollBridgeControl: control, deferWarmScrollAttach: false },
      { container: scroller },
    )
    try {
      const virtualizer = getVirtualizer()!
      const scrollerRo = findResizeObserver(scroller)
      expect(scrollerRo).toBeDefined()

      const dividerBefore = queryIndex(view, 0)
      const row1Before = queryIndex(view, 1)
      expect(dividerBefore).not.toBeNull()
      expect(row1Before).not.toBeNull()
      expect(virtualizer.itemSizeCache.get("date:msg:0")).toBe(38)

      // Resizing desktop window below 640px must NOT regress warmSwitchOverscanReady to false
      // or drop overscan to 0 and unmount offscreen rows.
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 })
      scrollerSize = { width: 356, height: 480 }
      triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 356, height: 480 } })

      expect(virtualizer.options.overscan).toBe(8)
      expect(queryIndex(view, 0)).toBe(dividerBefore)
      expect(queryIndex(view, 1)).toBe(row1Before)
      expect(parsePx(row1Before!.style.top)).toBeGreaterThanOrEqual(38)

      // Scroll far enough down to unmount index 0, then scroll back until index 0 remounts
      // in far-offscreen overscan (while bucket 352 has no heightCache entry for date:msg:0).
      dispatchScroll(scroller, 1800)
      expect(queryIndex(view, 0)).toBeNull()
      expect(virtualizer.itemSizeCache.get("date:msg:0")).toBe(38)

      dispatchScroll(scroller, 620)
      expect(queryIndex(view, 0)).not.toBeNull()
      expect(virtualizer.itemSizeCache.get("date:msg:0")).toBe(38)
      expect(parsePx(queryIndex(view, 1)!.style.top)).toBeGreaterThanOrEqual(38)
    } finally {
      restoreInnerWidth()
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

    const { view } = renderVirtualList({ items, scopeKey, deferWarmScrollAttach: false })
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
    const restoreInnerWidth = stubWindowInnerWidth(1280)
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
      const { view } = renderVirtualList({ items, scopeKey, scrollBridgeControl: control, setupScroller: setupCountingScroller })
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
      dispatchScroll(scroller)
      offsetHeightReads = 0
      for (let step = 1; step <= 4; step += 1) {
        currentScrollTop = 2400 - step * 240
        dispatchScroll(scroller)
      }
      expect(offsetHeightReads).toBe(0)

      // ResizeObserver settles exact uncached row height into heightCache cleanly.
      const sampleRow = queryIndex(view, 20)
      expect(sampleRow).not.toBeNull()
      const rowRo = findResizeObserver(sampleRow!)
      expect(rowRo).toBeDefined()
      triggerResizeEntry(rowRo!, { target: sampleRow!, borderBoxSize: [{ blockSize: 110, inlineSize: 640 }] })
      expect(getCachedItemSize(scopeKey, resolveItemCacheKey(items[20]!)!, 640)).toBe(110)

      view.unmount()
    } finally {
      restoreInnerWidth()
      raf.restore()
      restoreOffsetHeight()
    }
  })

  it("defers _elementMaxScrollOffset (scrollHeight) past overscan and Frame 1 passive commits on thread toggle open and parent return", async () => {
    const restoreInnerWidth = stubWindowInnerWidth(1280)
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
        const { view, rerenderWith } = renderVirtualList({
          items,
          scopeKey,
          bridgeProxy,
          setupScroller: setupHeightCountingScroller,
        })
        return { view, rerenderItems: (nextItems: FlatItem[]) => rerenderWith({ items: nextItems }) }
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
      restoreInnerWidth()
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
    let liveHeight = 280
    let isExpanded = true
    const restoreOffsetHeight = mockRowOffsetHeight((_el, key) => (key === memItem.key ? liveHeight : 500))
    const sharedProps = {
      items: [memItem],
      scopeKey,
      deferWarmScrollAttach: false,
      setupScroller: (el: HTMLDivElement) => setFixedClientSize(el, 390, 500),
      onRowRef: (el: HTMLElement | null, measureRowElement: (node: HTMLElement | null) => void) => {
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
      },
    }

    try {
      const { view: expandedView } = renderVirtualList(sharedProps)
      expect(getCachedItemSize(scopeKey, cacheKey, 390)).toBeUndefined()
      expandedView.unmount()

      isExpanded = false
      liveHeight = 28
      const { view: collapsedView } = renderVirtualList(sharedProps)
      expect(getCachedItemSize(scopeKey, cacheKey, 390)).toBe(28)
      collapsedView.unmount()
    } finally {
      restoreOffsetHeight()
    }
  })

  it("defers synchronous offsetHeight reads and scroll attach on Commit #1 for cold desktop switches (deferInitialRowRead) without affecting default/WorkThread/mobile mounts", async () => {
    const restoreInnerWidth = stubWindowInnerWidth(1280)
    let offsetHeightReads = 0
    const restoreOffsetHeight = mockRowOffsetHeight(() => {
      offsetHeightReads += 1
      return 84
    })
    try {
      // 1) Cold desktop switch with known fallback viewport (e.g. cold thread open or Inbox jump to unvisited text channel):
      // defers scrollElement attach, caps Commit #1 to <= 5 rows, and performs 0 sync offsetHeight reads.
      recordObservedScrollRect("test:other-desktop-channel", 900, 700)
      const { view: threadView, getVirtualizer: getColdVirt } = renderVirtualList({
        items: makeMessageItems("cold-thread", 30),
        scopeKey: "test:cold-desktop-thread-no-sync-read",
        deferInitialRowRead: true,
      })
      expect(offsetHeightReads).toBe(0)
      expect(getColdVirt()?.scrollElement).toBeNull()
      expect(threadView.container.querySelectorAll("[data-index]").length).toBeLessThanOrEqual(5)
      threadView.unmount()

      // 2) Default cold mount (e.g. WorkThreadView / mobile, deferInitialRowRead=false):
      // preserves synchronous Commit #1 measurement so exact row heights are available immediately.
      offsetHeightReads = 0
      const { view: defaultView } = renderVirtualList({
        items: makeMessageItems("cold-default", 5),
        scopeKey: "test:cold-default-sync-read",
      })
      expect(offsetHeightReads).toBeGreaterThan(0)
      defaultView.unmount()

      // 3) P1-4: Cold desktop switch with an explicit jump target (?seq= / scrollToMessageId):
      // MUST still read actual DOM offsetHeight on Commit #1 so anchor positioning does not drift.
      offsetHeightReads = 0
      const { view: jumpView } = renderVirtualList({
        items: makeMessageItems("cold-jump", 10),
        scopeKey: "test:cold-desktop-explicit-jump-sync-read",
        deferInitialRowRead: true,
        hasExplicitJumpTarget: true,
      })
      expect(offsetHeightReads).toBeGreaterThan(0)
      jumpView.unmount()

      // 4) Cold desktop unread channel (inbox_channel_jump: fallback rect, hasInitialPositionTarget=true
      // from unread divider, !hasExplicitJumpTarget): must mount directly at the estimated tail (not index 0),
      // defer pending scrollOffset delivery out of _willUpdate before _elementMaxScrollOffset(), and keep
      // synchronous offsetHeight reads at 0 through deferred attach + overscan expansion.
      offsetHeightReads = 0
      const unreadItems = makeMessageItems("cold-unread", 40)
      const bridgeProxy = createVirtualizerBridgeProxy()
      const raf = installMockRaf()
      let scrollHeightReadDuringAttach = false
      let scrollOffsetWhenScrollHeightRead: number | null = null
      let getUnreadVirt!: () => VirtualizerInstance | null
      try {
        const unread = renderVirtualList({
          items: unreadItems,
          scopeKey: "test:cold-desktop-unread-tail-inbox-jump",
          deferInitialRowRead: true,
          hasInitialPositionTarget: true,
          hasExplicitJumpTarget: false,
          bridgeProxy,
          setupScroller: (node) => {
            installScrollerMetrics(node)
            Object.defineProperty(node, "scrollHeight", {
              configurable: true,
              get: () => {
                scrollHeightReadDuringAttach = true
                scrollOffsetWhenScrollHeightRead = getUnreadVirt()?.scrollOffset ?? null
                return 3600
              },
            })
          },
        })
        getUnreadVirt = unread.getVirtualizer
        const mountedIndexes = Array.from(unread.view.container.querySelectorAll<HTMLElement>("[data-index]"))
          .map((el) => Number(el.dataset.index))
        expect(mountedIndexes.length).toBeLessThanOrEqual(5)
        expect(Math.max(...mountedIndexes)).toBe(unreadItems.length - 1)
        expect(mountedIndexes).not.toContain(0)
        expect(offsetHeightReads).toBe(0)
        expect(scrollHeightReadDuringAttach).toBe(false)

        // Simulate resolveInitialTailEntry syncing a refined tail scrollTop before deferred attach.
        const initialEstimatedOffset = getUnreadVirt()?.scrollOffset ?? 0
        const refinedTailOffset = initialEstimatedOffset + 180
        bridgeProxy.syncScrollOffset(refinedTailOffset)

        raf.flushBatch()
        await flushPostPaintTimer()
        expect(scrollHeightReadDuringAttach).toBe(true)
        // _elementMaxScrollOffset() must have run BEFORE pendingOffset mutated virtualizer state.
        expect(scrollOffsetWhenScrollHeightRead).toBe(initialEstimatedOffset)
        expect(getUnreadVirt()?.scrollOffset).toBe(refinedTailOffset)
        expect(offsetHeightReads).toBe(0)

        raf.flushBatch()
        expect(unread.view.container.querySelectorAll("[data-index]").length).toBeGreaterThan(5)
        expect(offsetHeightReads).toBe(0)
        unread.view.unmount()
      } finally {
        raf.restore()
      }
    } finally {
      restoreOffsetHeight()
      restoreInnerWidth()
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
    const { view, getVirtualizer, rerenderWith } = renderVirtualList({
      items: baseItems,
      scopeKey,
      bridgeProxy: createVirtualizerBridgeProxy(),
      onRowRef: makePerIndexOffsetHeightRef(readsByIndex, (idx) => (idx === 1 ? foldRowHeight : 88)),
    })
    const virtInstance = getVirtualizer()!
    const row0Before = queryIndex(view, 0)
    const row1Before = queryIndex(view, 1)
    expect(row0Before).not.toBeNull()
    expect(row1Before).not.toBeNull()
    expect(virtInstance.itemSizeCache.get(foldCollapsed.key)).toBe(54)
    expect(virtInstance.itemSizeCache.get(baseItems[0]!.key)).toBe(88)
    expect(getCachedItemSize(scopeKey, resolveItemCacheKey(foldCollapsed)!, 640)).toBe(54)

    const measureElementSpy = vi.spyOn(virtInstance, "measureElement")
    const readsBeforeClone = new Map(readsByIndex)

    // Equivalent clone must skip DOM offsetHeight reads and measureElement completely while preserving DOM identity.
    rerenderWith({ items: clonedEquivalent })
    expect(measureElementSpy).not.toHaveBeenCalled()
    expect(readsByIndex.get(0)).toBe(readsBeforeClone.get(0))
    expect(readsByIndex.get(1)).toBe(readsBeforeClone.get(1))
    expect(readsByIndex.get(2)).toBe(readsBeforeClone.get(2))
    expect(queryIndex(view, 1)).toBe(row1Before)
    expect(virtInstance.itemSizeCache.get(foldCollapsed.key)).toBe(54)

    // Toggling expanded invalidates & remeasures ONLY the fold row (index 1), not unchanged sibling rows (index 0 / 2),
    // updates itemSizeCache + HEIGHT_CACHE under the expanded fingerprint, and never unmounts/remounts the row wrapper.
    foldRowHeight = 72
    rerenderWith({ items: expandedItems })
    expect(measureElementSpy).toHaveBeenCalledTimes(1)
    expect(measureElementSpy).toHaveBeenCalledWith(row1Before)
    expect(readsByIndex.get(1)).toBe((readsBeforeClone.get(1) ?? 0) + 1)
    expect(readsByIndex.get(0)).toBe(readsBeforeClone.get(0))
    expect(readsByIndex.get(2)).toBe(readsBeforeClone.get(2))
    expect(virtInstance.itemSizeCache.get(foldExpanded.key)).toBe(72)
    expect(virtInstance.itemSizeCache.get(baseItems[0]!.key)).toBe(88)
    expect(getCachedItemSize(scopeKey, resolveItemCacheKey(foldExpanded)!, 640)).toBe(72)
    expect(queryIndex(view, 0)).toBe(row0Before)
    expect(queryIndex(view, 1)).toBe(row1Before)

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
    const { view, getVirtualizer, rerenderWith } = renderVirtualList({
      items: baseItems,
      scopeKey,
      bridgeProxy: createVirtualizerBridgeProxy(),
      onRowRef: makePerIndexOffsetHeightRef(readsByIndex, (idx) => (idx === 1 ? m1Height : 88)),
    })
    const virtInstance = getVirtualizer()!
    const row1 = queryIndex(view, 1)
    expect(row1).not.toBeNull()
    expect(virtInstance.itemSizeCache.get(m1.key)).toBe(88)

    // Pre-populate stale offscreen measurement in itemSizeCache
    virtInstance.itemSizeCache.set(offscreenPlain.key, 88)
    const measureElementSpy = vi.spyOn(virtInstance, "measureElement")

    // Flip hasBotTask on mounted row 1 (same m1.m reference!) AND offscreen tail row
    m1Height = 122
    const nextItems = baseItems.map((it, idx) => (idx === 1 ? m1WithTask : idx === offscreenIdx ? offscreenWithTask : it))
    rerenderWith({ items: nextItems })

    // Mounted row 1 was synchronously remeasured without remeasuring unchanged sibling row 0
    expect(measureElementSpy).toHaveBeenCalledTimes(1)
    expect(measureElementSpy).toHaveBeenCalledWith(row1)
    expect(virtInstance.itemSizeCache.get(m1.key)).toBe(122)
    // Offscreen row's stale itemSizeCache entry (88) was evicted without poisoning itemSizeCache with raw estimate
    const expectedOffscreenSize = resolveItemSize(scopeKey, offscreenWithTask, 640)
    expect(expectedOffscreenSize).not.toBe(88)
    expect(virtInstance.itemSizeCache.get(offscreenPlain.key)).toBeUndefined()
    expect(virtInstance.measurementsCache[offscreenIdx]!.size).toBe(expectedOffscreenSize)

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
      m: { ...stepA.m, replyTo: undefined },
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

    // 1. Start unfolded so step-a (with replyTo, 136px) is recorded in itemSizeCache.
    const { view, getVirtualizer, rerenderWith } = renderVirtualList({
      items: [m0, stepA, conclusion],
      scopeKey,
      deferWarmScrollAttach: false,
      scrollerStyle: overflowStyle(480, 640),
      onRowRef,
    })
    const virtInstance = getVirtualizer()!
    expect(virtInstance.itemSizeCache.get("msg:step-a")).toBe(136)

    // 2. Collapse into fold row -> step-a is removed from items and evicted from itemSizeCache!
    rerenderWith({ items: [m0, foldCollapsed, conclusion] })
    expect(virtInstance.itemSizeCache.has("msg:step-a")).toBe(false)

    // 3. Expand fold: step-a now has stripped replyTo (74px) and step-b mounts at idx=3 >= prevLen(3)!
    // Both MUST be measured synchronously (no ResizeObserver defer, no stale 136px pre-fold height!).
    heightByKey.set("msg:step-a", 74)
    readsByKey.clear()
    rerenderWith({ items: [m0, foldExpanded, stepAExpanded, stepBExpanded, conclusion] })

    expect(readsByKey.get("msg:step-a") ?? 0).toBeGreaterThanOrEqual(1)
    expect(readsByKey.get("msg:step-b") ?? 0).toBeGreaterThanOrEqual(1)
    expect(virtInstance.itemSizeCache.get("msg:step-a")).toBe(74)
    expect(virtInstance.itemSizeCache.get("msg:step-b")).toBe(184)
    expect(virtInstance.measurementsCache[2]?.size).toBe(74)
    expect(virtInstance.measurementsCache[3]?.size).toBe(184)
    // Verify no overlap: conclusion top equals exact sum of preceding heights (88 + 66 + 74 + 184 = 412).
    const conclusionNode = view.container.querySelector<HTMLElement>('[data-row-key="msg:m4"]')!
    expect(parsePx(conclusionNode.style.top)).toBe(88 + 66 + 74 + 184)
    view.unmount()
  })

  it("marks first ResizeObserver measurement of an estimated row as initial estimate resolution and clears it on subsequent resizes", () => {
    const scopeKey = "scope-initial-estimate-resolution"
    recordObservedScrollRect(scopeKey, 390, 736)
    const items = makeMessageItems("est", 12)
    const calls: Array<{ key: string | number; isInitial?: boolean }> = []
    const control = createMockScrollBridgeControl()
    control.getMode = vi.fn(() => "detached" as const)
    control.shouldAdjustScrollPositionOnItemSizeChange = vi.fn((item, _d, _o, isInitial) => {
      calls.push({ key: item.key, isInitial })
      return Boolean(isInitial)
    })
    const { view, getVirtualizer } = renderVirtualList({
      items,
      scopeKey,
      scrollBridgeControl: control,
      deferWarmScrollAttach: false,
      deferInitialRowRead: true,
      scrollerStyle: overflowStyle(390, 736),
    })
    const virt = getVirtualizer()!
    const row = view.container.querySelector<HTMLElement>('[data-row-key="msg:est-0"]')!
    const entry = (blockSize: number) => ({ borderBoxSize: [{ inlineSize: 390, blockSize }] }) as unknown as ResizeObserverEntry
    act(() => {
      virt.resizeItem(0, virt.options.measureElement!(row, entry(190), virt))
      virt.resizeItem(0, virt.options.measureElement!(row, entry(240), virt))
    })
    expect(calls).toEqual([{ key: "msg:est-0", isInitial: true }, { key: "msg:est-0", isInitial: false }])
    view.unmount()
  })

  it("defers overscan on cold mobile (!hasObserved, innerWidth < 640) and avoids innerWidth reads once scroll rect is cached", () => {
    const restoreInnerWidth = stubWindowInnerWidth(390)
    const raf = installMockRaf()
    try {
      // Cold mobile (!hasObserved): innerWidth = 390 defers overscan until 2 rAFs complete.
      const { view: coldView, getVirtualizer: getColdVirt } = renderVirtualList({
        items: makeMessageItems("cold-mob", 12),
        scopeKey: "scope-cold-mobile-defer-overscan",
        scrollerStyle: overflowStyle(390, 736),
      })
      expect(getColdVirt()!.options.overscan).toBe(0)
      raf.flushNext(16)
      expect(getColdVirt()!.options.overscan).toBe(0)
      raf.flushNext(32)
      expect(getColdVirt()!.options.overscan).toBeGreaterThan(0)
      coldView.unmount()

      // Warm mobile (hasObserved): rerender reads cached scopeObserved.rect.width with 0 window.innerWidth reads.
      const warmScopeKey = "scope-warm-mobile-no-inner-width"
      recordObservedScrollRect(warmScopeKey, 390, 736)
      const warmItems = makeMessageItems("mob", 12)
      const { view: warmView, rerenderWith } = renderVirtualList({
        items: warmItems,
        scopeKey: warmScopeKey,
        scrollerStyle: overflowStyle(390, 736),
      })
      const innerWidthGetter = vi.fn(() => 390)
      Object.defineProperty(window, "innerWidth", { configurable: true, get: innerWidthGetter })
      rerenderWith({ items: [...warmItems, makeMessageItem("mob-12", 13)] })
      expect(innerWidthGetter).not.toHaveBeenCalled()
      warmView.unmount()
    } finally {
      raf.restore()
      restoreInnerWidth()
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
    try {
      const { view, getVirtualizer } = renderVirtualList({
        items: compactItems,
        scopeKey,
        heightCache: adapter,
        scrollBridgeControl: control,
        deferWarmScrollAttach: false,
        setupScroller: (node) => setFixedClientSize(node, 800, 960),
        scrollerStyle: overflowStyle(800, 960),
        renderRows: false,
        onRowsLayout: (rows) => { latestRows = rows },
      })
      // 960 / 66 = 14.54 -> capped cleanly at 14 tail rows on Frame 0
      expect(latestRows.length).toBe(14)

      notifyCalls.length = 0
      act(() => {
        getVirtualizer()!.resizeItem(19, 132)
      })
      expect(notifyCalls.some((c) => c.defer === false)).toBe(true)

      notifyCalls.length = 0
      mode = "detached"
      act(() => {
        getVirtualizer()!.resizeItem(18, 120)
      })
      expect(notifyCalls.some((c) => c.defer === true)).toBe(true)
      view.unmount()
    } finally {
      raf.restore()
    }
  })

  it("mounts tail rows on prevRange collision with cb(offset, false) and zero extra steady-state renders", () => {
    const scopeKey = "test:prev-range-collision-tail-clip"
    const width = 446
    const height = 608
    scrollerSize = { width, height }
    const baseItems = makeMessageItems("tail", 80)
    seedWarmScope(scopeKey, baseItems, width, height, 72)

    const bridgeProxy = createVirtualizerBridgeProxy()
    const control = createMockScrollBridgeControl()
    let renderCount = 0
    let instance: VirtualizerInstance | null = null
    const view = render(
      <VirtualListHarness
        items={baseItems}
        scopeKey={scopeKey}
        scrollBridgeControl={control}
        bridgeProxy={bridgeProxy}
        deferWarmScrollAttach={false}
        onRender={() => { renderCount += 1 }}
        onVirtualizer={(v) => { instance = v }}
      />,
    )
    const scroller = view.getByTestId("scroller")
    const mountedIndexes = () => Array.from(scroller.querySelectorAll<HTMLElement>("[data-index]"))
      .map((el) => Number(el.getAttribute("data-index")))

    // Jump to bottom so directRef.prevRange locks onto the tail range.
    const maxScroll1 = Math.max(0, instance!.getTotalSize() - height)
    act(() => { bridgeProxy.syncScrollOffset(maxScroll1) })
    expect(mountedIndexes().at(-1)).toBe(79)
    const tailRange = { ...instance!.range! }

    // Steady-state scroll & same-range resize must not add extra renders beyond TanStack's single rerender.
    const beforeScrollRenders = renderCount
    act(() => { bridgeProxy.syncScrollOffset(maxScroll1 - 144) })
    expect(renderCount - beforeScrollRenders).toBe(1)

    const beforeSameRangeRenders = renderCount
    act(() => { instance!.resizeItem(0, 72) })
    expect(renderCount - beforeSameRangeRenders).toBe(0)

    // Return to bottom so directRef.prevRange matches tailRange again.
    act(() => { bridgeProxy.syncScrollOffset(maxScroll1) })
    expect(instance!.range).toEqual(tailRange)
    expect(mountedIndexes().at(-1)).toBe(79)

    // Expand earlier items with fresh warm-cached keys so React renders an intermediate range
    // while applyPremeasuredBatch sees delta === 0 and leaves directRef.prevRange at tailRange.
    const expandedPrefix = makeMessageItems("unfolded", 16)
    for (const item of expandedPrefix) {
      rowHeightByKey.set(item.key, 144)
      recordMeasuredItemSize(scopeKey, resolveItemCacheKey(item)!, 144, width)
    }
    const nextItems = [...expandedPrefix, ...baseItems.slice(16)]
    view.rerender(
      <VirtualListHarness
        items={nextItems}
        scopeKey={scopeKey}
        scrollBridgeControl={control}
        bridgeProxy={bridgeProxy}
        deferWarmScrollAttach={false}
        onRender={() => { renderCount += 1 }}
        onVirtualizer={(v) => { instance = v }}
      />,
    )
    expect(mountedIndexes().at(-1)).toBeLessThan(79)

    // Syncing scrollOffset to the new bottom produces range === tailRange === stale directRef.prevRange.
    const maxScroll2 = Math.max(0, instance!.getTotalSize() - height)
    act(() => { bridgeProxy.syncScrollOffset(maxScroll2) })
    expect(instance!.range).toEqual(tailRange)
    expect(mountedIndexes().at(-1)).toBe(79)
    for (const vr of instance!.getVirtualItems()) {
      expect(scroller.querySelector(`[data-index="${vr.index}"]`)).not.toBeNull()
    }
    view.unmount()
  })

  it("flushes mount-batch total size with defer=false when following and defer=true when detached", () => {
    const scopeKey = "test:mount-flush-total-size-defer-mode"
    const items = makeMessageItems("mount-defer", 6)
    for (const item of items) rowHeightByKey.set(item.key, 84)

    const runWithMode = (mode: "following" | "detached") => {
      const notifyCalls: Array<{ defer: boolean; totalSize: number }> = []
      const control: ScrollBridgeControl = {
        ...createMockScrollBridgeControl(),
        getMode: () => mode,
        notifyTotalSizeChanged: (payload) => {
          notifyCalls.push({ defer: Boolean(payload?.defer), totalSize: payload?.totalSize ?? 0 })
        },
      }
      const view = render(
        <VirtualListHarness
          items={items}
          scopeKey={`${scopeKey}:${mode}`}
          scrollBridgeControl={control}
          deferWarmScrollAttach={false}
        />,
      )
      view.unmount()
      return notifyCalls
    }

    const followingCalls = runWithMode("following")
    expect(followingCalls.length).toBeGreaterThan(0)
    expect(followingCalls.every((c) => c.defer === false)).toBe(true)

    const detachedCalls = runWithMode("detached")
    expect(detachedCalls.length).toBeGreaterThan(0)
    expect(detachedCalls.every((c) => c.defer === true)).toBe(true)
  })

  it("remeasures mounted rows across the 640px breakpoint even when the scroller stays in the same 16px width bucket", () => {
    const scopeKey = "test:breakpoint-crossing-same-width-bucket"
    const items = makeMessageItems("bp", 4)
    const restoreInnerWidth = stubWindowInnerWidth(820)
    for (const item of items) {
      rowHeightByKey.set(item.key, 120)
      recordMeasuredItemSize(scopeKey, resolveItemCacheKey(item)!, 120, 380)
    }
    scrollerSize = { width: 380, height: 640 }

    const { view, getVirtualizer } = renderVirtualList({
      items,
      scopeKey,
      deferWarmScrollAttach: false,
      scrollerStyle: overflowStyle(380, 640),
    })
    try {
      const virtualizer = getVirtualizer()!
      const scroller = view.getByTestId("scroller")
      const scrollerRo = findResizeObserver(scroller)
      expect(scrollerRo).toBeDefined()

      // First observation establishes desktop (>= 640px) breakpoint at width bucket 368 (380px).
      triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 380, height: 640 } })
      expect(parsePx(queryIndex(view, 1)!.style.top)).toBe(120)

      // Crossing below 640px (820 -> 390) keeps the scroller in the same 16px bucket (380 -> 370 => 368)
      // while responsive mobile styles alter row height (120 -> 148).
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 })
      scrollerSize = { width: 370, height: 690 }
      for (const item of items) rowHeightByKey.set(item.key, 148)
      triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 370, height: 690 } })

      expect(virtualizer.itemSizeCache.get(items[0]!.key)).toBe(148)
      for (let i = 1; i < items.length; i += 1) {
        const prevTop = parsePx(queryIndex(view, i - 1)!.style.top)
        const nextTop = parsePx(queryIndex(view, i)!.style.top)
        expect(nextTop).toBeGreaterThanOrEqual(prevTop + 148)
      }
    } finally {
      restoreInnerWidth()
      view.unmount()
    }
  })

  it("flushes totalSize synchronously (defer=false) on width resize in following mode", () => {
    const runWidthResize = (mode: "following" | "detached") => {
      const scopeKey = `test:width-resize-sync-${mode}`
      const items = makeMessageItems(`wr-${mode}`, 6)
      for (const item of items) rowHeightByKey.set(item.key, 80)
      scrollerSize = { width: 720, height: 640 }
      const calls: Array<{ totalSize: number; defer: boolean }> = []
      const control: ScrollBridgeControl = {
        ...createMockScrollBridgeControl(),
        getMode: () => mode,
        notifyTotalSizeChanged: (payload) => {
          calls.push({ totalSize: payload?.totalSize ?? 0, defer: Boolean(payload?.defer) })
        },
      }
      const { view } = renderVirtualList({
        items,
        scopeKey,
        deferWarmScrollAttach: false,
        scrollBridgeControl: control,
        scrollerStyle: overflowStyle(720, 640),
      })
      try {
        const scroller = view.getByTestId("scroller")
        const scrollerRo = findResizeObserver(scroller)
        expect(scrollerRo).toBeDefined()
        triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 720, height: 640 } })
        calls.length = 0

        scrollerSize = { width: 390, height: 640 }
        for (const item of items) rowHeightByKey.set(item.key, 150)
        triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 390, height: 640 } })
        return calls
      } finally {
        view.unmount()
      }
    }

    const followingResizeCalls = runWidthResize("following")
    expect(followingResizeCalls.length).toBeGreaterThan(0)
    expect(followingResizeCalls.every((c) => c.defer === false)).toBe(true)

    const detachedResizeCalls = runWidthResize("detached")
    expect(detachedResizeCalls.length).toBeGreaterThan(0)
    expect(detachedResizeCalls.every((c) => c.defer === true)).toBe(true)
  })

  it("refreshes cold-mobile unmounted 640px estimates to 384px bucket without poisoning itemSizeCache", () => {
    const scopeKey = "test:cold-mobile-width-bucket-refresh"
    const longText = "Long mobile message content that wraps across extra lines at narrow phone widths. ".repeat(4)
    const items: FlatItem[] = Array.from({ length: 40 }, (_, i) => ({
      kind: "message" as const,
      key: `msg:cold-${i}`,
      m: {
        id: `cold-${i}`,
        seq: i + 1,
        type: "chat" as const,
        authorId: "u1",
        authorName: "Alice",
        content: longText,
        createdAt: `2026-01-01T10:00:${String(i).padStart(2, "0")}.000Z`,
        grouped: false,
      },
    }))
    scrollerSize = { width: 390, height: 640 }
    const { view, getVirtualizer } = renderVirtualList({
      items,
      scopeKey,
      deferWarmScrollAttach: false,
      scrollerStyle: overflowStyle(390, 640),
    })
    try {
      const virtualizer = getVirtualizer()!
      const scroller = view.getByTestId("scroller")
      const scrollerRo = findResizeObserver(scroller)
      expect(scrollerRo).toBeDefined()

      triggerResizeEntry(scrollerRo!, { target: scroller, contentRect: { width: 390, height: 640 } })
      const unmountedIdx = 39
      const expectedMobile = HEIGHT_CACHE.resolveItemSize(scopeKey, items[unmountedIdx]!, 384)
      const desktopEstimate = HEIGHT_CACHE.resolveItemSize(scopeKey, items[unmountedIdx]!, 640)
      expect(expectedMobile).toBeGreaterThan(desktopEstimate)
      expect(virtualizer.measurementsCache[unmountedIdx]?.size).toBe(expectedMobile)
      expect(virtualizer.itemSizeCache.has(items[unmountedIdx]!.key)).toBe(false)
    } finally {
      view.unmount()
    }
  })

  it("clears stale expanded memory-update itemSizeCache entries on unmount and keeps 0 isScrolling rerenders", () => {
    const scopeKey = "test:expanded-memory-unmount-cleanup"
    const items: FlatItem[] = Array.from({ length: 30 }, (_, i) => ({
      kind: "message" as const,
      key: `msg:mem-${i}`,
      m: {
        id: `mem-${i}`,
        seq: i + 1,
        type: "chat" as const,
        authorId: "bot-1",
        authorName: "Bot",
        content: i === 0 ? "Updated memory" : `Row ${i}`,
        createdAt: `2026-01-01T10:00:${String(i).padStart(2, "0")}.000Z`,
        grouped: false,
        ...(i === 0 ? {
          botMemoryUpdate: {
            kind: "bot_memory_updated" as const,
            version: 1 as const,
            botId: "bot-1",
            eventId: "ev-mem-unmount",
            occurredAt: "2026-01-01T10:00:00.000Z",
            memoryChanged: true,
            addedLines: 2,
            removedLines: 0,
            piiFiltered: false,
            truncated: false,
            sections: [],
            experiences: [],
          },
        } : {}),
      },
    }))
    let renderCount = 0
    for (let i = 0; i < items.length; i += 1) {
      rowHeightByKey.set(items[i]!.key, i === 0 ? 220 : 80)
    }
    const scroller = createPreScrolledRoot(0)
    scrollerSize = { width: 390, height: 480 }
    const { view, getVirtualizer } = renderVirtualList({
      items,
      scopeKey,
      scrollElement: scroller,
      deferWarmScrollAttach: false,
      onRender: () => { renderCount += 1 },
      onRowRef: (el, measureRowElement) => {
        if (el && el.getAttribute("data-row-key") === "msg:mem-0") {
          let marker = el.querySelector("[data-memory-update-expanded='true']") as HTMLDivElement | null
          if (!marker) {
            marker = document.createElement("div")
            marker.setAttribute("data-memory-update-expanded", "true")
            el.appendChild(marker)
          }
        }
        measureRowElement(el)
      },
    })
    try {
      const virtualizer = getVirtualizer()!
      expect(virtualizer.itemSizeCache.get("msg:mem-0")).toBe(220)

      // Small scroll inside same range produces 0 extra isScrolling rerenders.
      const beforeScrollRenders = renderCount
      act(() => {
        scroller.scrollTop = 10
        scroller.dispatchEvent(new Event("scroll"))
      })
      expect(virtualizer.isScrolling).toBe(false)
      expect(renderCount).toBe(beforeScrollRenders)

      // Scrolling far past row 0 unmounts it and clears its stale expanded height from itemSizeCache.
      act(() => {
        scroller.scrollTop = 2000
        scroller.dispatchEvent(new Event("scroll"))
      })
      expect(virtualizer.itemSizeCache.has("msg:mem-0")).toBe(false)
    } finally {
      view.unmount()
      scroller.remove()
    }
  })

  it("keeps liveBridge bounds and row top styling aligned with active hold offset", () => {
    const scopeKey = "test:hold-offset-bridge-alignment"
    const items = makeMessageItems("ho", 10)
    for (const item of items) rowHeightByKey.set(item.key, 80)
    const bridgeProxy = createVirtualizerBridgeProxy()
    const scroller = createPreScrolledRoot(0)
    scrollerSize = { width: 390, height: 640 }
    const { view, getVirtualizer } = renderVirtualList({
      items,
      scopeKey,
      bridgeProxy,
      scrollElement: scroller,
      deferWarmScrollAttach: false,
    })
    try {
      const virtualizer = getVirtualizer()!
      const rawBefore = virtualizer.measurementsCache[3]!
      const origGetVirtualItems = virtualizer.getVirtualItems.bind(virtualizer)
      const holdDelta = 24
      vi.spyOn(virtualizer, "getVirtualItems").mockImplementation(() =>
        origGetVirtualItems().map((row) => ({
          ...row,
          start: row.start - holdDelta,
          end: row.end - holdDelta,
        })),
      )

      const bounds = bridgeProxy.getItemBounds(3)
      expect(bounds).toEqual({
        start: rawBefore.start - holdDelta,
        end: rawBefore.end - holdDelta,
        size: rawBefore.size,
      })
      expect(bridgeProxy.findLastIndexAbove(rawBefore.start - holdDelta - 5)).toBe(2)
      expect(bridgeProxy.findLastIndexAbove(rawBefore.start - holdDelta + 5)).toBe(3)
      expect(bridgeProxy.findFirstMessageAtOrBelow(rawBefore.start - holdDelta + 5)).toBe(3)
    } finally {
      view.unmount()
      scroller.remove()
    }
  })

  it("reports intermediate batch minTotalSize on net-zero -10/+10px shrink-then-grow in applyPremeasuredBatch", () => {
    const scopeKey = "test:batch-shrink-grow-clamp-drop"
    const initialItems = makeMessageItems("bg", 6)
    for (const item of initialItems) rowHeightByKey.set(item.key, 80)
    const scroller = createPreScrolledRoot(0)
    scrollerSize = { width: 390, height: 640 }
    const control = createMockScrollBridgeControl()
    const { view, getVirtualizer } = renderVirtualList(
      {
        items: initialItems,
        scopeKey,
        scrollElement: scroller,
        scrollBridgeControl: control,
        deferWarmScrollAttach: false,
      },
      { container: scroller },
    )
    try {
      const virtualizer = getVirtualizer()!
      const totalBefore = virtualizer.getTotalSize()
      vi.mocked(control.notifyTotalSizeChanged).mockClear()

      // Row 0 shrinks by -10px while Row 1 grows by +10px in the same commit batch (net totalSize unchanged).
      rowHeightByKey.set(initialItems[0]!.key, 70)
      rowHeightByKey.set(initialItems[1]!.key, 90)
      const nextItems = initialItems.map((item, idx) => (
        idx <= 1 && item.kind === "message"
          ? { ...item, m: { ...item.m, content: `${item.m.content}-resized` } }
          : item
      ))
      view.rerender(
        <VirtualListHarness
          items={nextItems}
          scopeKey={scopeKey}
          scrollElement={scroller}
          scrollBridgeControl={control}
          deferWarmScrollAttach={false}
        />,
      )
      expect(virtualizer.getTotalSize()).toBe(totalBefore)
      expect(control.notifyTotalSizeChanged).toHaveBeenCalledWith({
        defer: true,
        totalSize: totalBefore - 10,
      })
    } finally {
      view.unmount()
      scroller.remove()
    }
  })
})
