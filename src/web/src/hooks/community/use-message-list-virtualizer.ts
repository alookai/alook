import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  defaultRangeExtractor,
  observeElementOffset,
  useVirtualizer,
  type Range,
  type ReactVirtualizer,
  type VirtualItem,
  type Virtualizer,
} from "@tanstack/react-virtual"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import { resolveItemCacheKey as defaultResolveItemCacheKey } from "@/lib/community/messages/message-list-height-key"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElementWithStatus,
  observeCommunityVirtualizerRect,
  readCommunityVirtualizerElementSize,
} from "./virtualizer-react-options"
import { useCompactInitialWindow, useWarmSwitchDeferredOverscan } from "@/hooks/use-deferred-mount"
import type { ScrollBridgeControl } from "./use-conversation-scroll"
import type { VirtualizerItemBounds, VirtualizerScrollBridge } from "./use-conversation-scroll-geometry"

type MessageListHeightCacheAdapter = {
  normalizeViewportWidthBucket: (viewportWidth?: number) => number
  recordMeasuredItemSize: (scopeKey: string, itemKey: string, size: number, viewportWidth?: number) => void
  resolveItemSize: (scopeKey: string, item: FlatItem, viewportWidth?: number) => number
  resolveItemCacheKey?: (item: FlatItem) => string | null
  getCachedItemSize?: (scopeKey: string, itemKey: string, viewportWidth?: number) => number | undefined
  getInitialObservedScrollRect?: (scopeKey: string) => { width: number; height: number; exact?: boolean } | null
  recordObservedScrollRect?: (scopeKey: string, width: number, height: number) => void
}

function isHiddenLeadingItem(item: FlatItem | undefined): boolean {
  return Boolean(item?.kind === "leading" && (item.hidden || item.leadingState === "hidden"))
}

const MESSAGE_LIST_OVERSCAN = 8
const COMPACT_MESSAGE_LIST_OVERSCAN = 2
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
    hasWarmObservedRect: () => live?.hasWarmObservedRect?.() ?? false,
    syncObservedRect: (width, height) => {
      live?.syncObservedRect?.(width, height)
    },
    getViewportHeight: () => live?.getViewportHeight?.() ?? null,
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
  hasInitialPositionTarget?: boolean
  deferWarmScrollAttach?: boolean
  compactOverscan?: boolean
}

function areStringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function isFlatItemLayoutEquivalent(prev: FlatItem, next: FlatItem): boolean {
  if (prev === next) return true
  if (prev.kind !== next.kind || prev.key !== next.key) return false
  switch (prev.kind) {
    case "message":
      return next.kind === "message"
        && prev.m === next.m
        && prev.paddingTop === next.paddingTop
        && prev.paddingBottom === next.paddingBottom
    case "leading":
      return next.kind === "leading"
        && Boolean(prev.hidden) === Boolean(next.hidden)
        && (prev.leadingState ?? (prev.hidden ? "hidden" : "hero"))
          === (next.leadingState ?? (next.hidden ? "hidden" : "hero"))
    case "trailing":
      return next.kind === "trailing"
    case "divider":
      return next.kind === "divider"
        && prev.dateLabel === next.dateLabel
        && prev.newDivider === next.newDivider
    case "private_event":
      return next.kind === "private_event"
        && prev.paddingTop === next.paddingTop
        && prev.paddingBottom === next.paddingBottom
    case "private_event_fold":
      return next.kind === "private_event_fold"
        && prev.count === next.count
        && prev.expanded === next.expanded
        && prev.paddingTop === next.paddingTop
        && prev.paddingBottom === next.paddingBottom
    case "bot_error_fold":
      return next.kind === "bot_error_fold"
        && prev.count === next.count
        && prev.expanded === next.expanded
        && prev.collapseAll === next.collapseAll
        && prev.paddingTop === next.paddingTop
        && prev.paddingBottom === next.paddingBottom
  }
}

export type UseMessageListVirtualizerResult = {
  virtualizer: ReactVirtualizer<HTMLDivElement, HTMLElement>
  measureRowElement: (node: HTMLElement | null) => void
}

function hasCachedTailMessage(
  items: readonly FlatItem[],
  heightCache: MessageListHeightCacheAdapter,
  scopeKey: string,
  widthBucket: number | undefined,
): boolean {
  const getCached = heightCache.getCachedItemSize
  if (widthBucket === undefined || !getCached) return false
  const resolveCacheKey = heightCache.resolveItemCacheKey ?? defaultResolveItemCacheKey
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item?.kind === "message") {
      const cacheKey = resolveCacheKey(item)
      return cacheKey !== null && getCached(scopeKey, cacheKey, widthBucket) !== undefined
    }
  }
  return false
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
  hasInitialPositionTarget = false,
  deferWarmScrollAttach = true,
  compactOverscan = false,
}: UseMessageListVirtualizerOptions): UseMessageListVirtualizerResult {
  const [initialObserved] = useState(() => {
    const observed = heightCache.getInitialObservedScrollRect?.(scopeKey) ?? null
    return {
      hasObserved: observed !== null,
      exact: observed !== null && observed.exact !== false,
      rect: observed ? { width: observed.width, height: observed.height } : MESSAGE_LIST_INITIAL_RECT,
      widthBucket: observed ? heightCache.normalizeViewportWidthBucket(observed.width) : undefined,
    }
  })
  const [viewportWidthBucket, setViewportWidthBucket] = useState<number | undefined>(initialObserved.widthBucket)
  const [remeasureRevision, setRemeasureRevision] = useState(0)
  const [explicitTransientPins, setExplicitTransientPins] = useState<readonly string[]>(EMPTY_KEYS)
  const compactInitialRowLimit = useCompactInitialWindow(Boolean(compactOverscan), scopeKey)
  const [hasWarmTailCache] = useState(
    () => initialObserved.hasObserved && initialObserved.exact && !hasInitialPositionTarget
      && hasCachedTailMessage(items, heightCache, scopeKey, initialObserved.widthBucket),
  )
  const warmDeferFrames: 0 | 1 | 2 = typeof window !== "undefined" && window.innerWidth > 0 && (window.innerWidth < 640 || hasWarmTailCache) ? 2 : 0
  const warmSwitchOverscanReady = useWarmSwitchDeferredOverscan(scopeKey, warmDeferFrames)
  // On warm tail mounts with a verified viewport rect, defer attaching
  // scrollElement by one frame so `_willUpdate()` skips synchronous reads.
  const [scrollElementAttached, setScrollElementAttached] = useState(() => !(deferWarmScrollAttach && hasWarmTailCache))
  const deferredScrollAttachRef = useRef(!scrollElementAttached)
  useEffect(() => {
    if (scrollElementAttached) return
    const id = requestAnimationFrame(() => setScrollElementAttached(true))
    return () => cancelAnimationFrame(id)
  }, [scrollElementAttached])
  const scrollElementReady = scrollElementAttached || hasInitialPositionTarget
  const getVirtualizerScrollElement = useCallback(
    () => (scrollElementReady ? getScrollElement() : null),
    [getScrollElement, scrollElementReady],
  )
  const syncOffsetCbRef = useRef<((offset: number, isScrolling: boolean) => void) | null>(null)
  const lastSyncedOffsetRef = useRef<number | null>(null)
  const scrollBridgeControlRef = useRef<ScrollBridgeControl | undefined>(scrollBridgeControl)
  const itemsRef = useRef<FlatItem[]>(items)
  const scopeKeyRef = useRef<string>(scopeKey)
  const viewportWidthBucketRef = useRef<number | undefined>(initialObserved.widthBucket)
  const heightCacheRef = useRef<MessageListHeightCacheAdapter>(heightCache)
  const lastTotalSizeRef = useRef<number>(-1)
  const prevWidthBucketRef = useRef<number | undefined>(undefined)
  const hasObservedInitialRectRef = useRef(false)
  const prevRemeasureRevisionRef = useRef(0)
  const prevItemsRef = useRef<FlatItem[]>(items)
  const wasHiddenRef = useRef(false)
  const hasUnmeasuredMountedRef = useRef(false)
  const isRemeasuringRef = useRef(false)
  const suppressSizeNotifyRef = useRef(false)
  const isCommittingRowsRef = useRef(true)
  const renderGenerationRef = useRef(0)
  const pendingMountNodesRef = useRef<HTMLElement[]>([])
  const measuredScopeKeyRef = useRef<string | null>(null)
  const hadPreviousScopeRef = useRef(false)
  const premeasuredBatchRef = useRef<{
    sizes: Map<HTMLElement, number>
    estimated?: Set<HTMLElement>
    scrollWidth: number
    scrollVisible: boolean
  } | null>(null)
  const pendingResizePremeasureRef = useRef<{ bucket: number; sizes: Map<HTMLElement, number> } | null>(null)
  const pendingMeasuredRef = useRef<Array<{
    scopeKey: string
    itemKey: string
    size: number
    width: number | undefined
  }>>([])
  renderGenerationRef.current += 1
  const renderGeneration = renderGenerationRef.current
  isCommittingRowsRef.current = true

  useLayoutEffect(() => {
    scrollBridgeControlRef.current = scrollBridgeControl
    itemsRef.current = items
    scopeKeyRef.current = scopeKey
    heightCacheRef.current = heightCache
  }, [heightCache, items, scopeKey, scrollBridgeControl])

  const pinnedIndexes = useMemo<readonly number[]>(() => {
    const lastIndex = items.length - 1
    const hasTrailing = lastIndex >= 0 && items[lastIndex]?.kind === "trailing"
    const hasPinQueries = Boolean(transientPinKey) || pinnedMessageIds.some(Boolean) || explicitTransientPins.some(Boolean)
    if (!hasPinQueries) return hasTrailing ? [lastIndex] : EMPTY_INDICES
    const byKey = new Map<string, number>()
    const byId = new Map<string, number>()
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!
      byKey.set(item.key, i)
      if (item.kind === "message") byId.set(item.m.id, i)
    }
    const set = new Set<number>()
    for (const id of pinnedMessageIds) {
      const idx = id ? byId.get(id) : undefined
      if (idx !== undefined) set.add(idx)
    }
    const addKeyOrId = (token: string | null | undefined) => {
      if (!token) return
      const idx = byKey.get(token) ?? byId.get(token)
      if (idx !== undefined) set.add(idx)
    }
    addKeyOrId(transientPinKey)
    for (const key of explicitTransientPins) addKeyOrId(key)
    if (hasTrailing) set.add(lastIndex)
    return set.size === 0 ? EMPTY_INDICES : Array.from(set).sort((a, b) => a - b)
  }, [explicitTransientPins, items, pinnedMessageIds, transientPinKey])

  const getItemKey = useCallback((index: number) => items[index]?.key ?? index, [items])
  const estimateSize = useCallback(
    (index: number) => {
      const item = items[index]
      if (!item) return 72
      return heightCache.resolveItemSize(scopeKey, item, viewportWidthBucketRef.current ?? viewportWidthBucket)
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
    (item: VirtualItem, delta: number, instance?: Virtualizer<HTMLDivElement, HTMLElement>) => {
      if (isRemeasuringRef.current) return false
      return scrollBridgeControlRef.current?.shouldAdjustScrollPositionOnItemSizeChange(item, delta, instance?.scrollOffset) ?? false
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
      const index = Number(element.getAttribute(instance.options.indexAttribute))
      const item = Number.isInteger(index) ? items[index] : undefined
      if (isHiddenLeadingItem(item)) {
        return 0
      }
      const batch = !entry ? premeasuredBatchRef.current : null
      const premeasuredSize = batch?.sizes.get(element)
      let size: number
      let measured: boolean
      if (premeasuredSize !== undefined) {
        if (batch?.estimated?.has(element)) return premeasuredSize
        if (premeasuredSize > 0) {
          size = premeasuredSize
          measured = true
        } else {
          size = Number.isInteger(index) ? instance.options.estimateSize(index) : premeasuredSize
          measured = false
        }
      } else {
        ;({ size, measured } = measureCommunityVirtualizerElementWithStatus(element, entry, instance))
      }
      if (measured) {
        const rectWidth = instance.scrollRect?.width
        const rectHeight = instance.scrollRect?.height
        const scrollVisible = batch
          ? batch.scrollVisible
          : entry
            ? (rectWidth === undefined || rectWidth > 0) && (rectHeight === undefined || rectHeight > 0)
            : (() => {
                const scrollEl = getScrollElement()
                return !scrollEl || (scrollEl.clientWidth > 0 && scrollEl.clientHeight > 0)
              })()
        if (scrollVisible && item && size > 0) {
          const cacheKey = (heightCacheRef.current.resolveItemCacheKey ?? defaultResolveItemCacheKey)(item)
          if (cacheKey !== null) {
            const width = batch
              ? (rectWidth || viewportWidthBucketRef.current || batch.scrollWidth)
              : (rectWidth || viewportWidthBucketRef.current || getScrollElement()?.clientWidth)
            if (entry) {
              heightCacheRef.current.recordMeasuredItemSize(scopeKey, cacheKey, size, width)
            } else {
              pendingMeasuredRef.current.push({ scopeKey, itemKey: cacheKey, size, width })
            }
          }
        }
      } else if (size > 0) {
        hasUnmeasuredMountedRef.current = true
      }
      return size
    },
    [getScrollElement, items, scopeKey, shouldAdjustItemSizeChange],
  )

  const observeRect = useCallback(
    (instance: Virtualizer<HTMLDivElement, HTMLElement>, cb: (rect: { width: number; height: number }) => void) => {
      const handleRawRect = (rawRect: { width: number; height: number }) => {
        const isVisible = rawRect.width > 0 && rawRect.height > 0
        if (!isVisible) {
          wasHiddenRef.current = true
          return
        }
        heightCacheRef.current.recordObservedScrollRect?.(scopeKeyRef.current, rawRect.width, rawRect.height)
        const nextBucket = heightCacheRef.current.normalizeViewportWidthBucket(rawRect.width)
        const isInitialObservation = !hasObservedInitialRectRef.current
        hasObservedInitialRectRef.current = true
        const prevBucket = viewportWidthBucketRef.current
        viewportWidthBucketRef.current = nextBucket
        const triggerBucketChange = () => {
          setViewportWidthBucket((prev) => {
            if (prev === nextBucket) {
              setRemeasureRevision((rev) => rev + 1)
              return prev
            }
            return nextBucket
          })
        }
        const captureCleanRowSizes = () => {
          // Read live row heights while ResizeObserver's layout is still clean
          // so useLayoutEffect avoids forcing UpdateLayoutTree after React commits.
          const sizes = new Map<HTMLElement, number>()
          const currentItems = itemsRef.current
          for (const node of instance.elementsCache.values()) {
            if (!node.isConnected) continue
            const idx = instance.indexFromElement(node)
            const item = Number.isInteger(idx) ? currentItems[idx] : undefined
            if (isHiddenLeadingItem(item)) { sizes.set(node, 0); continue }
            const liveSize = readCommunityVirtualizerElementSize(node, undefined, instance)
            if (liveSize > 0) sizes.set(node, liveSize)
          }
          pendingResizePremeasureRef.current = { bucket: nextBucket, sizes }
        }
        let willRemeasure = false
        if (isInitialObservation) {
          const allItemsMounted = instance.getVirtualItems().length >= itemsRef.current.length
          if (prevBucket === nextBucket || allItemsMounted) {
            prevWidthBucketRef.current = nextBucket
          } else {
            if (prevBucket !== undefined) prevWidthBucketRef.current = prevBucket
            willRemeasure = true
          }
        } else if (prevBucket !== nextBucket) {
          willRemeasure = true
        }
        const needsVisibilityRemeasure = wasHiddenRef.current || hasUnmeasuredMountedRef.current
        if (willRemeasure || needsVisibilityRemeasure) captureCleanRowSizes()
        if (willRemeasure) triggerBucketChange()
        if (needsVisibilityRemeasure) {
          wasHiddenRef.current = false
          hasUnmeasuredMountedRef.current = false
          setRemeasureRevision((prev) => prev + 1)
        }
      }

      const element = instance.scrollElement
      const targetWindow = instance.targetWindow
      // On warm switches where we already have an observed scroll rect for this
      // window width, seed from that rect without forcing a synchronous
      // clientWidth/clientHeight UpdateLayoutTree on mount; ResizeObserver
      // immediately verifies the live contentRect before paint.
      if (initialObserved.hasObserved && element && targetWindow?.ResizeObserver) {
        let lastDeliveredWidth = initialObserved.rect.width
        let lastDeliveredHeight = initialObserved.rect.height
        hasObservedInitialRectRef.current = true
        prevWidthBucketRef.current = initialObserved.widthBucket
        cb(initialObserved.rect)
        const fallback = instance.options.initialRect
        const observer = new targetWindow.ResizeObserver((entries) => {
          const box = entries[0]?.contentRect
          const rawRect = box
            ? { width: Math.round(box.width), height: Math.round(box.height) }
            : { width: Math.round(element.clientWidth), height: Math.round(element.clientHeight) }
          handleRawRect(rawRect)
          const effective = rawRect.height <= 0 && fallback && fallback.height > 0
            ? { width: rawRect.width > 0 ? rawRect.width : fallback.width, height: fallback.height }
            : rawRect
          if (effective.width !== lastDeliveredWidth || effective.height !== lastDeliveredHeight) {
            lastDeliveredWidth = effective.width
            lastDeliveredHeight = effective.height
            cb(effective)
          }
        })
        observer.observe(element)
        return () => {
          observer.disconnect()
        }
      }

      return observeCommunityVirtualizerRect(
        instance,
        (rect) => {
          cb(rect)
        },
        handleRawRect,
      )
    },
    [initialObserved],
  )

  const initialOffset = useCallback(() => {
    const currentTop = getScrollElement()?.scrollTop ?? 0
    const widthBucket = initialObserved.widthBucket
    if (currentTop > 0 || hasInitialPositionTarget || items.length === 0) return currentTop
    if (widthBucket === undefined || !hasCachedTailMessage(items, heightCache, scopeKey, widthBucket)) return 0
    // Mount warm scopes directly at the bottom; cold scopes keep mounting from 0.
    let total = tailPaddingEnd
    for (let i = 0; i < items.length; i += 1) total += heightCache.resolveItemSize(scopeKey, items[i]!, widthBucket)
    return Math.max(0, total - initialObserved.rect.height)
  }, [getScrollElement, hasInitialPositionTarget, heightCache, initialObserved, items, scopeKey, tailPaddingEnd])

  const observeOffset = useCallback(
    (
      instance: Virtualizer<HTMLDivElement, HTMLElement>,
      cb: (offset: number, isScrolling: boolean) => void,
    ) => {
      syncOffsetCbRef.current = cb
      const scrollEl = instance.scrollElement
      const pendingOffset = lastSyncedOffsetRef.current
      lastSyncedOffsetRef.current = null
      const isInitialTailPending = Boolean(scrollBridgeControlRef.current?.isInitialTailPending?.())
      if (pendingOffset !== null) {
        if (instance.scrollOffset === null || Math.abs(instance.scrollOffset - pendingOffset) > 0.5) {
          cb(pendingOffset, false)
        }
      } else if (scrollEl && !isInitialTailPending) {
        const shouldSyncZeroFromDeferredAttach = deferredScrollAttachRef.current
          && instance.scrollOffset !== null
          && instance.scrollOffset > 0.5
        const currentTop = scrollEl.scrollTop
        if (
          (currentTop > 0 || shouldSyncZeroFromDeferredAttach)
          && (instance.scrollOffset === null || Math.abs(instance.scrollOffset - currentTop) > 0.5)
        ) {
          cb(currentTop, false)
        }
      }
      const unsub = observeElementOffset(instance, (offset, isScrolling) => {
        if (isScrolling) scrollBridgeControlRef.current?.onBeforeVirtualizerScroll?.()
        cb(offset, false)
      })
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
      if (adjustment === 0 && instance.scrollOffset !== null && Math.abs(instance.scrollOffset - target) <= 0.5) return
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

  const frameRowLimit = compactInitialRowLimit ?? (hasWarmTailCache && !warmSwitchOverscanReady ? 5 : null)
  const rangeExtractor = useCallback(
    (range: Range) => {
      let base: number[]
      if (frameRowLimit !== null && range.count > frameRowLimit) {
        const visibleStart = Math.max(0, range.startIndex)
        const visibleEnd = Math.min(range.count - 1, range.endIndex)
        const topAnchored = hasInitialPositionTarget || (visibleStart === 0 && visibleEnd < range.count - 1)
        const from = topAnchored ? visibleStart : Math.max(visibleStart, visibleEnd - frameRowLimit + 1)
        const to = topAnchored ? Math.min(visibleEnd, visibleStart + frameRowLimit - 1) : visibleEnd
        base = []
        for (let idx = from; idx <= to; idx += 1) base.push(idx)
      } else {
        base = defaultRangeExtractor(range)
      }
      if (pinnedIndexes.length === 0) return base
      const merged: number[] = []
      let i = 0, j = 0
      while (i < base.length && j < pinnedIndexes.length) {
        const a = base[i]!, b = pinnedIndexes[j]!
        if (a === b) { merged.push(a); i += 1; j += 1 }
        else if (a < b) { merged.push(a); i += 1 }
        else { if (b >= 0 && b < range.count) merged.push(b); j += 1 }
      }
      while (i < base.length) merged.push(base[i++]!)
      while (j < pinnedIndexes.length) {
        const b = pinnedIndexes[j++]!
        if (b >= 0 && b < range.count) merged.push(b)
      }
      return merged
    },
    [frameRowLimit, hasInitialPositionTarget, pinnedIndexes],
  )

  const flushTotalSizeNotification = useCallback((instance: Virtualizer<HTMLDivElement, HTMLElement>) => {
    const nextTotalSize = instance.getTotalSize()
    if (lastTotalSizeRef.current !== nextTotalSize) {
      lastTotalSizeRef.current = nextTotalSize
      scrollBridgeControlRef.current?.notifyTotalSizeChanged({ defer: true })
    }
  }, [])

  const handleChange = useCallback((instance: Virtualizer<HTMLDivElement, HTMLElement>) => {
    flushPendingMeasured()
    if (isRemeasuringRef.current || suppressSizeNotifyRef.current || isCommittingRowsRef.current) return
    flushTotalSizeNotification(instance)
  }, [flushPendingMeasured, flushTotalSizeNotification])

  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLElement>({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    directDomUpdatesMode: "position",
    count: items.length,
    initialRect: initialObserved.rect,
    initialOffset,
    getScrollElement: getVirtualizerScrollElement,
    getItemKey,
    estimateSize,
    measureElement,
    observeElementRect: observeRect,
    observeElementOffset: observeOffset,
    scrollToFn,
    rangeExtractor,
    onChange: handleChange,
    overscan: !warmSwitchOverscanReady ? 0 : compactOverscan ? COMPACT_MESSAGE_LIST_OVERSCAN : MESSAGE_LIST_OVERSCAN,
    anchorTo: "start",
    followOnAppend: false,
    paddingEnd: tailPaddingEnd,
  })

  const measureRowElement = useCallback(
    (node: HTMLElement | null) => {
      if (node !== null && isCommittingRowsRef.current) {
        // Pre-position newly mounted rows during React ref attachment (before
        // virtualizer._willUpdate() runs) so warm measureElement writes match
        // the existing inline top and avoid dirtying styles before syncLayout.
        const idx = Number(node.getAttribute(virtualizer.options.indexAttribute))
        const measurement = Number.isInteger(idx) ? virtualizer.measurementsCache[idx] : undefined
        if (measurement) {
          const nextTop = `${measurement.start - virtualizer.options.scrollMargin}px`
          if (node.style.top !== nextTop) {
            node.style.top = nextTop
          }
        }
        pendingMountNodesRef.current.push(node)
        return
      }
      virtualizer.measureElement(node)
    },
    [virtualizer],
  )

  useLayoutEffect(() => {
    isCommittingRowsRef.current = false
    const pendingNodes = pendingMountNodesRef.current
    if (pendingNodes.length > 0) {
      pendingMountNodesRef.current = []
      const switchedScope = measuredScopeKeyRef.current !== null && measuredScopeKeyRef.current !== scopeKey
      const isFirstRowBatchForScope = measuredScopeKeyRef.current !== scopeKey
      if (isFirstRowBatchForScope) {
        if (switchedScope) hadPreviousScopeRef.current = true
        measuredScopeKeyRef.current = scopeKey
      }
      const observedRect = virtualizer.scrollRect
      const hasObservedRect = Boolean(observedRect && observedRect.width > 0 && observedRect.height > 0)
      let rootWidth = hasObservedRect ? observedRect!.width : 0
      let scrollVisible = hasObservedRect
      if (!hasObservedRect) {
        const root = getScrollElement()
        rootWidth = root ? root.clientWidth : 0
        scrollVisible = !root || (rootWidth > 0 && root.clientHeight > 0)
      }
      const widthBucket = viewportWidthBucketRef.current
      const getCached = heightCacheRef.current.getCachedItemSize
      const canReuseCachedMountRead = (initialObserved.hasObserved || switchedScope || hadPreviousScopeRef.current || hasObservedInitialRectRef.current)
        && !wasHiddenRef.current && scrollVisible && typeof ResizeObserver !== "undefined"
      const premeasuredSizes = new Map<HTMLElement, number>()
      const estimatedNodes = new Set<HTMLElement>()
      const connected: HTMLElement[] = []
      const scrollOffset = virtualizer.scrollOffset
      const isActivelyScrolled = !isFirstRowBatchForScope && itemsRef.current === prevItemsRef.current && pendingNodes.length <= 4 && scrollOffset !== null && scrollOffset > 0 && hasObservedRect && scrollBridgeControlRef.current?.getMode() === "detached"
      for (let i = 0; i < pendingNodes.length; i += 1) {
        const node = pendingNodes[i]!
        if (!node.isConnected || premeasuredSizes.has(node)) continue
        let size: number | undefined
        if (canReuseCachedMountRead) {
          const idx = Number(node.getAttribute(virtualizer.options.indexAttribute))
          const item = Number.isInteger(idx) ? itemsRef.current[idx] : undefined
          if (item) {
            if (isHiddenLeadingItem(item)) size = 0
            else {
              const cacheKey = (heightCacheRef.current.resolveItemCacheKey ?? defaultResolveItemCacheKey)(item)
              const cached = cacheKey !== null && widthBucket !== undefined ? getCached?.(scopeKeyRef.current, cacheKey, widthBucket) : undefined
              const m = cached === undefined && isActivelyScrolled ? virtualizer.measurementsCache[idx] : undefined
              const isFarOffscreen = Boolean(m && (m.end <= scrollOffset! - 260 || m.start >= scrollOffset! + observedRect!.height + 80))
              if (cached !== undefined && cached > 0) size = cached
              else if ((!isFirstRowBatchForScope && idx >= prevItemsRef.current.length) || isFarOffscreen) {
                size = heightCacheRef.current.resolveItemSize(scopeKeyRef.current, item, widthBucket)
                estimatedNodes.add(node)
              }
            }
          }
        }
        premeasuredSizes.set(node, size ?? readCommunityVirtualizerElementSize(node, undefined, virtualizer))
        connected.push(node)
      }
      if (connected.length > 0) {
        suppressSizeNotifyRef.current = true
        premeasuredBatchRef.current = { sizes: premeasuredSizes, estimated: estimatedNodes.size > 0 ? estimatedNodes : undefined, scrollWidth: rootWidth, scrollVisible }
        try {
          for (let i = 0; i < connected.length; i += 1) {
            const node = connected[i]!
            if (!node.isConnected) continue
            virtualizer.measureElement(node)
          }
          flushPendingMeasured()
        } finally {
          premeasuredBatchRef.current = null
          suppressSizeNotifyRef.current = false
        }
      }
    }
    flushTotalSizeNotification(virtualizer)
  }, [flushPendingMeasured, flushTotalSizeNotification, getScrollElement, initialObserved.hasObserved, renderGeneration, scopeKey, virtualizer])

  useLayoutEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = shouldAdjustItemSizeChange
    return () => {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined
    }
  }, [shouldAdjustItemSizeChange, virtualizer])

  useLayoutEffect(() => {
    const liveWidthBucket = viewportWidthBucketRef.current
    const prevBucket = prevWidthBucketRef.current
    const prevRevision = prevRemeasureRevisionRef.current
    const prevItems = prevItemsRef.current
    prevWidthBucketRef.current = liveWidthBucket
    prevRemeasureRevisionRef.current = remeasureRevision
    prevItemsRef.current = items

    const widthBucketChanged = prevBucket !== undefined
      && liveWidthBucket !== undefined
      && prevBucket !== liveWidthBucket
    const restoredFromHidden = prevRevision !== remeasureRevision
    const itemsChanged = prevItems !== items
    if (!widthBucketChanged && !restoredFromHidden && !itemsChanged) return

    const connectedNodes = Array.from(virtualizer.elementsCache.values())
      .filter((node) => node.isConnected)
      .sort((a, b) => virtualizer.indexFromElement(a) - virtualizer.indexFromElement(b))

    if (widthBucketChanged || restoredFromHidden) {
      const observedRect = virtualizer.scrollRect
      const hasObservedRect = Boolean(observedRect && observedRect.width > 0 && observedRect.height > 0)
      let rootWidth = hasObservedRect ? observedRect!.width : 0
      let rootHeight = hasObservedRect ? observedRect!.height : 0
      const root = getScrollElement()
      if (!root) {
        wasHiddenRef.current = true
        return
      }
      if (!hasObservedRect) {
        rootWidth = root.clientWidth
        rootHeight = root.clientHeight
      }
      if (rootWidth <= 0 || rootHeight <= 0) {
        wasHiddenRef.current = true
        return
      }

      // Pure read phase before virtualizer.measure() / measureElement() writes
      // eliminates interleaved Read-Write forced synchronous layouts on width resize.
      const preReadEntry = pendingResizePremeasureRef.current
      const preRead = preReadEntry && preReadEntry.bucket === liveWidthBucket ? preReadEntry.sizes : null
      pendingResizePremeasureRef.current = null
      const premeasuredSizes = new Map<HTMLElement, number>()
      const nodesToMeasure: HTMLElement[] = []
      for (let i = 0; i < connectedNodes.length; i += 1) {
        const node = connectedNodes[i]!
        if (!node.isConnected) continue
        if (preRead?.has(node)) {
          premeasuredSizes.set(node, preRead.get(node)!)
          nodesToMeasure.push(node)
          continue
        }
        const idx = virtualizer.indexFromElement(node)
        const item = Number.isInteger(idx) ? items[idx] : undefined
        if (isHiddenLeadingItem(item)) { premeasuredSizes.set(node, 0); nodesToMeasure.push(node); continue }
        const liveSize = readCommunityVirtualizerElementSize(node, undefined, virtualizer)
        if (liveSize > 0) { premeasuredSizes.set(node, liveSize); nodesToMeasure.push(node) }
      }

      isRemeasuringRef.current = true
      premeasuredBatchRef.current = { sizes: premeasuredSizes, scrollWidth: rootWidth, scrollVisible: true }
      try {
        virtualizer.measure()
        for (let i = 0; i < nodesToMeasure.length; i += 1) {
          const node = nodesToMeasure[i]!
          if (!node.isConnected) continue
          virtualizer.measureElement(node)
        }
        flushPendingMeasured()
      } finally {
        premeasuredBatchRef.current = null
        isRemeasuringRef.current = false
      }

      const nextTotalSize = virtualizer.getTotalSize()
      if (lastTotalSizeRef.current !== nextTotalSize) {
        lastTotalSizeRef.current = nextTotalSize
        scrollBridgeControlRef.current?.notifyTotalSizeChanged({ defer: true })
      }
      return
    }

    // Pure JS equivalence filter before touching root.clientWidth/clientHeight
    // avoids forced synchronous layouts when items gets a new array identity
    // without layout-affecting row changes.
    const prevItemsByKey = new Map<string, FlatItem>()
    for (let i = 0; i < prevItems.length; i += 1) {
      const prevItem = prevItems[i]!
      prevItemsByKey.set(prevItem.key, prevItem)
    }

    const candidateNodes: Array<{ node: HTMLElement; index: number; key: string | number | bigint; item: FlatItem }> = []
    const mountedCandidateKeys = new Set<string>()
    for (let i = 0; i < connectedNodes.length; i += 1) {
      const node = connectedNodes[i]!
      const index = virtualizer.indexFromElement(node)
      if (!Number.isInteger(index) || index < 0 || index >= items.length) continue
      const item = items[index]!
      const key = virtualizer.options.getItemKey(index)
      if (virtualizer.elementsCache.get(key) !== node) continue
      const prevItem = prevItemsByKey.get(item.key)
      // Newly mounted rows (!prevItem) were already handled by the mount batch
      // effect above; this pass only re-measures existing rows whose layout inputs changed.
      if (!prevItem || isFlatItemLayoutEquivalent(prevItem, item)) continue
      candidateNodes.push({ node, index, key, item })
      mountedCandidateKeys.add(item.key)
    }

    let unmountedLeadingChanged = false
    const firstItem = items[0]
    if (firstItem?.kind === "leading" && !mountedCandidateKeys.has(firstItem.key)) {
      const prevLeading = prevItemsByKey.get(firstItem.key)
      if (prevLeading && !isFlatItemLayoutEquivalent(prevLeading, firstItem)) {
        virtualizer.itemSizeCache.delete(firstItem.key)
        virtualizer.resizeItem(0, virtualizer.options.estimateSize(0))
        unmountedLeadingChanged = true
      }
    }
    if (candidateNodes.length === 0) {
      if (unmountedLeadingChanged) flushTotalSizeNotification(virtualizer)
      return
    }

    const root = getScrollElement()
    const rootWidth = root ? root.clientWidth : 0
    const rootHeight = root ? root.clientHeight : 0
    if (!root || rootWidth <= 0 || rootHeight <= 0) {
      wasHiddenRef.current = true
      if (unmountedLeadingChanged) flushTotalSizeNotification(virtualizer)
      return
    }

    const changedNodes: HTMLElement[] = []
    const changedSizes = new Map<HTMLElement, number>()
    for (let i = 0; i < candidateNodes.length; i += 1) {
      const { node, index, key, item } = candidateNodes[i]!
      const cachedSize = virtualizer.itemSizeCache.get(key) ?? virtualizer.measurementsCache[index]?.size
      const hiddenLeading = isHiddenLeadingItem(item)
      const liveSize = hiddenLeading ? 0 : readCommunityVirtualizerElementSize(node, undefined, virtualizer)
      if ((hiddenLeading || liveSize > 0) && cachedSize !== liveSize) {
        changedNodes.push(node)
        changedSizes.set(node, liveSize)
      }
    }
    if (changedNodes.length === 0) {
      if (unmountedLeadingChanged) flushTotalSizeNotification(virtualizer)
      return
    }

    suppressSizeNotifyRef.current = true
    premeasuredBatchRef.current = { sizes: changedSizes, scrollWidth: rootWidth, scrollVisible: true }
    try {
      for (let i = 0; i < changedNodes.length; i += 1) {
        const node = changedNodes[i]!
        if (!node.isConnected) continue
        virtualizer.measureElement(node)
      }
      flushPendingMeasured()
    } finally {
      premeasuredBatchRef.current = null
      suppressSizeNotifyRef.current = false
    }
    flushTotalSizeNotification(virtualizer)
  }, [flushPendingMeasured, flushTotalSizeNotification, getScrollElement, items, remeasureRevision, viewportWidthBucket, virtualizer])

  useLayoutEffect(() => {
    if (!bridgeProxy) return
    const getMeasurements = () => {
      virtualizer.getTotalSize()
      return virtualizer.measurementsCache
    }
    const liveBridge: VirtualizerScrollBridge = {
      getTotalSize: () => virtualizer.getTotalSize(),
      getListTopOffset: () => {
        const h = virtualizer.scrollRect?.height
        const viewportHeight = h && h > 0 ? h : (getScrollElement()?.clientHeight ?? 0)
        return viewportHeight > 0 ? Math.max(0, viewportHeight - virtualizer.getTotalSize()) : 0
      },
      getViewportHeight: () => (virtualizer.scrollRect?.height && virtualizer.scrollRect.height > 0 ? virtualizer.scrollRect.height : null),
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
        if (syncOffsetCbRef.current) { lastSyncedOffsetRef.current = null; syncOffsetCbRef.current(offset, false) }
        else lastSyncedOffsetRef.current = offset
      },
      setTransientPinKeys: (keys) => {
        const next = keys.length === 0 ? EMPTY_KEYS : [...keys]
        setExplicitTransientPins((prev) => (areStringArraysEqual(prev, next) ? prev : next))
      },
      hasWarmObservedRect: () => (initialObserved.hasObserved || hasObservedInitialRectRef.current) && typeof ResizeObserver !== "undefined",
      syncObservedRect: (width, height) => {
        if (width <= 0 || height <= 0) return
        heightCacheRef.current.recordObservedScrollRect?.(scopeKeyRef.current, width, height)
        const nextBucket = heightCacheRef.current.normalizeViewportWidthBucket(width)
        if (viewportWidthBucketRef.current !== nextBucket) {
          viewportWidthBucketRef.current = nextBucket
          setScrollElementAttached(true)
          setViewportWidthBucket((prev) => { if (prev === nextBucket) { setRemeasureRevision((rev) => rev + 1); return prev } return nextBucket })
        }
      },
    }
    bridgeProxy.attach(liveBridge)
    return () => { bridgeProxy.attach(null) }
  }, [bridgeProxy, getScrollElement, initialObserved.hasObserved, virtualizer])

  return { virtualizer, measureRowElement }
}
