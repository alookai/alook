import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { elementScroll, measureElement, observeElementRect, type Rect, type Virtualizer } from "@tanstack/react-virtual"
import type { FlatItem } from "@/lib/community/messages/message-list-items"

export const COMMUNITY_VIRTUALIZER_REACT_OPTIONS = {
  useFlushSync: false,
  directDomUpdates: true,
} as const

export type MeasuredCommunityVirtualizerElement = {
  size: number
  measured: boolean
}

export function isHiddenLeadingItem(item: FlatItem | undefined): boolean {
  return Boolean(item?.kind === "leading" && (item.hidden || item.leadingState === "hidden"))
}

export function readCommunityVirtualizerElementSize<TScrollElement extends Element, TItemElement extends Element>(
  element: TItemElement,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<TScrollElement, TItemElement>,
): number {
  const horizontal = Boolean(instance.options.horizontal)
  const box = entry?.borderBoxSize?.[0]
  if (box) {
    return Math.round(box[horizontal ? "inlineSize" : "blockSize"])
  }
  const prop = horizontal ? "offsetWidth" : "offsetHeight"
  const raw = (element as unknown as Record<string, unknown>)[prop]
  if (typeof raw === "number") {
    return raw
  }
  return measureElement(element, entry, instance)
}

export function measureCommunityVirtualizerElementWithStatus<TScrollElement extends Element, TItemElement extends Element>(
  element: TItemElement,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<TScrollElement, TItemElement>,
): MeasuredCommunityVirtualizerElement {
  const live = readCommunityVirtualizerElementSize(element, entry, instance)
  if (live > 0) return { size: live, measured: true }
  const index = Number(element.getAttribute(instance.options.indexAttribute))
  return {
    size: Number.isFinite(index) ? instance.options.estimateSize(index) : live,
    measured: false,
  }
}

export function measureCommunityVirtualizerElement<TScrollElement extends Element, TItemElement extends Element>(
  element: TItemElement,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<TScrollElement, TItemElement>,
) {
  return measureCommunityVirtualizerElementWithStatus(element, entry, instance).size
}

export function measureCommunityVirtualizerElementFromResizeObserver<
  TScrollElement extends Element,
  TItemElement extends Element,
>(
  element: TItemElement,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<TScrollElement, TItemElement>,
): number {
  const horizontal = Boolean(instance.options.horizontal)
  const box = entry?.borderBoxSize?.[0]
  if (box) {
    const live = Math.round(box[horizontal ? "inlineSize" : "blockSize"])
    if (live > 0) return live
  }
  if (typeof ResizeObserver !== "undefined") {
    const index = Number(element.getAttribute(instance.options.indexAttribute))
    if (Number.isFinite(index)) {
      const cached = instance.itemSizeCache.get(instance.options.getItemKey(index))
      if (cached !== undefined && cached > 0) return cached
      return instance.options.estimateSize(index)
    }
  }
  return measureCommunityVirtualizerElement(element, entry, instance)
}

export function observeCommunityVirtualizerRect<TScrollElement extends Element, TItemElement extends Element>(
  instance: Virtualizer<TScrollElement, TItemElement>,
  cb: (rect: Rect) => void,
  onRawRect?: (rect: Rect) => void,
) {
  const fallback = instance.options.initialRect
  return observeElementRect(instance, (rect) => {
    onRawRect?.(rect)
    if (rect.height <= 0 && fallback && fallback.height > 0) {
      cb({ width: rect.width > 0 ? rect.width : fallback.width, height: fallback.height })
      return
    }
    cb(rect)
  })
}

export function observeCommunityVirtualizerRectFromResizeObserver<TScrollElement extends Element, TItemElement extends Element>(
  instance: Virtualizer<TScrollElement, TItemElement>,
  cb: (rect: Rect) => void,
  onRawRect?: (rect: Rect) => void,
) {
  const element = instance.scrollElement
  const targetWindow = instance.targetWindow
  const fallback = instance.options.initialRect
  if (!element || !targetWindow?.ResizeObserver || !fallback || fallback.height <= 0) {
    return observeCommunityVirtualizerRect(instance, cb, onRawRect)
  }
  let last = fallback
  cb(fallback)
  const observer = new targetWindow.ResizeObserver((entries) => {
    const box = entries[0]?.contentRect
    const rawRect = box
      ? { width: Math.round(box.width), height: Math.round(box.height) }
      : { width: Math.round(element.clientWidth), height: Math.round(element.clientHeight) }
    onRawRect?.(rawRect)
    const effective = rawRect.height <= 0
      ? { width: rawRect.width > 0 ? rawRect.width : fallback.width, height: fallback.height }
      : rawRect
    if (effective.width !== last.width || effective.height !== last.height) {
      last = effective
      cb(effective)
    }
  })
  observer.observe(element)
  return () => observer.disconnect()
}

/**
 * Defers returning a virtualizer scroll element by one animation frame so
 * `@tanstack/virtual-core`'s `_willUpdate` skips its unconditional synchronous
 * `_elementMaxScrollOffset()` (`scrollHeight - clientHeight`) read during the
 * initial mount `useLayoutEffect` (for example while an enclosing Sheet opens).
 * Frame 1 still renders visible rows immediately from `initialRect`, and the
 * virtualizer attaches scroll/ResizeObserver listeners on the next frame once
 * browser layout is already clean.
 */
export function useDeferredVirtualizerScrollElement<T extends Element>(
  scrollRef: RefObject<T | null>,
): () => T | null {
  const [ready, setReady] = useState(() => typeof ResizeObserver === "undefined")
  useEffect(() => {
    if (ready) return
    const id = requestAnimationFrame(() => setReady(true))
    return () => cancelAnimationFrame(id)
  }, [ready])
  return useCallback(() => (ready ? scrollRef.current : null), [ready, scrollRef])
}

/**
 * On initial mount, Virtualizer._willUpdate calls _scrollToOffset(0) on a fresh
 * scroll container already at top (scrollOffset null/0). Skip that no-op scrollTo(0)
 * to avoid a ~16-20ms forced UpdateLayoutTree + Layout during channel/sheet open.
 */
export function scrollCommunityVirtualizerElement<TScrollElement extends Element, TItemElement extends Element>(
  offset: number,
  options: { adjustments?: number; behavior?: ScrollBehavior },
  instance: Virtualizer<TScrollElement, TItemElement>,
): void {
  if (
    offset === 0
    && !options.adjustments
    && (instance.scrollOffset === null || instance.scrollOffset === 0)
    && (instance.scrollElement?.scrollTop ?? 0) === 0
  ) {
    return
  }
  elementScroll(offset, options, instance)
}

/**
 * Re-measures a virtualizer after an in-place item reorder (e.g. pinning or
 * unpinning a DM) so cached item positions update immediately without forcing
 * an extra measure pass on initial mount.
 */
export function useVirtualizerOrderMeasure<TScrollElement extends Element, TItemElement extends Element>(
  virtualizer: Virtualizer<TScrollElement, TItemElement>,
  orderKey: string,
): void {
  const prevOrderKeyRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (prevOrderKeyRef.current !== null && prevOrderKeyRef.current !== orderKey) {
      virtualizer.measure()
      for (const node of virtualizer.elementsCache.values()) {
        if (node.isConnected) virtualizer.measureElement(node)
      }
    }
    prevOrderKeyRef.current = orderKey
  }, [orderKey, virtualizer])
}

export function readVirtualizerHoldOffset<TScrollElement extends Element, TItemElement extends Element>(
  instance: Virtualizer<TScrollElement, TItemElement>,
): number {
  const first = instance.getVirtualItems()[0]
  if (!first) return 0
  const raw = instance.measurementsCache[first.index]
  return raw && raw.key === first.key ? raw.start - first.start : 0
}

export function prepositionCommitVirtualRow<TScrollElement extends Element>(
  instance: Virtualizer<TScrollElement, HTMLElement>,
  node: HTMLElement,
): void {
  const idx = Number(node.getAttribute(instance.options.indexAttribute))
  const measurement = Number.isInteger(idx) ? instance.measurementsCache[idx] : undefined
  if (!measurement || measurement.key !== instance.options.getItemKey(idx)) return
  const hold = readVirtualizerHoldOffset(instance)
  const nextTop = `${measurement.start - hold - instance.options.scrollMargin}px`
  if (node.style.top !== nextTop) node.style.top = nextTop
}

export function syncVirtualizerHoldPositions<TScrollElement extends Element>(
  instance: Virtualizer<TScrollElement, HTMLElement>,
  nodes: readonly HTMLElement[],
): void {
  const hold = readVirtualizerHoldOffset(instance)
  if (hold === 0) return
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!
    if (!node.isConnected) continue
    const idx = instance.indexFromElement(node)
    const item = Number.isInteger(idx) ? instance.measurementsCache[idx] : undefined
    if (!item || item.key !== instance.options.getItemKey(idx)) continue
    const nextTop = `${item.start - hold - instance.options.scrollMargin}px`
    if (node.style.top !== nextTop) node.style.top = nextTop
  }
}

export function invalidateVirtualizerMeasurements<TScrollElement extends Element, TItemElement extends Element>(
  instance: Virtualizer<TScrollElement, TItemElement>,
  getItemKey: (index: number) => string | number | bigint,
): void {
  instance.setOptions({
    ...instance.options,
    getItemKey: (index) => getItemKey(index),
  })
}

export function pruneDisconnectedItemKeys<TScrollElement extends Element>(
  instance: Virtualizer<TScrollElement, HTMLElement>,
  trackedKeys: Set<string>,
): void {
  for (const key of trackedKeys) {
    if (!instance.elementsCache.get(key)?.isConnected) {
      instance.itemSizeCache.delete(key)
      trackedKeys.delete(key)
    }
  }
}

export function premeasureConnectedVirtualNodes<TScrollElement extends Element>(
  instance: Virtualizer<TScrollElement, HTMLElement>,
  connectedNodes: readonly HTMLElement[],
  isZeroSizeIndex: (index: number) => boolean,
): { sizes: Map<HTMLElement, number>; nodes: HTMLElement[] } {
  const sizes = new Map<HTMLElement, number>()
  const nodes: HTMLElement[] = []
  for (const node of connectedNodes) {
    const idx = instance.indexFromElement(node)
    const zeroSize = Number.isInteger(idx) && isZeroSizeIndex(idx)
    const liveSize = zeroSize ? 0 : readCommunityVirtualizerElementSize(node, undefined, instance)
    if (zeroSize || liveSize > 0) {
      sizes.set(node, liveSize)
      nodes.push(node)
    }
  }
  return { sizes, nodes }
}

export function reconcileUnmountedBucketSizes<TScrollElement extends Element>(
  instance: Virtualizer<TScrollElement, HTMLElement>,
  mountedNodes: readonly HTMLElement[],
  resolveCachedSize: (index: number) => number | undefined,
  preserveUnmeasured = true,
): boolean {
  const mountedKeys = new Set(mountedNodes.map((node) => instance.options.getItemKey(instance.indexFromElement(node))))
  const measurements = instance.measurementsCache
  let invalidated = false
  for (let i = 0; i < measurements.length; i += 1) {
    const measurement = measurements[i]!
    if (mountedKeys.has(measurement.key)) {
      if (measurement.size > 0 && !instance.itemSizeCache.has(measurement.key)) {
        instance.itemSizeCache.set(measurement.key, measurement.size)
      }
      continue
    }
    const cached = resolveCachedSize(i)
    if (cached !== undefined && cached > 0) {
      if ((instance.itemSizeCache.get(measurement.key) ?? measurement.size) !== cached) {
        instance.itemSizeCache.set(measurement.key, cached)
        invalidated = true
      }
    } else if (!instance.itemSizeCache.has(measurement.key)) {
      if (preserveUnmeasured && measurement.size > 0) instance.itemSizeCache.set(measurement.key, measurement.size)
      else invalidated = true
    }
  }
  return invalidated
}
