import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react"
import type { VerticalScrollFade } from "@/hooks/community/use-message-block-scroll-fade"
import { trackPreviewResize } from "./html-preview-reading-anchor"

const MIN_HTML_PREVIEW_HEIGHT = 80
const MAX_HTML_PREVIEW_HEIGHT = 2000
const SCROLL_IDLE_HIDE_MS = 800
const TRACK_PADDING_PX = 2
const MIN_THUMB_HEIGHT_PX = 24
const OVERFLOW_EPSILON_PX = 1
const HTML_PREVIEW_VISIBILITY_MARGIN = "1200px 0px"

type SharedResizeEntry = {
  observer: ResizeObserver
  listeners: Set<(observedHeight?: number) => void>
  height: number
}

const containerResizeRegistry = new WeakMap<HTMLElement, SharedResizeEntry>()
const windowResizeListeners = new Set<() => void>()

function dispatchWindowResize() {
  for (const listener of windowResizeListeners) listener()
}

function readResizeObserverEntryHeight(entry: ResizeObserverEntry | undefined): number {
  if (!entry) return 0
  const box = Array.isArray(entry.contentBoxSize) ? entry.contentBoxSize[0] : entry.contentBoxSize
  const measured = box && typeof box.blockSize === "number" && box.blockSize > 0
    ? box.blockSize
    : entry.contentRect?.height ?? 0
  return measured > 0 ? Math.round(measured) : 0
}

function subscribeContainerViewportResize(
  container: HTMLElement | null,
  listener: (observedHeight?: number) => void,
): () => void {
  if (typeof window === "undefined") return () => {}
  const onWindowResize = () => listener()
  if (windowResizeListeners.size === 0) {
    window.addEventListener("resize", dispatchWindowResize)
  }
  windowResizeListeners.add(onWindowResize)

  let entry: SharedResizeEntry | undefined
  if (container && typeof ResizeObserver !== "undefined") {
    entry = containerResizeRegistry.get(container)
    if (!entry) {
      const listeners = new Set<(observedHeight?: number) => void>()
      const created: SharedResizeEntry = {
        observer: null as unknown as ResizeObserver,
        listeners,
        height: 0,
      }
      created.observer = new ResizeObserver((entries) => {
        const observedHeight = readResizeObserverEntryHeight(entries[entries.length - 1])
        if (observedHeight > 0) created.height = observedHeight
        for (const fn of listeners) fn(observedHeight > 0 ? observedHeight : undefined)
      })
      created.observer.observe(container)
      entry = created
      containerResizeRegistry.set(container, entry)
    }
    entry.listeners.add(listener)
    if (entry.height > 0) listener(entry.height)
  }

  return () => {
    windowResizeListeners.delete(onWindowResize)
    if (windowResizeListeners.size === 0) {
      window.removeEventListener("resize", dispatchWindowResize)
    }
    if (container && entry) {
      entry.listeners.delete(listener)
      if (entry.listeners.size === 0) {
        entry.observer.disconnect()
        containerResizeRegistry.delete(container)
      }
    }
  }
}

type SharedIntersectionEntry = {
  ctor: typeof IntersectionObserver
  observer: IntersectionObserver
  callbacks: Map<Element, (intersecting: boolean) => void>
}

const intersectionByRoot = new WeakMap<HTMLElement, SharedIntersectionEntry>()
let viewportIntersectionEntry: SharedIntersectionEntry | null = null

function dispatchIntersectionEntries(
  callbacks: Map<Element, (intersecting: boolean) => void>,
  entries: IntersectionObserverEntry[],
) {
  for (const item of entries) {
    if (item.target) {
      callbacks.get(item.target)?.(item.isIntersecting)
    } else {
      for (const callback of callbacks.values()) callback(item.isIntersecting)
    }
  }
}

function getOrCreateIntersectionEntry(root: HTMLElement | null): SharedIntersectionEntry | null {
  if (typeof window === "undefined" || !window.IntersectionObserver) return null
  const Ctor = window.IntersectionObserver
  if (root) {
    let entry = intersectionByRoot.get(root)
    if (!entry || entry.ctor !== Ctor) {
      const callbacks = new Map<Element, (intersecting: boolean) => void>()
      const observer = new Ctor((entries) => {
        dispatchIntersectionEntries(callbacks, entries)
      }, { root, rootMargin: HTML_PREVIEW_VISIBILITY_MARGIN })
      entry = { ctor: Ctor, observer, callbacks }
      intersectionByRoot.set(root, entry)
    }
    return entry
  }
  if (!viewportIntersectionEntry || viewportIntersectionEntry.ctor !== Ctor) {
    const callbacks = new Map<Element, (intersecting: boolean) => void>()
    const observer = new Ctor((entries) => {
      dispatchIntersectionEntries(callbacks, entries)
    }, { root: null, rootMargin: HTML_PREVIEW_VISIBILITY_MARGIN })
    viewportIntersectionEntry = { ctor: Ctor, observer, callbacks }
  }
  return viewportIntersectionEntry
}

function subscribeHtmlPreviewIntersection(
  element: Element,
  root: HTMLElement | null,
  onChange: (intersecting: boolean) => void,
): () => void {
  const entry = getOrCreateIntersectionEntry(root)
  if (!entry) {
    onChange(true)
    return () => {}
  }
  entry.callbacks.set(element, onChange)
  entry.observer.observe(element)
  return () => {
    entry.callbacks.delete(element)
    entry.observer.unobserve?.(element)
    if (entry.callbacks.size === 0) {
      entry.observer.disconnect()
      if (root) {
        if (intersectionByRoot.get(root) === entry) intersectionByRoot.delete(root)
      } else if (viewportIntersectionEntry === entry) {
        viewportIntersectionEntry = null
      }
    }
  }
}

export type HtmlPreviewScrollMetrics = {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

function findScrollContainer(element: HTMLElement | null): HTMLElement | null {
  if (!element) return null
  return (
    element.closest<HTMLElement>("[data-slot='scroll-area-viewport']")
    ?? element.closest("[data-message-list-content]")?.parentElement
    ?? null
  )
}

function readViewportHeight(element: HTMLElement | null): number {
  const container = findScrollContainer(element)
  if (container) {
    const measured = container.clientHeight || container.getBoundingClientRect().height
    if (measured > 0) return Math.round(measured)
  }
  return typeof window !== "undefined" && window.innerHeight > 0 ? Math.round(window.innerHeight) : 0
}

function computeMaxHeight(viewportHeight: number): number {
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) return MAX_HTML_PREVIEW_HEIGHT
  return Math.max(
    MIN_HTML_PREVIEW_HEIGHT,
    Math.min(MAX_HTML_PREVIEW_HEIGHT, Math.floor(viewportHeight * 0.5)),
  )
}

export function buildHtmlPreviewScrollFadeMask(fade: VerticalScrollFade): string | undefined {
  if (fade === "both") {
    return "linear-gradient(to bottom, transparent 0px, black 28px, black calc(100% - 36px), transparent 100%)"
  }
  if (fade === "top") {
    return "linear-gradient(to bottom, transparent 0px, black 28px, black 100%)"
  }
  if (fade === "bottom") {
    return "linear-gradient(to bottom, black 0px, black calc(100% - 36px), transparent 100%)"
  }
  return undefined
}

export function useHtmlPreviewViewport({
  rootRef,
  frameRef,
  naturalHeight,
  expanded = false,
}: {
  rootRef: RefObject<HTMLDivElement | null>
  frameRef: RefObject<HTMLIFrameElement | null>
  naturalHeight: number
  expanded?: boolean
}) {
  const [viewportHeight, setViewportHeight] = useState<number>(() =>
    typeof window !== "undefined" && window.innerHeight > 0 ? Math.round(window.innerHeight) : 0,
  )
  const [container, setContainer] = useState<HTMLElement | null>(null)
  const [scrollMetrics, setScrollMetrics] = useState<HtmlPreviewScrollMetrics | null>(null)
  const [hovering, setHovering] = useState(false)
  const [scrolling, setScrolling] = useState(false)
  const [dragging, setDragging] = useState(false)

  const scrollIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastReportedScrollTopRef = useRef<number | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)

  const attachRoot = useCallback((node: HTMLDivElement | null) => {
    rootRef.current = node
    if (!node) {
      setContainer(null)
      return
    }
    const nextContainer = findScrollContainer(node)
    setContainer((prev) => (prev === nextContainer ? prev : nextContainer))
    const cachedHeight = nextContainer ? containerResizeRegistry.get(nextContainer)?.height ?? 0 : 0
    const nextHeight = cachedHeight > 0
      ? cachedHeight
      : typeof ResizeObserver === "undefined"
        ? readViewportHeight(node)
        : 0
    if (nextHeight > 0) {
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight))
    }
  }, [rootRef])

  useEffect(() => {
    const sync = (observedHeight?: number) => {
      const nextHeight = observedHeight && observedHeight > 0
        ? observedHeight
        : readViewportHeight(rootRef.current)
      if (nextHeight > 0) {
        setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight))
      }
    }
    return subscribeContainerViewportResize(container, sync)
  }, [container, rootRef])

  useEffect(() => () => {
    if (scrollIdleTimerRef.current !== null) {
      clearTimeout(scrollIdleTimerRef.current)
      scrollIdleTimerRef.current = null
    }
    dragCleanupRef.current?.()
    dragCleanupRef.current = null
  }, [])

  const armScrollIdleHide = useCallback(() => {
    setScrolling(true)
    if (scrollIdleTimerRef.current !== null) clearTimeout(scrollIdleTimerRef.current)
    scrollIdleTimerRef.current = setTimeout(() => {
      scrollIdleTimerRef.current = null
      setScrolling(false)
    }, SCROLL_IDLE_HIDE_MS)
  }, [])

  const reportScrollMetrics = useCallback((next: HtmlPreviewScrollMetrics) => {
    const previousTop = lastReportedScrollTopRef.current
    lastReportedScrollTopRef.current = next.scrollTop
    if (previousTop !== null && Math.abs(next.scrollTop - previousTop) > 0.5) {
      armScrollIdleHide()
    }
    setScrollMetrics((prev) => (
      prev
      && prev.scrollTop === next.scrollTop
      && prev.scrollHeight === next.scrollHeight
      && prev.clientHeight === next.clientHeight
        ? prev
        : next
    ))
  }, [armScrollIdleHide])

  const maxHeight = computeMaxHeight(viewportHeight)
  const effectiveScrollHeight = scrollMetrics && scrollMetrics.scrollHeight > 0
    ? scrollMetrics.scrollHeight
    : naturalHeight
  const overflowingScrollHeight = scrollMetrics
    && scrollMetrics.scrollHeight > scrollMetrics.clientHeight + OVERFLOW_EPSILON_PX
    ? scrollMetrics.scrollHeight
    : 0
  const expandedHeight = Math.max(
    MIN_HTML_PREVIEW_HEIGHT,
    Math.min(MAX_HTML_PREVIEW_HEIGHT, Math.max(naturalHeight, overflowingScrollHeight)),
  )
  const renderedHeight = expanded
    ? expandedHeight
    : Math.max(MIN_HTML_PREVIEW_HEIGHT, Math.min(maxHeight, naturalHeight))

  const previousLayout = useRef({ renderedHeight, expanded, viewportHeight })
  useLayoutEffect(() => {
    const last = previousLayout.current
    previousLayout.current = { renderedHeight, expanded, viewportHeight }
    if (!container || !rootRef.current || expanded !== last.expanded || viewportHeight !== last.viewportHeight) return
    if (renderedHeight !== last.renderedHeight) return trackPreviewResize(container, rootRef.current, last.renderedHeight, renderedHeight)
  }, [container, expanded, renderedHeight, rootRef, viewportHeight])

  const effectiveClientHeight = scrollMetrics && scrollMetrics.clientHeight > 0
    ? scrollMetrics.clientHeight
    : renderedHeight
  const maxScrollTop = Math.max(0, effectiveScrollHeight - effectiveClientHeight)
  const scrollTop = scrollMetrics ? Math.max(0, Math.min(maxScrollTop, scrollMetrics.scrollTop)) : 0
  const canScroll = maxScrollTop > OVERFLOW_EPSILON_PX
  const canExpand = canScroll
    || naturalHeight > maxHeight + OVERFLOW_EPSILON_PX
    || overflowingScrollHeight > maxHeight + OVERFLOW_EPSILON_PX
  const canScrollUp = canScroll && scrollTop > OVERFLOW_EPSILON_PX
  const canScrollDown = canScroll && scrollTop < maxScrollTop - OVERFLOW_EPSILON_PX
  const scrollFade: VerticalScrollFade =
    canScrollUp && canScrollDown
      ? "both"
      : canScrollUp
        ? "top"
        : canScrollDown
          ? "bottom"
          : "none"
  const maskImage = buildHtmlPreviewScrollFadeMask(scrollFade)

  const trackHeight = Math.max(0, effectiveClientHeight - TRACK_PADDING_PX * 2)
  const thumbHeight = trackHeight > 0
    ? Math.max(
        MIN_THUMB_HEIGHT_PX,
        Math.min(trackHeight, Math.round((effectiveClientHeight / Math.max(1, effectiveScrollHeight)) * trackHeight)),
      )
    : 0
  const maxThumbOffset = Math.max(0, trackHeight - thumbHeight)
  const thumbOffset = maxScrollTop > 0 ? Math.round((scrollTop / maxScrollTop) * maxThumbOffset) : 0

  const scrollIframeTo = useCallback((rawTop: number) => {
    const clamped = Math.max(0, Math.min(maxScrollTop, rawTop))
    lastReportedScrollTopRef.current = clamped
    setScrollMetrics((prev) => ({
      scrollTop: clamped,
      scrollHeight: prev?.scrollHeight && prev.scrollHeight > 0 ? prev.scrollHeight : effectiveScrollHeight,
      clientHeight: prev?.clientHeight && prev.clientHeight > 0 ? prev.clientHeight : effectiveClientHeight,
    }))
    frameRef.current?.contentWindow?.postMessage({ type: "alook-html-scroll-to", top: clamped }, "*")
  }, [effectiveClientHeight, effectiveScrollHeight, frameRef, maxScrollTop])

  const beginDrag = useCallback((
    event: ReactPointerEvent<HTMLDivElement>,
    initialScrollTop: number,
  ) => {
    const startY = event.clientY
    const target = event.currentTarget
    const pointerId = event.pointerId
    try {
      target.setPointerCapture?.(pointerId)
    } catch {
      // Synthetic pointer events in JSDOM may not have an active pointerId.
    }
    setDragging(true)
    armScrollIdleHide()

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      const deltaY = moveEvent.clientY - startY
      const nextTop = maxThumbOffset > 0
        ? initialScrollTop + (deltaY / maxThumbOffset) * maxScrollTop
        : initialScrollTop
      scrollIframeTo(nextTop)
      armScrollIdleHide()
    }

    const onLostCapture = (lostEvent: PointerEvent) => {
      if (lostEvent.target !== target) return
      endDrag(lostEvent)
    }

    const endDrag = (endEvent?: PointerEvent) => {
      if (endEvent && endEvent.pointerId !== pointerId) return
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", endDrag)
      window.removeEventListener("pointercancel", endDrag)
      target.removeEventListener("lostpointercapture", onLostCapture)
      dragCleanupRef.current = null
      try {
        if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId)
      } catch {
        // Ignore if capture was already released.
      }
      setDragging(false)
    }

    dragCleanupRef.current?.()
    dragCleanupRef.current = () => endDrag()
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", endDrag)
    window.addEventListener("pointercancel", endDrag)
    target.addEventListener("lostpointercapture", onLostCapture)
  }, [armScrollIdleHide, maxScrollTop, maxThumbOffset, scrollIframeTo])

  const handleTrackPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !canScroll) return
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    const innerTop = rect.top + TRACK_PADDING_PX
    const clickOffset = Math.max(0, Math.min(maxThumbOffset, event.clientY - innerTop - thumbHeight / 2))
    const targetTop = maxThumbOffset > 0 ? (clickOffset / maxThumbOffset) * maxScrollTop : 0
    scrollIframeTo(targetTop)
    beginDrag(event, targetTop)
  }, [beginDrag, canScroll, maxScrollTop, maxThumbOffset, scrollIframeTo, thumbHeight])

  const handleThumbPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !canScroll) return
    event.stopPropagation()
    event.preventDefault()
    beginDrag(event, scrollTop)
  }, [beginDrag, canScroll, scrollTop])

  const handleRootPointerEnter = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch") setHovering(true)
  }, [])

  const handleRootPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch") setHovering((prev) => (prev ? prev : true))
  }, [])

  const handleRootPointerLeave = useCallback(() => {
    setHovering(false)
  }, [])

  return {
    attachRoot,
    container,
    renderedHeight,
    canScroll,
    canExpand,
    hovering,
    scrollFade,
    maskImage,
    dragging,
    scrollbarVisible: hovering || scrolling || dragging,
    thumbHeight,
    thumbOffset,
    reportScrollMetrics,
    handleRootPointerEnter,
    handleRootPointerMove,
    handleRootPointerLeave,
    handleTrackPointerDown,
    handleThumbPointerDown,
  }
}

export function useHtmlPreviewVisibility({
  rootRef,
  container,
  presented = true,
}: {
  rootRef: RefObject<HTMLDivElement | null>
  container: HTMLElement | null
  presented?: boolean
}) {
  const hasIntersectionObserver = typeof window !== "undefined" && Boolean(window.IntersectionObserver)
  const [mounted, setMounted] = useState<boolean>(() => !hasIntersectionObserver)
  const presentedRef = useRef(presented)
  useLayoutEffect(() => {
    presentedRef.current = presented
  }, [presented])

  useEffect(() => {
    const element = rootRef.current
    if (!element || !hasIntersectionObserver) return
    const scrollRoot = container ?? findScrollContainer(element)
    return subscribeHtmlPreviewIntersection(element, scrollRoot, (intersecting) => {
      if (
        !intersecting
        && (!presentedRef.current || (scrollRoot !== null && scrollRoot.getClientRects().length === 0))
      ) {
        return
      }
      setMounted((prev) => (prev === intersecting ? prev : intersecting))
    })
  }, [container, hasIntersectionObserver, rootRef])

  return !hasIntersectionObserver || mounted
}
