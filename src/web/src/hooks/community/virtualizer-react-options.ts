import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { elementScroll, measureElement, observeElementRect, type Rect, type Virtualizer } from "@tanstack/react-virtual"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import { resolveItemCacheKey as defaultResolveItemCacheKey } from "@/lib/community/messages/message-list-height-key"

export type MessageListHeightCacheAdapter = {
  normalizeViewportWidthBucket: (viewportWidth?: number) => number
  recordMeasuredItemSize: (scopeKey: string, itemKey: string, size: number, viewportWidth?: number) => void
  resolveItemSize: (scopeKey: string, item: FlatItem, viewportWidth?: number) => number
  resolveItemCacheKey?: (item: FlatItem) => string | null
  getCachedItemSize?: (scopeKey: string, itemKey: string, viewportWidth?: number) => number | undefined
  getInitialObservedScrollRect?: (scopeKey: string) => { width: number; height: number; exact?: boolean } | null
  recordObservedScrollRect?: (scopeKey: string, width: number, height: number) => void
}

export function isHiddenLeadingItem(item: FlatItem | undefined): boolean {
  return Boolean(item?.kind === "leading" && (item.hidden || item.leadingState === "hidden"))
}

export function areStringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export function resolveVirtualItemCacheKey(cache: MessageListHeightCacheAdapter, item: FlatItem): string | null {
  return (cache.resolveItemCacheKey ?? defaultResolveItemCacheKey)(item)
}

export function hasCachedTailMessage(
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
      const cacheKey = resolveVirtualItemCacheKey(heightCache, item)
      return cacheKey !== null && getCached(scopeKey, cacheKey, widthBucket) !== undefined
    }
  }
  return false
}

export const COMMUNITY_VIRTUALIZER_REACT_OPTIONS = {
  useFlushSync: false,
  directDomUpdates: true,
} as const

export type MeasuredCommunityVirtualizerElement = {
  size: number
  measured: boolean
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
