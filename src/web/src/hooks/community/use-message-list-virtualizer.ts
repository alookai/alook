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
import { useAnimationFrameStage } from "@/hooks/use-deferred-mount"
import type { ScrollBridgeControl } from "./use-conversation-scroll"
import {
  createVirtualizerBridgeProxy,
  findFirstVirtualMessageAtOrBelow,
  findLastVirtualIndexAbove,
  type VirtualizerBridgeProxy,
  type VirtualizerItemBounds,
  type VirtualizerScrollBridge,
} from "./use-conversation-scroll-geometry"

export { createVirtualizerBridgeProxy, type VirtualizerBridgeProxy }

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

const COMPACT_INITIAL_STEPS = [2, 6] as const
const MESSAGE_LIST_OVERSCAN = 8
const COMPACT_MESSAGE_LIST_OVERSCAN = 2
const MESSAGE_LIST_INITIAL_RECT = { width: 640, height: 800 } as const
const EMPTY_INDICES: readonly number[] = []
const EMPTY_KEYS: readonly string[] = []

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
  hasExplicitJumpTarget?: boolean
  deferWarmScrollAttach?: boolean
  deferInitialRowRead?: boolean
  compactOverscan?: boolean
}

function areStringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function isFlatItemLayoutEquivalent(prev: FlatItem, next: FlatItem): boolean {
  if (prev === next) return true
  if (prev.kind !== next.kind || prev.key !== next.key) return false
  switch (prev.kind) {
    case "message":
      return next.kind === "message"
        && prev.m === next.m
        && prev.chainRole === next.chainRole
        && Boolean(prev.hasBotTask) === Boolean(next.hasBotTask)
        && prev.paddingTop === next.paddingTop
        && prev.paddingBottom === next.paddingBottom
    case "leading":
      return next.kind === "leading"
        && Boolean(prev.hidden) === Boolean(next.hidden)
        && (prev.leadingState ?? (prev.hidden ? "hidden" : "hero")) === (next.leadingState ?? (next.hidden ? "hidden" : "hero"))
    case "trailing":
      return next.kind === "trailing"
    case "divider":
      return next.kind === "divider" && prev.dateLabel === next.dateLabel && prev.newDivider === next.newDivider
    case "private_event":
      return next.kind === "private_event" && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
    case "private_event_fold":
      return next.kind === "private_event_fold" && prev.count === next.count && prev.expanded === next.expanded
        && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
    case "bot_error_fold":
      return next.kind === "bot_error_fold" && prev.count === next.count && prev.expanded === next.expanded
        && prev.collapseAll === next.collapseAll && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
    case "message_chain_fold":
      return next.kind === "message_chain_fold" && prev.count === next.count && prev.expanded === next.expanded
        && prev.participants.length === next.participants.length
        && prev.replyTo?.id === next.replyTo?.id && prev.replyTo?.text === next.replyTo?.text
        && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
  }
}

export type UseMessageListVirtualizerResult = {
  virtualizer: ReactVirtualizer<HTMLDivElement, HTMLElement>
  measureRowElement: (node: HTMLElement | null) => void
}

function resolveItemCacheKey(cache: MessageListHeightCacheAdapter, item: FlatItem): string | null {
  return (cache.resolveItemCacheKey ?? defaultResolveItemCacheKey)(item)
}

function hasCachedTailMessage(
  items: readonly FlatItem[],
  heightCache: MessageListHeightCacheAdapter,
  scopeKey: string,
  widthBucket: number | undefined,
): boolean {
  const getCached = heightCache.getCachedItemSize
  if (widthBucket === undefined || !getCached) return false
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item?.kind === "message") {
      const cacheKey = resolveItemCacheKey(heightCache, item)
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
  hasExplicitJumpTarget = hasInitialPositionTarget,
  deferWarmScrollAttach = true,
  deferInitialRowRead = false,
  compactOverscan = false,
}: UseMessageListVirtualizerOptions): UseMessageListVirtualizerResult {
  const scopeObserved = useMemo(() => {
    const observed = heightCache.getInitialObservedScrollRect?.(scopeKey) ?? null
    return {
      hasObserved: observed !== null,
      exact: observed !== null && observed.exact !== false,
      rect: observed ? { width: observed.width, height: observed.height } : MESSAGE_LIST_INITIAL_RECT,
      widthBucket: observed ? heightCache.normalizeViewportWidthBucket(observed.width) : undefined,
    }
  }, [heightCache, scopeKey])
  const [viewportWidthBucket, setViewportWidthBucket] = useState<number | undefined>(scopeObserved.widthBucket)
  const [remeasureRevision, setRemeasureRevision] = useState(0)
  const [explicitTransientPins, setExplicitTransientPins] = useState<readonly string[]>(EMPTY_KEYS)
  const { stage: compactStage } = useAnimationFrameStage(scopeKey, COMPACT_INITIAL_STEPS.length, compactOverscan)
  const compactInitialRowLimit = compactStage < COMPACT_INITIAL_STEPS.length ? COMPACT_INITIAL_STEPS[compactStage]! : null
  const hasWarmTailCache = useMemo(
    () => scopeObserved.exact
      && !hasInitialPositionTarget
      && hasCachedTailMessage(items, heightCache, scopeKey, scopeObserved.widthBucket),
    [heightCache, hasInitialPositionTarget, items, scopeKey, scopeObserved.exact, scopeObserved.widthBucket],
  )
  const [coldDesktopSwitchOnMount] = useState(
    () => deferInitialRowRead && !compactOverscan && !scopeObserved.exact && scopeObserved.hasObserved && !hasExplicitJumpTarget,
  )
  const shouldDeferWarmOverscan = !compactOverscan && (
    hasWarmTailCache
    || coldDesktopSwitchOnMount
    || (scopeObserved.hasObserved
      ? scopeObserved.rect.width < 640
      : typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth < 640)
  )
  // Defer scrollElement attach (0 -> 1 after 1 rAF+paint, else 2 rAFs), then expand overscan (1 -> 2) in rAF #2 (registered before parent ScrollArea, guarded on attach).
  const [scrollAttachDeferred] = useState(() => deferWarmScrollAttach && (scopeObserved.exact || coldDesktopSwitchOnMount) && !hasExplicitJumpTarget && typeof ResizeObserver !== "undefined")
  const [deferOverscanOnAttach] = useState(() => shouldDeferWarmOverscan)
  const [warmStage, setWarmStage] = useState<0 | 1 | 2>(() => (scrollAttachDeferred ? 0 : 2))
  const deferredScrollAttachRef = useRef(scrollAttachDeferred)
  const coldSwitchExpandedRef = useRef(false)
  const scrollElementReady = warmStage >= 1 || (coldDesktopSwitchOnMount ? hasExplicitJumpTarget : hasInitialPositionTarget)
  const { stage: coldWarmOverscanStage } = useAnimationFrameStage(scopeKey, 2, !compactOverscan && !scrollAttachDeferred, !shouldDeferWarmOverscan)
  const warmSwitchOverscanReady = compactOverscan
    ? compactInitialRowLimit === null
    : (!shouldDeferWarmOverscan || (scrollAttachDeferred ? warmStage >= 2 : coldWarmOverscanStage >= 2))
  useEffect(() => {
    if (!scrollAttachDeferred) return
    let attached = false
    let missedFrame2 = false
    let frame2Id: number | null = null
    let timerId: ReturnType<typeof setTimeout> | null = null
    const advanceStage = (next: 1 | 2) => setWarmStage((prev) => (prev >= next ? prev : next))
    const armAttach = (next: 1 | 2) => {
      timerId = setTimeout(() => {
        timerId = null
        attached = true
        advanceStage(next)
        if (next === 1 && missedFrame2) frame2Id = requestAnimationFrame(() => { frame2Id = null; advanceStage(2) })
      }, 0)
    }
    const frame1Id = requestAnimationFrame(() => {
      if (deferOverscanOnAttach) {
        armAttach(1)
        frame2Id = requestAnimationFrame(() => { frame2Id = null; if (attached) advanceStage(2); else missedFrame2 = true })
      } else {
        frame2Id = requestAnimationFrame(() => { frame2Id = null; armAttach(2) })
      }
    })
    return () => {
      cancelAnimationFrame(frame1Id)
      if (frame2Id !== null) cancelAnimationFrame(frame2Id)
      if (timerId !== null) clearTimeout(timerId)
    }
  }, [deferOverscanOnAttach, scrollAttachDeferred])
  const getVirtualizerScrollElement = useCallback(() => (scrollElementReady ? getScrollElement() : null), [getScrollElement, scrollElementReady])
  const syncOffsetCbRef = useRef<((offset: number, isScrolling: boolean) => void) | null>(null)
  const lastSyncedOffsetRef = useRef<number | null>(null)
  const scrollBridgeControlRef = useRef<ScrollBridgeControl | undefined>(scrollBridgeControl)
  const itemsRef = useRef<FlatItem[]>(items)
  const scopeKeyRef = useRef<string>(scopeKey)
  const viewportWidthBucketRef = useRef<number | undefined>(scopeObserved.widthBucket)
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
  const pendingEstimatedKeysRef = useRef<Set<string | number>>(new Set())
  const resolvingEstimatedKeyRef = useRef<string | number | null>(null)
  const measuredScopeKeyRef = useRef<string | null>(null)
  const hadPreviousScopeRef = useRef(false)
  const premeasuredBatchRef = useRef<{
    sizes: Map<HTMLElement, number>
    estimated?: Set<HTMLElement>
    scrollWidth: number
    scrollVisible: boolean
  } | null>(null)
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
    const addIndex = (idx: number | undefined) => { if (idx !== undefined) set.add(idx) }
    for (const id of pinnedMessageIds) if (id) addIndex(byId.get(id))
    for (const token of [transientPinKey, ...explicitTransientPins]) if (token) addIndex(byKey.get(token) ?? byId.get(token))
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

  const commitWidthBucket = useCallback((nextBucket: number) => {
    setViewportWidthBucket(nextBucket)
    if (prevWidthBucketRef.current === nextBucket) setRemeasureRevision((rev) => rev + 1)
  }, [])

  const readScrollViewportRect = useCallback(
    (instance: Virtualizer<HTMLDivElement, HTMLElement>, preferObserved = true) => {
      const observed = preferObserved ? instance.scrollRect : null
      if (observed && observed.width > 0 && observed.height > 0) {
        return { width: observed.width, height: observed.height, observed, hasObservedRect: true, visible: true }
      }
      const root = getScrollElement()
      const width = root ? root.clientWidth : 0
      const height = root ? root.clientHeight : 0
      return { width, height, observed: null, hasObservedRect: false, visible: !root || (width > 0 && height > 0) }
    },
    [getScrollElement],
  )

  const applyPremeasuredBatch = useCallback(
    (
      instance: Virtualizer<HTMLDivElement, HTMLElement>,
      nodes: readonly HTMLElement[],
      batch: NonNullable<typeof premeasuredBatchRef.current>,
      options: { remeasuring?: boolean; beforeMeasure?: () => void } = {},
    ) => {
      const { remeasuring = false, beforeMeasure } = options
      if (remeasuring) isRemeasuringRef.current = true
      else suppressSizeNotifyRef.current = true
      premeasuredBatchRef.current = batch
      try {
        beforeMeasure?.()
        for (let i = 0; i < nodes.length; i += 1) {
          const node = nodes[i]!
          if (node.isConnected) instance.measureElement(node)
        }
        flushPendingMeasured()
      } finally {
        premeasuredBatchRef.current = null
        if (remeasuring) isRemeasuringRef.current = false
        else suppressSizeNotifyRef.current = false
      }
    },
    [flushPendingMeasured],
  )

  const shouldAdjustItemSizeChange = useCallback(
    (item: VirtualItem, delta: number, instance?: Virtualizer<HTMLDivElement, HTMLElement>) => {
      const resolvingKey = resolvingEstimatedKeyRef.current
      resolvingEstimatedKeyRef.current = null
      if (isRemeasuringRef.current) return false
      const isInitialEstimateResolution = resolvingKey !== null && resolvingKey === item.key
      return scrollBridgeControlRef.current?.shouldAdjustScrollPositionOnItemSizeChange(item, delta, instance?.scrollOffset, isInitialEstimateResolution) ?? false
    },
    [],
  )

  const measureElement = useCallback(
    (
      element: HTMLElement,
      entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLDivElement, HTMLElement>,
    ) => {
      resolvingEstimatedKeyRef.current = null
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
        if (item && pendingEstimatedKeysRef.current.delete(item.key)) {
          resolvingEstimatedKeyRef.current = item.key
        }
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
        const skipHeightCache = Boolean(element.querySelector('[data-memory-update-expanded="true"]'))
        if (scrollVisible && item && size > 0 && !skipHeightCache) {
          const cacheKey = resolveItemCacheKey(heightCacheRef.current, item)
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
        if (willRemeasure) commitWidthBucket(nextBucket)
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
      if (scopeObserved.hasObserved && element && targetWindow?.ResizeObserver) {
        let lastDeliveredWidth = scopeObserved.rect.width
        let lastDeliveredHeight = scopeObserved.rect.height
        hasObservedInitialRectRef.current = true
        prevWidthBucketRef.current = scopeObserved.widthBucket
        cb(scopeObserved.rect)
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
        return () => observer.disconnect()
      }

      return observeCommunityVirtualizerRect(instance, cb, handleRawRect)
    },
    [commitWidthBucket, scopeObserved],
  )

  const initialOffset = useCallback(() => {
    const currentTop = scrollElementReady ? (getScrollElement()?.scrollTop ?? 0) : 0
    const widthBucket = scopeObserved.widthBucket
    if (currentTop > 0 || items.length === 0 || widthBucket === undefined) return currentTop
    const mountAtTail = coldDesktopSwitchOnMount
      ? !hasExplicitJumpTarget
      : (!hasInitialPositionTarget && hasCachedTailMessage(items, heightCache, scopeKey, widthBucket))
    if (!mountAtTail) return 0
    // Mount warm scopes and cold desktop tail switches directly at the bottom.
    let total = tailPaddingEnd
    for (let i = 0; i < items.length; i += 1) total += heightCache.resolveItemSize(scopeKey, items[i]!, widthBucket)
    return Math.max(0, total - scopeObserved.rect.height)
  }, [coldDesktopSwitchOnMount, getScrollElement, hasExplicitJumpTarget, hasInitialPositionTarget, heightCache, scopeObserved, items, scopeKey, scrollElementReady, tailPaddingEnd])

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
      const wasDeferredScrollAttach = deferredScrollAttachRef.current
      if (scrollEl) deferredScrollAttachRef.current = false
      const syncInitialOffset = (nextOffset: number) => {
        if (instance.scrollOffset === null || Math.abs(instance.scrollOffset - nextOffset) > 0.5) {
          cb(nextOffset, false)
        }
      }
      if (pendingOffset !== null) {
        if (wasDeferredScrollAttach && coldDesktopSwitchOnMount) {
          // Defer cold tail offset refinement out of _willUpdate so directDomUpdates
          // does not dirty inline row styles right before _elementMaxScrollOffset().
          queueMicrotask(() => {
            if (syncOffsetCbRef.current === cb) syncInitialOffset(pendingOffset)
          })
        } else {
          syncInitialOffset(pendingOffset)
        }
      } else if (scrollEl && !isInitialTailPending && (wasDeferredScrollAttach || instance.scrollOffset === null)) {
        const shouldSyncZeroFromDeferredAttach = wasDeferredScrollAttach
          && instance.scrollOffset !== null
          && instance.scrollOffset > 0.5
        const currentTop = scrollEl.scrollTop
        if (currentTop > 0 || shouldSyncZeroFromDeferredAttach) {
          syncInitialOffset(currentTop)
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
    [coldDesktopSwitchOnMount],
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
      if (adjustment === 0 && root && Math.abs(root.scrollTop - target) <= 0.5) return
      const control = scrollBridgeControlRef.current
      if (control) control.writeFencedScrollTop(target, options.behavior)
      else if (root) root.scrollTop = target
      if (adjustment !== 0 && root) {
        const written = root.scrollTop
        if (Math.abs((instance.scrollOffset ?? offset) + adjustment - written) > 0.5) syncOffsetCbRef.current?.(written, false)
      }
    },
    [getScrollElement],
  )

  const warmTailRowLimit = useMemo(() => {
    if (!(hasWarmTailCache || coldDesktopSwitchOnMount) || warmSwitchOverscanReady) return null
    const targetHeight = scopeObserved.rect.height
    if (!Number.isFinite(targetHeight) || targetHeight <= 0 || items.length === 0) return 5
    let total = 0
    let count = 0
    for (let i = items.length - 1; i >= 0 && count < 14; i -= 1) {
      total += heightCache.resolveItemSize(scopeKey, items[i]!, viewportWidthBucket)
      count += 1
      if (count >= 5 && total >= targetHeight) break
    }
    return Math.max(5, Math.min(14, count))
  }, [coldDesktopSwitchOnMount, hasWarmTailCache, heightCache, items, scopeKey, scopeObserved.rect.height, viewportWidthBucket, warmSwitchOverscanReady])

  const frameRowLimit = (coldDesktopSwitchOnMount ? hasExplicitJumpTarget : hasInitialPositionTarget)
    ? null
    : (compactInitialRowLimit ?? warmTailRowLimit)
  const rangeExtractor = useCallback(
    (range: Range) => {
      let base: number[]
      if (frameRowLimit !== null && range.count > frameRowLimit) {
        const visibleStart = Math.max(0, range.startIndex)
        const visibleEnd = Math.min(range.count - 1, range.endIndex)
        const topAnchored = visibleStart === 0 && visibleEnd < range.count - 1
        const from = topAnchored ? visibleStart : Math.max(visibleStart, visibleEnd - frameRowLimit + 1)
        const to = topAnchored ? Math.min(visibleEnd, visibleStart + frameRowLimit - 1) : visibleEnd
        base = []
        for (let idx = from; idx <= to; idx += 1) base.push(idx)
      } else {
        base = defaultRangeExtractor(range)
      }
      if (pinnedIndexes.length === 0) return base
      const merged: number[] = []
      let i = 0
      let j = 0
      while (i < base.length && j < pinnedIndexes.length) {
        const a = base[i]!
        const b = pinnedIndexes[j]!
        if (a <= b) {
          merged.push(a)
          i += 1
          if (a === b) j += 1
        } else {
          if (b >= 0 && b < range.count) merged.push(b)
          j += 1
        }
      }
      while (i < base.length) merged.push(base[i++]!)
      while (j < pinnedIndexes.length) {
        const b = pinnedIndexes[j++]!
        if (b >= 0 && b < range.count) merged.push(b)
      }
      return merged
    },
    [frameRowLimit, pinnedIndexes],
  )

  const flushTotalSizeNotification = useCallback((instance: Virtualizer<HTMLDivElement, HTMLElement>, defer = true) => {
    const nextTotalSize = instance.getTotalSize()
    if (lastTotalSizeRef.current !== nextTotalSize) {
      lastTotalSizeRef.current = nextTotalSize
      scrollBridgeControlRef.current?.notifyTotalSizeChanged({ defer, totalSize: nextTotalSize })
    }
  }, [])

  const handleChange = useCallback((instance: Virtualizer<HTMLDivElement, HTMLElement>) => {
    flushPendingMeasured()
    if (isRemeasuringRef.current || suppressSizeNotifyRef.current || isCommittingRowsRef.current) return
    flushTotalSizeNotification(instance, scrollBridgeControlRef.current?.getMode() !== "following")
  }, [flushPendingMeasured, flushTotalSizeNotification])

  const mountMeasuredInCommitRef = useRef<WeakSet<HTMLElement> | null>(null)

  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLElement>({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    directDomUpdatesMode: "position",
    count: items.length,
    initialRect: scopeObserved.rect,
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
        if (measurement && measurement.key === virtualizer.options.getItemKey(idx)) {
          const nextTop = `${measurement.start - virtualizer.options.scrollMargin}px`
          if (node.style.top !== nextTop) node.style.top = nextTop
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
    mountMeasuredInCommitRef.current = null
    const pendingNodes = pendingMountNodesRef.current
    if (pendingNodes.length > 0) {
      pendingMountNodesRef.current = []
      const switchedScope = measuredScopeKeyRef.current !== null && measuredScopeKeyRef.current !== scopeKey
      const isFirstRowBatchForScope = measuredScopeKeyRef.current !== scopeKey
      if (isFirstRowBatchForScope) {
        if (switchedScope) hadPreviousScopeRef.current = true
        measuredScopeKeyRef.current = scopeKey
        pendingEstimatedKeysRef.current.clear()
        resolvingEstimatedKeyRef.current = null
      }
      const { width: rootWidth, observed: observedRect, hasObservedRect, visible: scrollVisible } = readScrollViewportRect(virtualizer)
      const widthBucket = viewportWidthBucketRef.current
      const getCached = heightCacheRef.current.getCachedItemSize
      const scrollOffset = virtualizer.scrollOffset
      const isDetached = scrollBridgeControlRef.current?.getMode() === "detached"
      const isSameItemsMount = !isFirstRowBatchForScope && itemsRef.current === prevItemsRef.current
      const prevLen = prevItemsRef.current.length
      const isPureTailAppend = !isFirstRowBatchForScope
        && prevLen > 0
        && itemsRef.current.length > prevLen
        && itemsRef.current[prevLen - 1]?.key === prevItemsRef.current[prevLen - 1]?.key
      const isScrollStepMount = isSameItemsMount && pendingNodes.length <= 4 && scrollOffset !== null && scrollOffset > 0 && hasObservedRect
      const isWarmMount = hasWarmTailCache || switchedScope || hadPreviousScopeRef.current || compactOverscan
      const isColdWarmupBatch = coldDesktopSwitchOnMount
        && !coldSwitchExpandedRef.current
        && isSameItemsMount
        && !isDetached
      if (isColdWarmupBatch && warmSwitchOverscanReady) coldSwitchExpandedRef.current = true
      const canDeferInitialRowRead = ((deferInitialRowRead && !hasExplicitJumpTarget) || coldDesktopSwitchOnMount) && (isFirstRowBatchForScope || isColdWarmupBatch)
      const canReuseCachedMountRead = (scopeObserved.hasObserved || switchedScope || hadPreviousScopeRef.current || hasObservedInitialRectRef.current || canDeferInitialRowRead)
        && !wasHiddenRef.current && scrollVisible && typeof ResizeObserver !== "undefined"
      const premeasuredSizes = new Map<HTMLElement, number>()
      const estimatedNodes = new Set<HTMLElement>()
      const connected: HTMLElement[] = []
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
              const cacheKey = resolveItemCacheKey(heightCacheRef.current, item)
              const cached = cacheKey !== null && widthBucket !== undefined ? getCached?.(scopeKeyRef.current, cacheKey, widthBucket) : undefined
              const m = cached === undefined && isScrollStepMount ? virtualizer.measurementsCache[idx] : undefined
              const isOffscreen = Boolean(m && (m.end <= scrollOffset! || m.start >= scrollOffset! + observedRect!.height))
              if (cached !== undefined && cached > 0) size = cached
              else if (
                (isPureTailAppend && idx >= prevLen)
                || isOffscreen
                || (isWarmMount && (isFirstRowBatchForScope || (isSameItemsMount && !isDetached)))
                || canDeferInitialRowRead
              ) {
                const existingMeasured = virtualizer.itemSizeCache.get(item.key)
                size = existingMeasured !== undefined && existingMeasured > 0
                  ? existingMeasured
                  : heightCacheRef.current.resolveItemSize(scopeKeyRef.current, item, widthBucket)
                estimatedNodes.add(node)
                pendingEstimatedKeysRef.current.add(item.key)
              }
            }
          }
        }
        premeasuredSizes.set(node, size ?? readCommunityVirtualizerElementSize(node, undefined, virtualizer))
        connected.push(node)
      }
      if (connected.length > 0) {
        mountMeasuredInCommitRef.current = new WeakSet(connected)
        applyPremeasuredBatch(virtualizer, connected, {
          sizes: premeasuredSizes,
          estimated: estimatedNodes.size > 0 ? estimatedNodes : undefined,
          scrollWidth: rootWidth,
          scrollVisible,
        })
      }
    }
    flushTotalSizeNotification(virtualizer)
  }, [applyPremeasuredBatch, coldDesktopSwitchOnMount, compactOverscan, deferInitialRowRead, flushTotalSizeNotification, hasExplicitJumpTarget, hasWarmTailCache, readScrollViewportRect, renderGeneration, scopeKey, scopeObserved.hasObserved, virtualizer, warmSwitchOverscanReady])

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
      const viewport = readScrollViewportRect(virtualizer)
      if (!getScrollElement() || viewport.width <= 0 || viewport.height <= 0) {
        wasHiddenRef.current = true
        return
      }

      // Pure read phase before measureElement() writes
      // eliminates interleaved Read-Write forced synchronous layouts on width resize.
      const premeasuredSizes = new Map<HTMLElement, number>()
      const nodesToMeasure: HTMLElement[] = []
      for (let i = 0; i < connectedNodes.length; i += 1) {
        const node = connectedNodes[i]!
        if (!node.isConnected) continue
        const idx = virtualizer.indexFromElement(node)
        const hiddenLeading = isHiddenLeadingItem(Number.isInteger(idx) ? items[idx] : undefined)
        const liveSize = hiddenLeading ? 0 : readCommunityVirtualizerElementSize(node, undefined, virtualizer)
        if (hiddenLeading || liveSize > 0) {
          premeasuredSizes.set(node, liveSize)
          nodesToMeasure.push(node)
        }
      }

      let firstBucketRestore: { index: number; size: number } | null = null
      if (widthBucketChanged) {
        const measurements = virtualizer.measurementsCache
        const getCached = heightCacheRef.current.getCachedItemSize
        for (let i = 0; i < measurements.length; i += 1) {
          const measurement = measurements[i]!
          const cacheKey = items[i] ? resolveItemCacheKey(heightCacheRef.current, items[i]!) : null
          const cached = cacheKey !== null ? getCached?.(scopeKeyRef.current, cacheKey, liveWidthBucket) : undefined
          if (cached !== undefined && cached > 0) {
            if ((virtualizer.itemSizeCache.get(measurement.key) ?? measurement.size) !== cached) {
              if (firstBucketRestore === null) firstBucketRestore = { index: i, size: cached }
              else virtualizer.itemSizeCache.set(measurement.key, cached)
            }
          } else if (measurement.size > 0 && !virtualizer.itemSizeCache.has(measurement.key)) {
            virtualizer.itemSizeCache.set(measurement.key, measurement.size)
          }
        }
      }

      applyPremeasuredBatch(
        virtualizer,
        nodesToMeasure,
        { sizes: premeasuredSizes, scrollWidth: viewport.width, scrollVisible: true },
        { remeasuring: true, beforeMeasure: firstBucketRestore ? () => virtualizer.resizeItem(firstBucketRestore.index, firstBucketRestore.size) : undefined },
      )
      flushTotalSizeNotification(virtualizer)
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
    const nextItemKeys = new Set<string>()
    for (let i = 0; i < items.length; i += 1) nextItemKeys.add(items[i]!.key)
    for (const prevKey of prevItemsByKey.keys()) {
      if (!nextItemKeys.has(prevKey)) virtualizer.itemSizeCache.delete(prevKey)
    }

    const justMeasured = mountMeasuredInCommitRef.current
    mountMeasuredInCommitRef.current = null
    const candidateNodes: Array<{ node: HTMLElement; index: number; key: string | number | bigint; item: FlatItem }> = []
    const mountedCandidateKeys = new Set<string>()
    for (let i = 0; i < connectedNodes.length; i += 1) {
      const node = connectedNodes[i]!
      if (justMeasured?.has(node)) continue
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

    let unmountedChanged = false
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!
      if (mountedCandidateKeys.has(item.key)) continue
      const prevItem = prevItemsByKey.get(item.key)
      if (prevItem && !isFlatItemLayoutEquivalent(prevItem, item)) {
        virtualizer.itemSizeCache.delete(item.key)
        virtualizer.resizeItem(i, virtualizer.options.estimateSize(i))
        unmountedChanged = true
      }
    }
    if (candidateNodes.length === 0) {
      if (unmountedChanged) flushTotalSizeNotification(virtualizer)
      return
    }

    const viewport = readScrollViewportRect(virtualizer, false)
    if (viewport.width <= 0 || viewport.height <= 0) {
      wasHiddenRef.current = true
      if (unmountedChanged) flushTotalSizeNotification(virtualizer)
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
      if (unmountedChanged) flushTotalSizeNotification(virtualizer)
      return
    }

    applyPremeasuredBatch(virtualizer, changedNodes, { sizes: changedSizes, scrollWidth: viewport.width, scrollVisible: true })
    flushTotalSizeNotification(virtualizer)
  }, [applyPremeasuredBatch, flushTotalSizeNotification, getScrollElement, items, readScrollViewportRect, remeasureRevision, viewportWidthBucket, virtualizer])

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
      findLastIndexAbove: (contentOffset) =>
        findLastVirtualIndexAbove(getMeasurements(), itemsRef.current.length, contentOffset),
      findFirstMessageAtOrBelow: (contentOffset) =>
        findFirstVirtualMessageAtOrBelow(itemsRef.current, getMeasurements(), contentOffset),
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
        if (syncOffsetCbRef.current) {
          lastSyncedOffsetRef.current = null
          syncOffsetCbRef.current(offset, false)
        } else {
          lastSyncedOffsetRef.current = offset
        }
      },
      setTransientPinKeys: (keys) => {
        const next = keys.length === 0 ? EMPTY_KEYS : [...keys]
        setExplicitTransientPins((prev) => (areStringArraysEqual(prev, next) ? prev : next))
      },
      hasWarmObservedRect: () => (scopeObserved.hasObserved || hasObservedInitialRectRef.current) && typeof ResizeObserver !== "undefined",
      syncObservedRect: (width, height) => {
        if (width <= 0 || height <= 0) return
        heightCacheRef.current.recordObservedScrollRect?.(scopeKeyRef.current, width, height)
        const nextBucket = heightCacheRef.current.normalizeViewportWidthBucket(width)
        if (viewportWidthBucketRef.current !== nextBucket) {
          viewportWidthBucketRef.current = nextBucket
          setWarmStage(2)
          commitWidthBucket(nextBucket)
        }
      },
    }
    bridgeProxy.attach(liveBridge)
    return () => {
      bridgeProxy.attach(null)
    }
  }, [bridgeProxy, commitWidthBucket, getScrollElement, scopeObserved.hasObserved, virtualizer])

  return { virtualizer, measureRowElement }
}
