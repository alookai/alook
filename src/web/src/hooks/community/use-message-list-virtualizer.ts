import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  defaultRangeExtractor,
  observeElementOffset,
  useVirtualizer,
  type Range,
  type ReactVirtualizer,
  type Virtualizer,
} from "@tanstack/react-virtual"
import type { FlatItem } from "@/lib/community/message-list-items"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElementWithStatus,
  observeCommunityVirtualizerRect,
  readCommunityVirtualizerElementSize,
} from "./virtualizer-react-options"
import type { ScrollBridgeControl } from "./use-conversation-scroll"
import type { VirtualizerItemBounds, VirtualizerScrollBridge } from "./use-conversation-scroll-geometry"

type MessageListHeightCacheAdapter = {
  normalizeViewportWidthBucket: (viewportWidth?: number) => number
  recordMeasuredItemSize: (scopeKey: string, itemKey: string, size: number, viewportWidth?: number) => void
  resolveItemSize: (scopeKey: string, item: FlatItem, viewportWidth?: number) => number
}

const MESSAGE_LIST_OVERSCAN = 8
const MESSAGE_LIST_INITIAL_RECT = { width: 640, height: 800 } as const
const EMPTY_INDICES: readonly number[] = []
const EMPTY_KEYS: readonly string[] = []
const rawMeasureElementByVirtualizer = new WeakMap<
  ReactVirtualizer<HTMLDivElement, HTMLElement>,
  (node: HTMLElement | null) => void
>()
const wrappedMeasureElementByVirtualizer = new WeakMap<
  ReactVirtualizer<HTMLDivElement, HTMLElement>,
  (node: HTMLElement | null) => void
>()

export type VirtualizerBridgeProxy = VirtualizerScrollBridge & {
  attach: (live: VirtualizerScrollBridge | null) => void
}

export function createVirtualizerBridgeProxy(): VirtualizerBridgeProxy {
  let live: VirtualizerScrollBridge | null = null
  return {
    attach(next) {
      live = next
    },
    getTotalSize: () => live?.getTotalSize() ?? 0,
    getListTopOffset: () => live?.getListTopOffset() ?? 0,
    getItemBounds: (index) => live?.getItemBounds(index) ?? null,
    findLastIndexAbove: (contentOffset) => live?.findLastIndexAbove(contentOffset) ?? -1,
    findFirstMessageAtOrBelow: (contentOffset) => live?.findFirstMessageAtOrBelow(contentOffset) ?? null,
    estimatePrefixHeight: (items, count) => live?.estimatePrefixHeight(items, count) ?? 0,
    syncScrollOffset: (offset) => {
      live?.syncScrollOffset(offset)
    },
    setTransientPinKeys: (keys) => {
      live?.setTransientPinKeys(keys)
    },
  }
}

export type UseMessageListVirtualizerOptions = {
  getScrollElement: () => HTMLDivElement | null
  items: FlatItem[]
  scopeKey: string
  tailPaddingEnd: number
  heightCache: MessageListHeightCacheAdapter
  scrollBridgeControl: ScrollBridgeControl | undefined
  bridgeProxy?: VirtualizerBridgeProxy
  pinnedMessageIds?: readonly (string | null | undefined)[]
  transientPinKey?: string | null
  initialAnchorMessageId?: string | null
}

function areStringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

export function useMessageListVirtualizer({
  getScrollElement,
  items,
  scopeKey,
  tailPaddingEnd,
  heightCache,
  scrollBridgeControl,
  bridgeProxy,
  pinnedMessageIds = EMPTY_KEYS,
  transientPinKey = null,
  initialAnchorMessageId = null,
}: UseMessageListVirtualizerOptions): ReactVirtualizer<HTMLDivElement, HTMLElement> {
  const [viewportWidthBucket, setViewportWidthBucket] = useState<number | undefined>(undefined)
  const [remeasureRevision, setRemeasureRevision] = useState(0)
  const [explicitTransientPins, setExplicitTransientPins] = useState<readonly string[]>(EMPTY_KEYS)
  const syncOffsetCbRef = useRef<((offset: number, isScrolling: boolean) => void) | null>(null)
  const scrollBridgeControlRef = useRef<ScrollBridgeControl | undefined>(scrollBridgeControl)
  const itemsRef = useRef<FlatItem[]>(items)
  const scopeKeyRef = useRef<string>(scopeKey)
  const viewportWidthBucketRef = useRef<number | undefined>(viewportWidthBucket)
  const heightCacheRef = useRef<MessageListHeightCacheAdapter>(heightCache)
  const lastTotalSizeRef = useRef<number>(-1)
  const prevWidthBucketRef = useRef<number | undefined>(undefined)
  const prevRemeasureRevisionRef = useRef(0)
  const wasHiddenRef = useRef(false)
  const hasUnmeasuredMountedRef = useRef(false)
  const isRemeasuringRef = useRef(false)
  const isBatchMeasuringRef = useRef(false)
  const isCommittingRowsRef = useRef(false)
  const lastCommittedVirtualRowsRef = useRef<ReturnType<ReactVirtualizer<HTMLDivElement, HTMLElement>["getVirtualItems"]> | null>(null)
  const pendingCleanupRef = useRef(false)
  const pendingMountNodesRef = useRef<Set<HTMLElement>>(new Set())
  const preMeasuredSizesRef = useRef<WeakMap<HTMLElement, number>>(new WeakMap())
  const batchScrollSnapshotRef = useRef<{ visible: boolean; width: number; height: number } | null>(null)
  const pendingMeasuredRef = useRef<Array<{ scopeKey: string; itemKey: string; size: number; width: number | undefined }>>([])

  useLayoutEffect(() => {
    scrollBridgeControlRef.current = scrollBridgeControl
    itemsRef.current = items
    scopeKeyRef.current = scopeKey
    viewportWidthBucketRef.current = viewportWidthBucket
    heightCacheRef.current = heightCache
  }, [heightCache, items, scopeKey, scrollBridgeControl, viewportWidthBucket])

  const { indexByKey, indexByMessageId } = useMemo(() => {
    const byKey = new Map<string, number>()
    const byId = new Map<string, number>()
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!
      byKey.set(item.key, i)
      if (item.kind === "message") {
        byId.set(item.m.id, i)
      }
    }
    return { indexByKey: byKey, indexByMessageId: byId }
  }, [items])

  const pinnedIndexes = useMemo<readonly number[]>(() => {
    const set = new Set<number>()
    for (const id of pinnedMessageIds) {
      if (!id) continue
      const idx = indexByMessageId.get(id)
      if (idx !== undefined) set.add(idx)
    }
    const addKeyOrId = (token: string | null | undefined) => {
      if (!token) return
      const byKey = indexByKey.get(token)
      if (byKey !== undefined) {
        set.add(byKey)
        return
      }
      const byId = indexByMessageId.get(token)
      if (byId !== undefined) set.add(byId)
    }
    addKeyOrId(transientPinKey)
    for (const key of explicitTransientPins) {
      addKeyOrId(key)
    }
    const lastIndex = items.length - 1
    if (lastIndex >= 0 && items[lastIndex]?.kind === "trailing") {
      set.add(lastIndex)
    }
    if (set.size === 0) return EMPTY_INDICES
    return Array.from(set).sort((a, b) => a - b)
  }, [explicitTransientPins, indexByKey, indexByMessageId, items, pinnedMessageIds, transientPinKey])

  const getItemKey = useCallback((index: number) => items[index]?.key ?? index, [items])
  const estimateSize = useCallback(
    (index: number) => {
      const item = items[index]
      if (!item) return 72
      return heightCache.resolveItemSize(scopeKey, item, viewportWidthBucket)
    },
    [heightCache, items, scopeKey, viewportWidthBucket],
  )

  const flushPendingMeasured = useCallback(() => {
    const pending = pendingMeasuredRef.current
    if (pending.length === 0) return
    const cache = heightCacheRef.current
    for (let i = 0; i < pending.length; i += 1) {
      const entry = pending[i]!
      cache.recordMeasuredItemSize(entry.scopeKey, entry.itemKey, entry.size, entry.width)
    }
    pending.length = 0
  }, [])

  const measureElement = useCallback(
    (
      element: HTMLElement,
      entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLDivElement, HTMLElement>,
    ) => {
      const preMeasured = !entry ? preMeasuredSizesRef.current.get(element) : undefined
      let size: number
      let measured: boolean
      if (preMeasured !== undefined) {
        preMeasuredSizesRef.current.delete(element)
        if (preMeasured > 0) {
          size = preMeasured
          measured = true
        } else {
          const index = Number(element.getAttribute(instance.options.indexAttribute))
          size = Number.isFinite(index) ? instance.options.estimateSize(index) : preMeasured
          measured = false
        }
      } else {
        const res = measureCommunityVirtualizerElementWithStatus(element, entry, instance)
        size = res.size
        measured = res.measured
      }
      if (measured) {
        const snapshot = batchScrollSnapshotRef.current
        const scrollEl = snapshot ? null : getScrollElement()
        const scrollVisible = snapshot
          ? snapshot.visible
          : (!scrollEl || (scrollEl.clientWidth > 0 && scrollEl.clientHeight > 0))
        const index = Number(element.getAttribute(instance.options.indexAttribute))
        if (scrollVisible && Number.isInteger(index)) {
          const item = items[index]
          if (item && size > 0) {
            const width = (snapshot ? snapshot.width : scrollEl?.clientWidth)
              || instance.scrollRect?.width
              || viewportWidthBucket
            pendingMeasuredRef.current.push({ scopeKey, itemKey: item.key, size, width })
          }
        }
      } else if (size > 0) {
        hasUnmeasuredMountedRef.current = true
      }
      return size
    },
    [getScrollElement, items, scopeKey, viewportWidthBucket],
  )

  const observeRect = useCallback(
    (instance: Virtualizer<HTMLDivElement, HTMLElement>, cb: (rect: { width: number; height: number }) => void) => (
      observeCommunityVirtualizerRect(
        instance,
        (rect) => {
          cb(rect)
        },
        (rawRect) => {
          const isVisible = rawRect.width > 0 && rawRect.height > 0
          if (!isVisible) {
            wasHiddenRef.current = true
            return
          }
          const nextBucket = heightCacheRef.current.normalizeViewportWidthBucket(rawRect.width)
          setViewportWidthBucket((prev) => (prev === nextBucket ? prev : nextBucket))
          if (wasHiddenRef.current || hasUnmeasuredMountedRef.current) {
            wasHiddenRef.current = false
            hasUnmeasuredMountedRef.current = false
            setRemeasureRevision((prev) => prev + 1)
          }
        },
      )
    ),
    [],
  )

  const observeOffset = useCallback(
    (
      instance: Virtualizer<HTMLDivElement, HTMLElement>,
      cb: (offset: number, isScrolling: boolean) => void,
    ) => {
      syncOffsetCbRef.current = cb
      const unsub = observeElementOffset(instance, (offset) => cb(offset, false))
      return () => {
        if (syncOffsetCbRef.current === cb) syncOffsetCbRef.current = null
        unsub?.()
      }
    },
    [],
  )

  const scrollToFn = useCallback(
    (
      offset: number,
      options: { adjustments?: number; behavior?: ScrollBehavior },
      _instance: Virtualizer<HTMLDivElement, HTMLElement>,
    ) => {
      const target = offset + (options.adjustments ?? 0)
      const control = scrollBridgeControlRef.current
      if (control) {
        control.writeFencedScrollTop(target, options.behavior)
        return
      }
      const root = getScrollElement()
      if (root) root.scrollTop = target
    },
    [getScrollElement],
  )

  const rangeExtractor = useCallback(
    (range: Range) => {
      const base = defaultRangeExtractor(range)
      if (pinnedIndexes.length === 0) return base
      const merged: number[] = []
      let i = 0
      let j = 0
      while (i < base.length && j < pinnedIndexes.length) {
        const a = base[i]!
        const b = pinnedIndexes[j]!
        if (a === b) {
          merged.push(a)
          i += 1
          j += 1
        } else if (a < b) {
          merged.push(a)
          i += 1
        } else {
          if (b >= 0 && b < range.count) merged.push(b)
          j += 1
        }
      }
      while (i < base.length) {
        merged.push(base[i]!)
        i += 1
      }
      while (j < pinnedIndexes.length) {
        const b = pinnedIndexes[j]!
        if (b >= 0 && b < range.count) merged.push(b)
        j += 1
      }
      return merged
    },
    [pinnedIndexes],
  )

  const handleChange = useCallback((instance: Virtualizer<HTMLDivElement, HTMLElement>) => {
    flushPendingMeasured()
    if (isRemeasuringRef.current || isBatchMeasuringRef.current) return
    const nextTotalSize = instance.getTotalSize()
    if (lastTotalSizeRef.current !== nextTotalSize) {
      lastTotalSizeRef.current = nextTotalSize
      scrollBridgeControlRef.current?.notifyTotalSizeChanged()
    }
  }, [flushPendingMeasured])

  // Seed initialOffset to the expected landing position (anchor message, New divider, or tail)
  // so warm channel/server/DM/thread mounts immediately render the visible window instead of
  // mounting index 0..14 only to discard and remount the tail rows on the next commit.
  const [initialOffset] = useState(() => {
    if (items.length === 0) return 0
    const viewportHeight = MESSAGE_LIST_INITIAL_RECT.height
    if (initialAnchorMessageId) {
      let prefix = 0
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!
        const isMatch =
          (item.kind === "message" && item.m.id === initialAnchorMessageId)
          || (item.kind === "bot_error_fold" && !item.expanded && item.hiddenMessageIds.includes(initialAnchorMessageId))
        if (isMatch) {
          return Math.max(0, prefix - Math.floor(viewportHeight / 2))
        }
        prefix += heightCache.resolveItemSize(scopeKey, item, undefined)
      }
    }
    let prefixBeforeNew = 0
    let foundNew = false
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!
      if (item.kind === "divider" && item.newDivider) {
        foundNew = true
        break
      }
      prefixBeforeNew += heightCache.resolveItemSize(scopeKey, item, undefined)
    }
    if (foundNew) return Math.max(0, prefixBeforeNew)
    let total = tailPaddingEnd
    for (let i = 0; i < items.length; i += 1) {
      total += heightCache.resolveItemSize(scopeKey, items[i]!, undefined)
    }
    return Math.max(0, total - viewportHeight)
  })

  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLElement>({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    directDomUpdatesMode: "position",
    count: items.length,
    initialRect: MESSAGE_LIST_INITIAL_RECT,
    initialOffset,
    getScrollElement,
    getItemKey,
    estimateSize,
    measureElement,
    observeElementRect: observeRect,
    observeElementOffset: observeOffset,
    scrollToFn,
    rangeExtractor,
    onChange: handleChange,
    overscan: MESSAGE_LIST_OVERSCAN,
    anchorTo: "start",
    followOnAppend: false,
    paddingEnd: tailPaddingEnd,
  })

  // Batch React ref-callback row measurements into a single read pass followed by a single write pass
  // in useLayoutEffect (before paint) to prevent N-way Read(offsetHeight) -> Write(style.top) layout thrashing.
  let rawMeasureElement = rawMeasureElementByVirtualizer.get(virtualizer)
  if (!rawMeasureElement) {
    rawMeasureElement = virtualizer.measureElement.bind(virtualizer)
    rawMeasureElementByVirtualizer.set(virtualizer, rawMeasureElement)
    const wrapped = (node: HTMLElement | null) => {
      if (isBatchMeasuringRef.current || isRemeasuringRef.current || !isCommittingRowsRef.current) {
        rawMeasureElement!(node)
        return
      }
      if (!node) {
        pendingCleanupRef.current = true
        return
      }
      pendingMountNodesRef.current.add(node)
    }
    wrappedMeasureElementByVirtualizer.set(virtualizer, wrapped)
    virtualizer.measureElement = wrapped
  }
  const virtualRows = virtualizer.getVirtualItems()
  if (lastCommittedVirtualRowsRef.current !== virtualRows) {
    isCommittingRowsRef.current = true
  }

  useLayoutEffect(() => {
    lastCommittedVirtualRowsRef.current = virtualRows
    const pending = pendingMountNodesRef.current
    const needsCleanup = pendingCleanupRef.current
    pendingCleanupRef.current = false
    if (pending.size === 0 && !needsCleanup) {
      isCommittingRowsRef.current = false
      return
    }
    const nodes = pending.size > 0 ? Array.from(pending) : []
    pending.clear()

    // Phase 1: pure read pass (0 DOM writes -> 1 layout for all newly mounted rows)
    const scrollEl = getScrollElement()
    const scrollWidth = scrollEl ? scrollEl.clientWidth : 0
    const scrollHeight = scrollEl ? scrollEl.clientHeight : 0
    const scrollVisible = !scrollEl || (scrollWidth > 0 && scrollHeight > 0)
    const measuredNodes: HTMLElement[] = []
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!
      if (!node.isConnected) continue
      const size = readCommunityVirtualizerElementSize(node, undefined, virtualizer)
      preMeasuredSizesRef.current.set(node, size)
      measuredNodes.push(node)
    }

    // Phase 2: pure write pass (reads from preMeasuredSizesRef -> 0 forced layouts)
    batchScrollSnapshotRef.current = { visible: scrollVisible, width: scrollWidth, height: scrollHeight }
    isBatchMeasuringRef.current = true
    try {
      if (needsCleanup) {
        rawMeasureElement(null)
      }
      for (let i = 0; i < measuredNodes.length; i += 1) {
        const node = measuredNodes[i]!
        if (!node.isConnected) continue
        rawMeasureElement(node)
      }
      flushPendingMeasured()
    } finally {
      isBatchMeasuringRef.current = false
      batchScrollSnapshotRef.current = null
      isCommittingRowsRef.current = false
      for (let i = 0; i < measuredNodes.length; i += 1) {
        preMeasuredSizesRef.current.delete(measuredNodes[i]!)
      }
    }

    const nextTotalSize = virtualizer.getTotalSize()
    if (lastTotalSizeRef.current !== nextTotalSize) {
      lastTotalSizeRef.current = nextTotalSize
      scrollBridgeControlRef.current?.notifyTotalSizeChanged()
    }
  }, [flushPendingMeasured, getScrollElement, rawMeasureElement, virtualRows, virtualizer])

  useLayoutEffect(() => {
    const pendingNodes = pendingMountNodesRef.current
    return () => {
      pendingNodes.clear()
      pendingCleanupRef.current = false
      isCommittingRowsRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta) => {
      if (isRemeasuringRef.current) return false
      return scrollBridgeControlRef.current?.shouldAdjustScrollPositionOnItemSizeChange(item, delta) ?? false
    }
    return () => {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined
    }
  }, [virtualizer])

  useLayoutEffect(() => {
    const prevBucket = prevWidthBucketRef.current
    const prevRevision = prevRemeasureRevisionRef.current
    prevWidthBucketRef.current = viewportWidthBucket
    prevRemeasureRevisionRef.current = remeasureRevision

    const widthBucketChanged = prevBucket !== undefined
      && viewportWidthBucket !== undefined
      && prevBucket !== viewportWidthBucket
    const restoredFromHidden = prevRevision !== remeasureRevision
    if (!widthBucketChanged && !restoredFromHidden) return

    const root = getScrollElement()
    if (!root || root.clientWidth <= 0 || root.clientHeight <= 0) {
      wasHiddenRef.current = true
      return
    }

    const scrollWidth = root.clientWidth
    const scrollHeight = root.clientHeight
    isRemeasuringRef.current = true
    batchScrollSnapshotRef.current = { visible: true, width: scrollWidth, height: scrollHeight }
    const remeasuredNodes: HTMLElement[] = []
    try {
      virtualizer.measure()
      const connectedNodes = Array.from(virtualizer.elementsCache.values())
        .filter((node) => node.isConnected)
        .sort((a, b) => virtualizer.indexFromElement(a) - virtualizer.indexFromElement(b))
      // Phase 1: pure read pass (1 single layout across all connected rows)
      for (let i = 0; i < connectedNodes.length; i += 1) {
        const node = connectedNodes[i]!
        if (!node.isConnected) continue
        const size = readCommunityVirtualizerElementSize(node, undefined, virtualizer)
        if (size > 0) {
          preMeasuredSizesRef.current.set(node, size)
          remeasuredNodes.push(node)
        }
      }
      // Phase 2: pure write pass (0 interleaved reads)
      for (let i = 0; i < remeasuredNodes.length; i += 1) {
        const node = remeasuredNodes[i]!
        if (!node.isConnected) continue
        rawMeasureElement!(node)
      }
      flushPendingMeasured()
    } finally {
      isRemeasuringRef.current = false
      batchScrollSnapshotRef.current = null
      for (let i = 0; i < remeasuredNodes.length; i += 1) {
        preMeasuredSizesRef.current.delete(remeasuredNodes[i]!)
      }
    }

    const nextTotalSize = virtualizer.getTotalSize()
    if (lastTotalSizeRef.current !== nextTotalSize) {
      lastTotalSizeRef.current = nextTotalSize
      scrollBridgeControlRef.current?.notifyTotalSizeChanged()
    }
  }, [flushPendingMeasured, getScrollElement, rawMeasureElement, remeasureRevision, viewportWidthBucket, virtualizer])

  useLayoutEffect(() => {
    if (!bridgeProxy) return
    const getMeasurements = () => {
      virtualizer.getTotalSize()
      return virtualizer.measurementsCache
    }
    const liveBridge: VirtualizerScrollBridge = {
      getTotalSize: () => virtualizer.getTotalSize(),
      getListTopOffset: () => {
        const snapshot = batchScrollSnapshotRef.current
        if (snapshot) {
          return snapshot.height > 0 ? Math.max(0, snapshot.height - virtualizer.getTotalSize()) : 0
        }
        const root = getScrollElement()
        if (!root || root.clientHeight <= 0) return 0
        return Math.max(0, root.clientHeight - virtualizer.getTotalSize())
      },
      getItemBounds: (index): VirtualizerItemBounds | null => {
        const currentItems = itemsRef.current
        if (index < 0 || index >= currentItems.length) return null
        const item = getMeasurements()[index]
        if (!item) return null
        return { start: item.start, end: item.end, size: item.size }
      },
      findLastIndexAbove: (contentOffset) => {
        const measurements = getMeasurements()
        const count = Math.min(itemsRef.current.length, measurements.length)
        if (count === 0) return -1
        let lo = 0
        let hi = count - 1
        let candidate = -1
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1
          const item = measurements[mid]
          if (item && item.start < contentOffset) {
            candidate = mid
            lo = mid + 1
          } else {
            hi = mid - 1
          }
        }
        while (candidate >= 0) {
          const item = measurements[candidate]
          if (item && item.size > 0 && item.start < contentOffset) return candidate
          candidate -= 1
        }
        return -1
      },
      findFirstMessageAtOrBelow: (contentOffset) => {
        const currentItems = itemsRef.current
        const measurements = getMeasurements()
        const count = Math.min(currentItems.length, measurements.length)
        if (count === 0) return null
        let lo = 0
        let hi = count - 1
        let startIdx = count
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1
          const item = measurements[mid]
          if (item && item.end > contentOffset) {
            startIdx = mid
            hi = mid - 1
          } else {
            lo = mid + 1
          }
        }
        for (let i = startIdx; i < count; i += 1) {
          if (currentItems[i]?.kind === "message") return i
        }
        for (let i = Math.min(startIdx - 1, count - 1); i >= 0; i -= 1) {
          if (currentItems[i]?.kind === "message") return i
        }
        return null
      },
      estimatePrefixHeight: (nextItems, count) => {
        const limit = Math.min(nextItems.length, count)
        const currentScopeKey = scopeKeyRef.current
        const currentWidthBucket = viewportWidthBucketRef.current
        const cache = heightCacheRef.current
        let total = 0
        for (let i = 0; i < limit; i += 1) {
          total += cache.resolveItemSize(currentScopeKey, nextItems[i]!, currentWidthBucket)
        }
        return total
      },
      syncScrollOffset: (offset) => {
        syncOffsetCbRef.current?.(offset, false)
      },
      setTransientPinKeys: (keys) => {
        const next = keys.length === 0 ? EMPTY_KEYS : [...keys]
        setExplicitTransientPins((prev) => (areStringArraysEqual(prev, next) ? prev : next))
      },
    }
    bridgeProxy.attach(liveBridge)
    return () => {
      bridgeProxy.attach(null)
    }
  }, [bridgeProxy, getScrollElement, virtualizer])

  return virtualizer
}
