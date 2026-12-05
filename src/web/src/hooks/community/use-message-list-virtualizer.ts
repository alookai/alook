import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  defaultRangeExtractor,
  observeElementOffset,
  useVirtualizer,
  type Range,
  type ReactVirtualizer,
  type VirtualItem,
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
  const prevItemsRef = useRef<FlatItem[]>(items)
  const wasHiddenRef = useRef(false)
  const hasUnmeasuredMountedRef = useRef(false)
  const isRemeasuringRef = useRef(false)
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

  const shouldAdjustItemSizeChange = useCallback(
    (item: VirtualItem, delta: number) => {
      if (isRemeasuringRef.current) return false
      return scrollBridgeControlRef.current?.shouldAdjustScrollPositionOnItemSizeChange(item, delta) ?? false
    },
    [],
  )

  const measureElement = useCallback(
    (
      element: HTMLElement,
      entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLDivElement, HTMLElement>,
    ) => {
      if (instance.shouldAdjustScrollPositionOnItemSizeChange !== shouldAdjustItemSizeChange) {
        instance.shouldAdjustScrollPositionOnItemSizeChange = shouldAdjustItemSizeChange
      }
      const { size, measured } = measureCommunityVirtualizerElementWithStatus(element, entry, instance)
      if (measured) {
        const scrollEl = getScrollElement()
        const scrollVisible = !scrollEl || (scrollEl.clientWidth > 0 && scrollEl.clientHeight > 0)
        const index = Number(element.getAttribute(instance.options.indexAttribute))
        if (scrollVisible && Number.isInteger(index)) {
          const item = items[index]
          if (item && size > 0) {
            const width = scrollEl?.clientWidth || instance.scrollRect?.width || viewportWidthBucket
            pendingMeasuredRef.current.push({ scopeKey, itemKey: item.key, size, width })
          }
        }
      } else if (size > 0) {
        hasUnmeasuredMountedRef.current = true
      }
      return size
    },
    [getScrollElement, items, scopeKey, shouldAdjustItemSizeChange, viewportWidthBucket],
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

  const initialOffset = useCallback(() => getScrollElement()?.scrollTop ?? 0, [getScrollElement])

  const observeOffset = useCallback(
    (
      instance: Virtualizer<HTMLDivElement, HTMLElement>,
      cb: (offset: number, isScrolling: boolean) => void,
    ) => {
      syncOffsetCbRef.current = cb
      const scrollEl = instance.scrollElement
      if (scrollEl && scrollEl.scrollTop > 0 && (instance.scrollOffset === null || Math.abs(instance.scrollOffset - scrollEl.scrollTop) > 0.5)) {
        cb(scrollEl.scrollTop, false)
      }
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
      instance: Virtualizer<HTMLDivElement, HTMLElement>,
    ) => {
      const root = getScrollElement()
      const adjustment = options.adjustments ?? 0
      const target = adjustment !== 0 && root ? root.scrollTop + adjustment : offset + adjustment
      if (adjustment === 0 && root && Math.abs(root.scrollTop - target) <= 0.5) {
        return
      }
      const control = scrollBridgeControlRef.current
      if (control) {
        control.writeFencedScrollTop(target, options.behavior)
      } else if (root) {
        root.scrollTop = target
      }
      if (adjustment !== 0 && root) {
        const written = root.scrollTop
        if (Math.abs((instance.scrollOffset ?? offset) + adjustment - written) > 0.5) {
          syncOffsetCbRef.current?.(written, false)
        }
      }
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
    if (isRemeasuringRef.current) return
    const nextTotalSize = instance.getTotalSize()
    if (lastTotalSizeRef.current !== nextTotalSize) {
      lastTotalSizeRef.current = nextTotalSize
      scrollBridgeControlRef.current?.notifyTotalSizeChanged()
    }
  }, [flushPendingMeasured])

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

  useLayoutEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = shouldAdjustItemSizeChange
    return () => {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined
    }
  }, [shouldAdjustItemSizeChange, virtualizer])

  useLayoutEffect(() => {
    const prevBucket = prevWidthBucketRef.current
    const prevRevision = prevRemeasureRevisionRef.current
    const prevItems = prevItemsRef.current
    prevWidthBucketRef.current = viewportWidthBucket
    prevRemeasureRevisionRef.current = remeasureRevision
    prevItemsRef.current = items

    const widthBucketChanged = prevBucket !== undefined
      && viewportWidthBucket !== undefined
      && prevBucket !== viewportWidthBucket
    const restoredFromHidden = prevRevision !== remeasureRevision
    const itemsChanged = prevItems !== items
    if (!widthBucketChanged && !restoredFromHidden && !itemsChanged) return

    const root = getScrollElement()
    if (!root || root.clientWidth <= 0 || root.clientHeight <= 0) {
      wasHiddenRef.current = true
      return
    }

    const connectedNodes = Array.from(virtualizer.elementsCache.values())
      .filter((node) => node.isConnected)
      .sort((a, b) => virtualizer.indexFromElement(a) - virtualizer.indexFromElement(b))

    if (widthBucketChanged || restoredFromHidden) {
      isRemeasuringRef.current = true
      try {
        virtualizer.measure()
        for (let i = 0; i < connectedNodes.length; i += 1) {
          const node = connectedNodes[i]!
          if (!node.isConnected) continue
          if (readCommunityVirtualizerElementSize(node, undefined, virtualizer) > 0) {
            virtualizer.measureElement(node)
          }
        }
        flushPendingMeasured()
      } finally {
        isRemeasuringRef.current = false
      }

      const nextTotalSize = virtualizer.getTotalSize()
      if (lastTotalSizeRef.current !== nextTotalSize) {
        lastTotalSizeRef.current = nextTotalSize
        scrollBridgeControlRef.current?.notifyTotalSizeChanged()
      }
      return
    }

    const changedNodes: HTMLElement[] = []
    for (let i = 0; i < connectedNodes.length; i += 1) {
      const node = connectedNodes[i]!
      const index = virtualizer.indexFromElement(node)
      if (!Number.isInteger(index) || index < 0 || index >= items.length) continue
      const key = virtualizer.options.getItemKey(index)
      if (virtualizer.elementsCache.get(key) !== node) continue
      const cachedSize = virtualizer.itemSizeCache.get(key) ?? virtualizer.measurementsCache[index]?.size
      const liveSize = readCommunityVirtualizerElementSize(node, undefined, virtualizer)
      if (liveSize > 0 && cachedSize !== liveSize) {
        changedNodes.push(node)
      }
    }
    if (changedNodes.length === 0) return

    for (let i = 0; i < changedNodes.length; i += 1) {
      const node = changedNodes[i]!
      if (!node.isConnected) continue
      virtualizer.measureElement(node)
    }
    flushPendingMeasured()
  }, [flushPendingMeasured, getScrollElement, items, remeasureRevision, viewportWidthBucket, virtualizer])

  useLayoutEffect(() => {
    if (!bridgeProxy) return
    const getMeasurements = () => {
      virtualizer.getTotalSize()
      return virtualizer.measurementsCache
    }
    const liveBridge: VirtualizerScrollBridge = {
      getTotalSize: () => virtualizer.getTotalSize(),
      getListTopOffset: () => {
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
