"use client"

import * as React from "react"

const MIN_THUMB_SIZE_PX = 18
const SCROLL_IDLE_TIMEOUT_MS = 400
const OVERFLOW_EPSILON_PX = 1

type ScrollAreaHiddenState = {
  x: boolean
  y: boolean
}

type ScrollAreaOverflowEdges = {
  xStart: boolean
  xEnd: boolean
  yStart: boolean
  yEnd: boolean
}

type ScrollAreaContextValue = {
  viewportRef: React.RefObject<HTMLDivElement | null>
  scrollbarYRef: React.RefObject<HTMLDivElement | null>
  thumbYRef: React.RefObject<HTMLDivElement | null>
  scrollbarXRef: React.RefObject<HTMLDivElement | null>
  thumbXRef: React.RefObject<HTMLDivElement | null>
  bindRootRef: (node: HTMLDivElement | null) => void
  bindViewportRef: (node: HTMLDivElement | null) => void
  bindContentRef: (node: HTMLDivElement | null) => void
  bindScrollbarYRef: (node: HTMLDivElement | null) => void
  bindScrollbarXRef: (node: HTMLDivElement | null) => void
  hiddenState: ScrollAreaHiddenState
  hovering: boolean
  setHovering: React.Dispatch<React.SetStateAction<boolean>>
  computeThumbPosition: () => void
  onViewportResize: (entries?: readonly ResizeObserverEntry[]) => void
  onContentResize: (entries?: readonly ResizeObserverEntry[]) => void
  onScrollbarYResize: (entries?: readonly ResizeObserverEntry[]) => void
  onScrollbarXResize: (entries?: readonly ResizeObserverEntry[]) => void
  onViewportScroll: () => void
  onTrackPointerDown: (orientation: "vertical" | "horizontal", event: React.PointerEvent<HTMLDivElement>) => void
  onThumbPointerDown: (orientation: "vertical" | "horizontal", event: React.PointerEvent<HTMLDivElement>) => void
  onThumbPointerMove: (orientation: "vertical" | "horizontal", event: React.PointerEvent<HTMLDivElement>) => void
  onThumbPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void
}

export const ScrollAreaContext = React.createContext<ScrollAreaContextValue | null>(null)

export function useScrollAreaContext(): ScrollAreaContextValue | null {
  return React.useContext(ScrollAreaContext)
}

function assignRef<T>(ref: React.Ref<T> | undefined, node: T | null) {
  if (!ref) return
  if (typeof ref === "function") {
    ref(node)
  } else {
    (ref as React.RefObject<T | null>).current = node
  }
}

export function useMergedRef<T>(
  first: React.Ref<T> | undefined,
  second: React.Ref<T> | undefined,
): React.RefCallback<T> {
  return React.useCallback(
    (node: T | null) => {
      assignRef(first, node)
      assignRef(second, node)
    },
    [first, second],
  )
}

type DragState = {
  orientation: "vertical" | "horizontal"
  pointerId: number
  startClient: number
  startScroll: number
  maxThumbOffset: number
  maxScroll: number
}

type CachedScrollAreaDimensions = {
  clientHeight: number | null
  clientWidth: number | null
  contentHeight: number | null
  contentWidth: number | null
  trackHeight: number | null
  trackWidth: number | null
  lastScrollTop: number
  lastScrollLeft: number
}
type ScrollAreaGeometrySnapshot = {
  scrollHeight: number; scrollWidth: number; clientHeight: number; clientWidth: number
  scrollTop: number; scrollLeft: number; trackHeight: number; trackWidth: number
}
type ScrollAreaSyncTask = { read: () => ScrollAreaGeometrySnapshot | null; write: (snapshot: ScrollAreaGeometrySnapshot) => void }

const pendingScrollAreaTasks = new Set<ScrollAreaSyncTask>()
let scrollAreaBatchScheduled = false
const pendingScrollAreaRafTasks = new Set<ScrollAreaSyncTask>()
let scrollAreaRafId: number | null = null
let scrollAreaPostFrameChannel: MessageChannel | null = null
let scrollAreaPostFrameScheduled = false

function runScrollAreaTaskBatch(tasks: ScrollAreaSyncTask[]) {
  const snapshots = tasks.map((task) => task.read())
  for (let i = 0; i < tasks.length; i += 1) {
    const snap = snapshots[i]
    if (snap) tasks[i]!.write(snap)
  }
}

function flushPendingScrollAreaTasks() {
  scrollAreaBatchScheduled = false
  const tasks = Array.from(pendingScrollAreaTasks)
  pendingScrollAreaTasks.clear()
  runScrollAreaTaskBatch(tasks)
}

function flushPendingScrollAreaRafTasks() {
  scrollAreaPostFrameScheduled = false
  if (pendingScrollAreaRafTasks.size === 0) return
  const tasks = Array.from(pendingScrollAreaRafTasks)
  pendingScrollAreaRafTasks.clear()
  runScrollAreaTaskBatch(tasks)
}

function scheduleScrollAreaPostFrameFlush() {
  if (scrollAreaPostFrameScheduled) return
  scrollAreaPostFrameScheduled = true
  if (typeof MessageChannel !== "undefined") {
    if (!scrollAreaPostFrameChannel) {
      scrollAreaPostFrameChannel = new MessageChannel()
      scrollAreaPostFrameChannel.port1.onmessage = flushPendingScrollAreaRafTasks
    }
    scrollAreaPostFrameChannel.port2.postMessage(null)
    return
  }
  setTimeout(flushPendingScrollAreaRafTasks, 0)
}

function scheduleScrollAreaTask(task: ScrollAreaSyncTask) {
  pendingScrollAreaRafTasks.delete(task)
  pendingScrollAreaTasks.add(task)
  if (!scrollAreaBatchScheduled) {
    scrollAreaBatchScheduled = true
    queueMicrotask(flushPendingScrollAreaTasks)
  }
}

function scheduleScrollAreaRafTask(task: ScrollAreaSyncTask) {
  if (pendingScrollAreaTasks.has(task)) return
  pendingScrollAreaRafTasks.add(task)
  if (scrollAreaRafId === null && !scrollAreaPostFrameScheduled && typeof requestAnimationFrame === "function") {
    scrollAreaRafId = requestAnimationFrame(() => {
      scrollAreaRafId = null
      if (pendingScrollAreaRafTasks.size === 0) return
      scheduleScrollAreaPostFrameFlush()
    })
  }
}

function cancelScrollAreaTask(task: ScrollAreaSyncTask) {
  pendingScrollAreaTasks.delete(task)
  pendingScrollAreaRafTasks.delete(task)
  if (pendingScrollAreaRafTasks.size === 0 && scrollAreaRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(scrollAreaRafId)
    scrollAreaRafId = null
  }
}

function applyEdgeAttributes(el: HTMLDivElement | null, edges: ScrollAreaOverflowEdges) {
  if (!el) return
  el.toggleAttribute("data-overflow-x-start", edges.xStart)
  el.toggleAttribute("data-overflow-x-end", edges.xEnd)
  el.toggleAttribute("data-overflow-y-start", edges.yStart)
  el.toggleAttribute("data-overflow-y-end", edges.yEnd)
}

export function useScrollAreaController(): ScrollAreaContextValue {
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const viewportRef = React.useRef<HTMLDivElement | null>(null)
  const scrollbarYRef = React.useRef<HTMLDivElement | null>(null)
  const thumbYRef = React.useRef<HTMLDivElement | null>(null)
  const scrollbarXRef = React.useRef<HTMLDivElement | null>(null)
  const thumbXRef = React.useRef<HTMLDivElement | null>(null)
  const dragRef = React.useRef<DragState | null>(null)
  const contentMountedRef = React.useRef(false)
  const scrollTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const syncTaskRef = React.useRef<ScrollAreaSyncTask | null>(null)
  const cachedDimsRef = React.useRef<CachedScrollAreaDimensions>({
    clientHeight: null,
    clientWidth: null,
    contentHeight: null,
    contentWidth: null,
    trackHeight: null,
    trackWidth: null,
    lastScrollTop: 0,
    lastScrollLeft: 0,
  })
  const overflowEdgesRef = React.useRef<ScrollAreaOverflowEdges>({ xStart: false, xEnd: false, yStart: false, yEnd: false })
  const hiddenStateRef = React.useRef<ScrollAreaHiddenState>({ x: true, y: true })
  const scrollingRef = React.useRef(false)
  const scrollOffsetDirtyRef = React.useRef(false)
  const hoveringRef = React.useRef(false)

  const [hiddenState, setHiddenState] = React.useState<ScrollAreaHiddenState>({ x: true, y: true })
  const [hovering, setHoveringState] = React.useState(false)
  const setHovering = React.useCallback<React.Dispatch<React.SetStateAction<boolean>>>((value) => {
    setHoveringState((prev) => {
      const next = typeof value === "function" ? value(prev) : value
      hoveringRef.current = next
      return next
    })
  }, [])

  const invalidateDimensions = React.useCallback(() => {
    const dims = cachedDimsRef.current
    dims.clientHeight = null
    dims.clientWidth = null
    dims.contentHeight = null
    dims.contentWidth = null
    dims.trackHeight = null
    dims.trackWidth = null
  }, [])

  const setScrolling = React.useCallback((next: boolean) => {
    if (scrollingRef.current === next) return
    scrollingRef.current = next
    rootRef.current?.toggleAttribute("data-scrolling", next)
    scrollbarYRef.current?.toggleAttribute("data-scrolling", next)
    scrollbarXRef.current?.toggleAttribute("data-scrolling", next)
  }, [])

  const bindRootRef = React.useCallback((node: HTMLDivElement | null) => {
    rootRef.current = node
    if (!node) return
    node.toggleAttribute("data-scrolling", scrollingRef.current)
    applyEdgeAttributes(node, overflowEdgesRef.current)
  }, [])
  const bindViewportRef = React.useCallback((node: HTMLDivElement | null) => {
    if (viewportRef.current !== node) invalidateDimensions()
    viewportRef.current = node
    if (node) applyEdgeAttributes(node, overflowEdgesRef.current)
  }, [invalidateDimensions])
  const bindContentRef = React.useCallback((node: HTMLDivElement | null) => {
    contentMountedRef.current = node !== null
  }, [])
  const bindScrollbarYRef = React.useCallback((node: HTMLDivElement | null) => {
    if (scrollbarYRef.current !== node) cachedDimsRef.current.trackHeight = null
    scrollbarYRef.current = node
    node?.toggleAttribute("data-scrolling", scrollingRef.current)
  }, [])
  const bindScrollbarXRef = React.useCallback((node: HTMLDivElement | null) => {
    if (scrollbarXRef.current !== node) cachedDimsRef.current.trackWidth = null
    scrollbarXRef.current = node
    node?.toggleAttribute("data-scrolling", scrollingRef.current)
  }, [])

  const clearScrollTimer = React.useCallback(() => {
    if (scrollTimerRef.current !== null) {
      clearTimeout(scrollTimerRef.current)
      scrollTimerRef.current = null
    }
  }, [])

  React.useEffect(() => () => {
    clearScrollTimer()
    if (syncTaskRef.current) {
      cancelScrollAreaTask(syncTaskRef.current)
    }
  }, [clearScrollTimer])

  const readThumbGeometry = React.useCallback((forceRefresh = false): ScrollAreaGeometrySnapshot | null => {
    const viewport = viewportRef.current
    if (!viewport) return null
    const dims = cachedDimsRef.current
    if (!forceRefresh && !dragRef.current
      && dims.clientHeight !== null && dims.clientWidth !== null && dims.contentHeight !== null && dims.contentWidth !== null) {
      const scrollHeight = Math.max(dims.clientHeight, dims.contentHeight)
      const scrollWidth = Math.max(dims.clientWidth, dims.contentWidth)
      if (scrollHeight === 0 || scrollWidth === 0) return null
      const scrollTop = scrollOffsetDirtyRef.current ? viewport.scrollTop : dims.lastScrollTop
      const scrollLeft = scrollOffsetDirtyRef.current ? viewport.scrollLeft : dims.lastScrollLeft
      scrollOffsetDirtyRef.current = false
      dims.lastScrollTop = scrollTop
      dims.lastScrollLeft = scrollLeft
      return {
        scrollHeight,
        scrollWidth,
        clientHeight: dims.clientHeight,
        clientWidth: dims.clientWidth,
        scrollTop,
        scrollLeft,
        trackHeight: scrollbarYRef.current ? (dims.trackHeight ?? dims.clientHeight) : 0,
        trackWidth: scrollbarXRef.current ? (dims.trackWidth ?? dims.clientWidth) : 0,
      }
    }
    const { scrollHeight, scrollWidth } = viewport
    if (scrollHeight === 0 || scrollWidth === 0) return null
    const clientHeight = !forceRefresh && dims.clientHeight !== null ? dims.clientHeight : viewport.clientHeight
    const clientWidth = !forceRefresh && dims.clientWidth !== null ? dims.clientWidth : viewport.clientWidth
    dims.clientHeight = clientHeight
    dims.clientWidth = clientWidth
    const scrollbarY = scrollbarYRef.current
    const scrollbarX = scrollbarXRef.current
    let trackHeight = 0
    if (scrollbarY) {
      trackHeight = !forceRefresh && dims.trackHeight !== null
        ? dims.trackHeight
        : (scrollbarY.offsetHeight || clientHeight)
      dims.trackHeight = trackHeight
    } else {
      dims.trackHeight = null
    }
    let trackWidth = 0
    if (scrollbarX) {
      trackWidth = !forceRefresh && dims.trackWidth !== null
        ? dims.trackWidth
        : (scrollbarX.offsetWidth || clientWidth)
      dims.trackWidth = trackWidth
    } else {
      dims.trackWidth = null
    }
    const { scrollTop, scrollLeft } = viewport
    dims.lastScrollTop = scrollTop
    dims.lastScrollLeft = scrollLeft
    return {
      scrollHeight, scrollWidth, clientHeight, clientWidth, scrollTop, scrollLeft, trackHeight, trackWidth,
    }
  }, [])

  const applyThumbGeometry = React.useCallback((snap: ScrollAreaGeometrySnapshot) => {
    const { scrollHeight, scrollWidth, clientHeight, clientWidth, scrollTop, scrollLeft, trackHeight, trackWidth } = snap
    const scrollbarY = scrollbarYRef.current
    const thumbY = thumbYRef.current
    const scrollbarX = scrollbarXRef.current
    const thumbX = thumbXRef.current

    const hiddenY = clientHeight >= scrollHeight - OVERFLOW_EPSILON_PX
    const hiddenX = clientWidth >= scrollWidth - OVERFLOW_EPSILON_PX
    const maxScrollY = Math.max(0, scrollHeight - clientHeight)
    const maxScrollX = Math.max(0, scrollWidth - clientWidth)

    if (!hiddenY && scrollbarY && thumbY && trackHeight > 0) {
      const thumbHeight = Math.max(MIN_THUMB_SIZE_PX, Math.min(trackHeight, Math.round((clientHeight / scrollHeight) * trackHeight)))
      const nextHeightPx = `${thumbHeight}px`
      if (thumbY.style.height !== nextHeightPx) {
        thumbY.style.height = nextHeightPx
      }
      const maxThumbOffsetY = Math.max(0, trackHeight - thumbHeight)
      const offsetY = maxScrollY > 0 ? Math.max(0, Math.min(maxThumbOffsetY, (scrollTop / maxScrollY) * maxThumbOffsetY)) : 0
      const nextTransformY = `translate3d(0,${offsetY}px,0)`
      if (thumbY.style.transform !== nextTransformY) {
        thumbY.style.transform = nextTransformY
      }
    }

    if (!hiddenX && scrollbarX && thumbX && trackWidth > 0) {
      const thumbWidth = Math.max(MIN_THUMB_SIZE_PX, Math.min(trackWidth, Math.round((clientWidth / scrollWidth) * trackWidth)))
      const nextWidthPx = `${thumbWidth}px`
      if (thumbX.style.width !== nextWidthPx) {
        thumbX.style.width = nextWidthPx
      }
      const maxThumbOffsetX = Math.max(0, trackWidth - thumbWidth)
      const offsetX = maxScrollX > 0 ? Math.max(0, Math.min(maxThumbOffsetX, (scrollLeft / maxScrollX) * maxThumbOffsetX)) : 0
      const nextTransformX = `translate3d(${offsetX}px,0,0)`
      if (thumbX.style.transform !== nextTransformX) {
        thumbX.style.transform = nextTransformX
      }
    }

    if (hiddenStateRef.current.x !== hiddenX || hiddenStateRef.current.y !== hiddenY) {
      hiddenStateRef.current = { x: hiddenX, y: hiddenY }
      setHiddenState(hiddenStateRef.current)
    }

    const nextEdges: ScrollAreaOverflowEdges = {
      xStart: !hiddenX && scrollLeft > OVERFLOW_EPSILON_PX,
      xEnd: !hiddenX && maxScrollX - scrollLeft > OVERFLOW_EPSILON_PX,
      yStart: !hiddenY && scrollTop > OVERFLOW_EPSILON_PX,
      yEnd: !hiddenY && maxScrollY - scrollTop > OVERFLOW_EPSILON_PX,
    }
    const prevEdges = overflowEdgesRef.current
    if (
      prevEdges.xStart !== nextEdges.xStart
      || prevEdges.xEnd !== nextEdges.xEnd
      || prevEdges.yStart !== nextEdges.yStart
      || prevEdges.yEnd !== nextEdges.yEnd
    ) {
      overflowEdgesRef.current = nextEdges
      applyEdgeAttributes(rootRef.current, nextEdges)
      applyEdgeAttributes(viewportRef.current, nextEdges)
    }
  }, [])

  const getSyncTask = React.useCallback((): ScrollAreaSyncTask => {
    let task = syncTaskRef.current
    if (!task) {
      task = { read: () => readThumbGeometry(false), write: applyThumbGeometry }
      syncTaskRef.current = task
    }
    return task
  }, [applyThumbGeometry, readThumbGeometry])

  const syncThumbPositionNow = React.useCallback(() => {
    if (syncTaskRef.current) cancelScrollAreaTask(syncTaskRef.current)
    const snap = readThumbGeometry(true)
    if (snap) applyThumbGeometry(snap)
  }, [applyThumbGeometry, readThumbGeometry])

  const scheduleResizeMeasure = React.useCallback(() => {
    if (typeof ResizeObserver === "undefined") {
      syncThumbPositionNow()
      return
    }
    if (typeof requestAnimationFrame === "function") {
      scheduleScrollAreaRafTask(getSyncTask())
      return
    }
    scheduleScrollAreaTask(getSyncTask())
  }, [getSyncTask, syncThumbPositionNow])

  const computeThumbPosition = React.useCallback(() => {
    invalidateDimensions()
    scheduleResizeMeasure()
  }, [invalidateDimensions, scheduleResizeMeasure])

  const onViewportResize = React.useCallback((entries?: readonly ResizeObserverEntry[]) => {
    const rect = entries?.[0]?.contentRect
    const dims = cachedDimsRef.current
    const hasSize = Boolean(rect && (rect.height > 0 || rect.width > 0))
    dims.clientHeight = hasSize ? Math.round(rect!.height) : null
    dims.clientWidth = hasSize ? Math.round(rect!.width) : null
    dims.trackHeight = null
    dims.trackWidth = null
    if (entries?.length && !hasSize) return
    if (entries?.length && contentMountedRef.current && dims.contentHeight === null) return
    scheduleResizeMeasure()
  }, [scheduleResizeMeasure])

  const onContentResize = React.useCallback((entries?: readonly ResizeObserverEntry[]) => {
    const entry = entries?.[0]
    const dims = cachedDimsRef.current
    const borderBox = Array.isArray(entry?.borderBoxSize) ? entry.borderBoxSize[0] : entry?.borderBoxSize
    const height = borderBox?.blockSize ?? entry?.contentRect?.height ?? 0
    const width = borderBox?.inlineSize ?? entry?.contentRect?.width ?? 0
    const hasSize = height > 0 || width > 0
    dims.contentHeight = hasSize ? Math.round(height) : null
    dims.contentWidth = hasSize ? Math.round(width) : null
    if (entries?.length && !hasSize) return
    scheduleResizeMeasure()
  }, [scheduleResizeMeasure])

  const onScrollbarYResize = React.useCallback((entries?: readonly ResizeObserverEntry[]) => {
    if (!entries?.length) {
      computeThumbPosition()
      return
    }
    const entry = entries[0]
    const borderBox = Array.isArray(entry?.borderBoxSize) ? entry.borderBoxSize[0] : entry?.borderBoxSize
    const height = borderBox?.blockSize ?? entry?.contentRect?.height ?? 0
    cachedDimsRef.current.trackHeight = height > 0 ? Math.round(height) : null
    if (height <= 0) return
    scheduleResizeMeasure()
  }, [computeThumbPosition, scheduleResizeMeasure])

  const onScrollbarXResize = React.useCallback((entries?: readonly ResizeObserverEntry[]) => {
    if (!entries?.length) {
      computeThumbPosition()
      return
    }
    const entry = entries[0]
    const borderBox = Array.isArray(entry?.borderBoxSize) ? entry.borderBoxSize[0] : entry?.borderBoxSize
    const width = borderBox?.inlineSize ?? entry?.contentRect?.width ?? 0
    cachedDimsRef.current.trackWidth = width > 0 ? Math.round(width) : null
    if (width <= 0) return
    scheduleResizeMeasure()
  }, [computeThumbPosition, scheduleResizeMeasure])

  React.useEffect(() => {
    if (hiddenState.x && hiddenState.y) return
    if (typeof ResizeObserver === "undefined") {
      queueMicrotask(syncThumbPositionNow)
    }
  }, [hiddenState.x, hiddenState.y, syncThumbPositionNow])

  const onViewportScroll = React.useCallback(() => {
    const viewport = viewportRef.current
    const dims = cachedDimsRef.current
    const task = getSyncTask()
    if (viewport && !scrollingRef.current) {
      dims.lastScrollTop = viewport.scrollTop
      dims.lastScrollLeft = viewport.scrollLeft
      scrollOffsetDirtyRef.current = false
    } else {
      scrollOffsetDirtyRef.current = true
    }
    if (typeof ResizeObserver === "undefined" || typeof requestAnimationFrame !== "function") {
      syncThumbPositionNow()
    } else {
      scheduleScrollAreaRafTask(task)
    }
    setScrolling(true)
    clearScrollTimer()
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null
      if (!dragRef.current) setScrolling(false)
    }, SCROLL_IDLE_TIMEOUT_MS)
  }, [clearScrollTimer, getSyncTask, setScrolling, syncThumbPositionNow])

  const onThumbPointerDown = React.useCallback(
    (orientation: "vertical" | "horizontal", event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      const viewport = viewportRef.current
      const scrollbar = orientation === "vertical" ? scrollbarYRef.current : scrollbarXRef.current
      const thumb = orientation === "vertical" ? thumbYRef.current : thumbXRef.current
      if (!viewport || !scrollbar || !thumb) return

      event.preventDefault()
      event.stopPropagation()

      const isVertical = orientation === "vertical"
      const maxScroll = Math.max(
        0,
        isVertical
          ? viewport.scrollHeight - viewport.clientHeight
          : viewport.scrollWidth - viewport.clientWidth,
      )
      const trackSize = isVertical
        ? (scrollbar.offsetHeight || viewport.clientHeight)
        : (scrollbar.offsetWidth || viewport.clientWidth)
      const thumbSize = isVertical ? thumb.offsetHeight : thumb.offsetWidth
      const maxThumbOffset = Math.max(1, trackSize - thumbSize)

      dragRef.current = {
        orientation,
        pointerId: event.pointerId,
        startClient: isVertical ? event.clientY : event.clientX,
        startScroll: isVertical ? viewport.scrollTop : viewport.scrollLeft,
        maxThumbOffset,
        maxScroll,
      }
      thumb.setPointerCapture?.(event.pointerId)
      clearScrollTimer()
      setScrolling(true)
    },
    [clearScrollTimer, setScrolling],
  )

  const onThumbPointerMove = React.useCallback(
    (orientation: "vertical" | "horizontal", event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || drag.orientation !== orientation || drag.pointerId !== event.pointerId) return
      const viewport = viewportRef.current
      if (!viewport) return

      const isVertical = orientation === "vertical"
      const delta = (isVertical ? event.clientY : event.clientX) - drag.startClient
      const nextScroll = Math.max(0, Math.min(drag.maxScroll, drag.startScroll + (delta / drag.maxThumbOffset) * drag.maxScroll))
      if (isVertical) {
        viewport.scrollTop = nextScroll
      } else {
        viewport.scrollLeft = nextScroll
      }
      syncThumbPositionNow()
    },
    [syncThumbPositionNow],
  )

  const onThumbPointerUp = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      const thumb = drag.orientation === "vertical" ? thumbYRef.current : thumbXRef.current
      if (thumb?.hasPointerCapture?.(event.pointerId)) {
        thumb.releasePointerCapture?.(event.pointerId)
      }
      dragRef.current = null
      clearScrollTimer()
      setScrolling(false)
    },
    [clearScrollTimer, setScrolling],
  )

  const onTrackPointerDown = React.useCallback(
    (orientation: "vertical" | "horizontal", event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || event.target !== event.currentTarget) return
      const viewport = viewportRef.current
      const scrollbar = event.currentTarget
      const thumb = orientation === "vertical" ? thumbYRef.current : thumbXRef.current
      if (!viewport) return

      const rect = scrollbar.getBoundingClientRect()
      const isVertical = orientation === "vertical"
      const trackSize = isVertical ? rect.height : rect.width
      const thumbSize = thumb ? (isVertical ? thumb.offsetHeight : thumb.offsetWidth) : 0
      const maxThumbOffset = Math.max(1, trackSize - thumbSize)
      const pointerOffset = (isVertical ? event.clientY - rect.top : event.clientX - rect.left) - thumbSize / 2
      const ratio = Math.max(0, Math.min(1, pointerOffset / maxThumbOffset))
      const maxScroll = Math.max(
        0,
        isVertical
          ? viewport.scrollHeight - viewport.clientHeight
          : viewport.scrollWidth - viewport.clientWidth,
      )
      if (isVertical) {
        viewport.scrollTop = ratio * maxScroll
      } else {
        viewport.scrollLeft = ratio * maxScroll
      }
      syncThumbPositionNow()
    },
    [syncThumbPositionNow],
  )

  return React.useMemo(
    () => ({
      viewportRef,
      scrollbarYRef,
      thumbYRef,
      scrollbarXRef,
      thumbXRef,
      bindRootRef,
      bindViewportRef,
      bindContentRef,
      bindScrollbarYRef,
      bindScrollbarXRef,
      hiddenState,
      hovering,
      setHovering,
      computeThumbPosition,
      onViewportResize,
      onContentResize,
      onScrollbarYResize,
      onScrollbarXResize,
      onViewportScroll,
      onTrackPointerDown,
      onThumbPointerDown,
      onThumbPointerMove,
      onThumbPointerUp,
    }),
    [
      bindContentRef,
      bindRootRef,
      bindScrollbarXRef,
      bindScrollbarYRef,
      bindViewportRef,
      computeThumbPosition,
      hiddenState,
      hovering,
      onContentResize,
      onScrollbarXResize,
      onScrollbarYResize,
      onThumbPointerDown,
      onThumbPointerMove,
      onThumbPointerUp,
      onTrackPointerDown,
      onViewportResize,
      onViewportScroll,
      setHovering,
    ],
  )
}

export function useScrollAreaElementObserver(
  elementRef: React.RefObject<HTMLDivElement | null>,
  onResize: ((entries?: readonly ResizeObserverEntry[]) => void) | undefined,
  fallbackMicrotaskWhenNoObserver: boolean,
  mounted = true,
) {
  React.useEffect(() => {
    if (!mounted) return
    const element = elementRef.current
    if (!element || !onResize) return
    if (typeof ResizeObserver === "undefined") {
      if (fallbackMicrotaskWhenNoObserver) {
        queueMicrotask(() => onResize())
      }
      return
    }
    const observer = new ResizeObserver((entries) => onResize(entries))
    observer.observe(element)
    return () => observer.disconnect()
  }, [elementRef, fallbackMicrotaskWhenNoObserver, mounted, onResize])
}
