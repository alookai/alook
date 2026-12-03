import { measureElement, observeElementRect, type Rect, type Virtualizer } from "@tanstack/react-virtual"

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
