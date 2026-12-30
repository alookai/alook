"use client"

import * as React from "react"
import { schedulePostFrame } from "@/lib/post-frame"

const MIN_THUMB_SIZE_PX = 18
const SCROLL_IDLE_TIMEOUT_MS = 400
const IDLE_RESIZE_COALESCE_MS = 96
const IDLE_BATCH_WINDOW_MS = 4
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
  bindScrollbarYRef: (node: HTMLDivElement | null) => void
  bindScrollbarXRef: (node: HTMLDivElement | null) => void
  hiddenState: ScrollAreaHiddenState
  hovering: boolean
  setHovering: React.Dispatch<React.SetStateAction<boolean>>
  computeThumbPosition: () => void
  onViewportResize: (entries?: readonly ResizeObserverEntry[]) => void
  onContentResize: (entries?: readonly ResizeObserverEntry[]) => void
  onScrollbarResize: (axis: "x" | "y", entries?: readonly ResizeObserverEntry[]) => void
  onViewportScroll: (event?: React.UIEvent<HTMLDivElement>) => void
  onTrackPointerDown: (orientation: "vertical" | "horizontal", event: React.PointerEvent<HTMLDivElement>) => void
  onThumbPointerDown: (orientation: "vertical" | "horizontal", event: React.PointerEvent<HTMLDivElement>) => void
  onThumbPointerMove: (orientation: "vertical" | "horizontal", event: React.PointerEvent<HTMLDivElement>) => void
  onThumbPointerUp: (event: React.PointerEvent<HTMLDivElement>) => void
  onThumbLostPointerCapture: (event: React.PointerEvent<HTMLDivElement>) => void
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

type TrackInsets = {
  start: number
  end: number
}

type CachedScrollAreaDimensions = {
  clientHeight: number | null
  clientWidth: number | null
  trackHeight: number | null
  trackWidth: number | null
  trackInsetY: TrackInsets | null
  trackInsetX: TrackInsets | null
}

function parseCssPx(value: string): number {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function readTrackInsets(scrollbar: HTMLDivElement, isVertical: boolean): TrackInsets {
  const style = window.getComputedStyle(scrollbar)
  if (isVertical) {
    return {
      start: parseCssPx(style.paddingTop) + parseCssPx(style.borderTopWidth),
      end: parseCssPx(style.paddingBottom) + parseCssPx(style.borderBottomWidth),
    }
  }
  return {
    start: parseCssPx(style.paddingLeft) + parseCssPx(style.borderLeftWidth),
    end: parseCssPx(style.paddingRight) + parseCssPx(style.borderRightWidth),
  }
}
type ScrollAreaGeometrySnapshot = {
  scrollHeight: number; scrollWidth: number; clientHeight: number; clientWidth: number
  scrollTop: number; scrollLeft: number; trackHeight: number; trackWidth: number
}
type ScrollAreaSyncTask = { read: () => ScrollAreaGeometrySnapshot | null; write: (snapshot: ScrollAreaGeometrySnapshot) => void }

const pendingScrollAreaRafTasks = new Set<ScrollAreaSyncTask>()
const pendingScrollAreaNextFrameTasks = new Set<ScrollAreaSyncTask>()
let scrollAreaRafId: number | null = null
let scrollAreaNextFrameRafId: number | null = null
let cancelScrollAreaPostFrame: (() => void) | null = null

const idleTaskDeadlines = new Map<ScrollAreaSyncTask, number>()
let scrollAreaIdleTimerId: ReturnType<typeof setTimeout> | null = null
let scrollAreaIdleTimerDueAt: number | null = null

function armIdleTimer() {
  let earliest = Infinity
  for (const dueAt of idleTaskDeadlines.values()) {
    if (dueAt < earliest) earliest = dueAt
  }
  if (earliest === Infinity) {
    if (scrollAreaIdleTimerId !== null) clearTimeout(scrollAreaIdleTimerId)
    scrollAreaIdleTimerId = null
    scrollAreaIdleTimerDueAt = null
    return
  }
  if (scrollAreaIdleTimerId !== null && scrollAreaIdleTimerDueAt === earliest) return
  if (scrollAreaIdleTimerId !== null) clearTimeout(scrollAreaIdleTimerId)
  scrollAreaIdleTimerDueAt = earliest
  scrollAreaIdleTimerId = setTimeout(flushDueIdleTasks, Math.max(0, earliest - Date.now()))
}

function deleteIdleTask(task: ScrollAreaSyncTask) {
  if (idleTaskDeadlines.delete(task)) armIdleTimer()
}

function flushDueIdleTasks() {
  scrollAreaIdleTimerId = null
  scrollAreaIdleTimerDueAt = null
  const cutoff = Date.now() + IDLE_BATCH_WINDOW_MS
  const due: ScrollAreaSyncTask[] = []
  for (const [task, dueAt] of idleTaskDeadlines) {
    if (dueAt <= cutoff) {
      idleTaskDeadlines.delete(task)
      due.push(task)
    }
  }
  armIdleTimer()
  for (const task of due) scheduleScrollAreaRafTask(task)
}

function scheduleScrollAreaIdleTask(task: ScrollAreaSyncTask) {
  if (pendingScrollAreaRafTasks.has(task) || pendingScrollAreaNextFrameTasks.has(task)) return
  idleTaskDeadlines.set(task, Date.now() + IDLE_RESIZE_COALESCE_MS)
  armIdleTimer()
}

function flushScrollAreaTaskBatch(tasks: readonly ScrollAreaSyncTask[]) {
  const active = tasks.filter((task) => !cancelledScrollAreaTasks.has(task))
  for (const task of tasks) cancelledScrollAreaTasks.delete(task)
  if (active.length === 0) return
  const snapshots = active.map((task) => task.read())
  for (let i = 0; i < active.length; i += 1) {
    const snap = snapshots[i]
    if (snap) active[i]!.write(snap)
  }
}

const cancelledScrollAreaTasks = new WeakSet<ScrollAreaSyncTask>()

function flushPendingScrollAreaRafTasks() {
  cancelScrollAreaPostFrame = null
  if (pendingScrollAreaRafTasks.size === 0) return
  const tasks = Array.from(pendingScrollAreaRafTasks)
  pendingScrollAreaRafTasks.clear()
  flushScrollAreaTaskBatch(tasks)
}

function scheduleScrollAreaPostFrameTask(task: ScrollAreaSyncTask) {
  cancelledScrollAreaTasks.delete(task)
  deleteIdleTask(task)
  pendingScrollAreaNextFrameTasks.delete(task)
  pendingScrollAreaRafTasks.add(task)
  if (cancelScrollAreaPostFrame === null) {
    if (scrollAreaRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollAreaRafId)
      scrollAreaRafId = null
    }
    cancelScrollAreaPostFrame = schedulePostFrame(flushPendingScrollAreaRafTasks)
  }
}

function armScrollAreaFrameFlush() {
  if (scrollAreaRafId !== null || cancelScrollAreaPostFrame !== null || pendingScrollAreaRafTasks.size === 0) return
  scrollAreaRafId = requestAnimationFrame(() => {
    scrollAreaRafId = null
    if (pendingScrollAreaRafTasks.size === 0) return
    // Snapshot Frame-N tasks so Frame N+1 promotions stay isolated, then flush
    // via a one-shot post-layout ResizeObserver (runs right after Blink's normal
    // UpdateStyleAndLayout in the same frame -> 0 forced layout) with a
    // setTimeout(0) fallback when ResizeObserver does not auto-deliver.
    const tasks = Array.from(pendingScrollAreaRafTasks)
    pendingScrollAreaRafTasks.clear()
    let settled = false
    let postLayoutObserver: ResizeObserver | null = null
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null
    const flush = () => {
      if (settled) return
      settled = true
      postLayoutObserver?.disconnect()
      postLayoutObserver = null
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
      flushScrollAreaTaskBatch(tasks)
    }
    const rootEl = typeof document !== "undefined" ? document.documentElement : null
    if (typeof ResizeObserver === "function" && rootEl) {
      postLayoutObserver = new ResizeObserver(flush)
      postLayoutObserver.observe(rootEl)
    }
    fallbackTimer = setTimeout(flush, 0)
  })
}

function scheduleScrollAreaRafTask(task: ScrollAreaSyncTask, nextFrame = false) {
  cancelledScrollAreaTasks.delete(task)
  deleteIdleTask(task)
  if (typeof requestAnimationFrame !== "function") {
    pendingScrollAreaRafTasks.add(task)
    if (cancelScrollAreaPostFrame === null) cancelScrollAreaPostFrame = schedulePostFrame(flushPendingScrollAreaRafTasks)
    return
  }
  if (nextFrame && !pendingScrollAreaRafTasks.has(task)) {
    pendingScrollAreaNextFrameTasks.add(task)
    if (scrollAreaNextFrameRafId === null) {
      scrollAreaNextFrameRafId = requestAnimationFrame(() => {
        scrollAreaNextFrameRafId = null
        for (const deferred of pendingScrollAreaNextFrameTasks) pendingScrollAreaRafTasks.add(deferred)
        pendingScrollAreaNextFrameTasks.clear()
        armScrollAreaFrameFlush()
      })
    }
    return
  }
  pendingScrollAreaNextFrameTasks.delete(task)
  pendingScrollAreaRafTasks.add(task)
  armScrollAreaFrameFlush()
}

function cancelScrollAreaTask(task: ScrollAreaSyncTask) {
  cancelledScrollAreaTasks.add(task)
  pendingScrollAreaRafTasks.delete(task)
  pendingScrollAreaNextFrameTasks.delete(task)
  if (pendingScrollAreaRafTasks.size === 0) {
    if (scrollAreaRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollAreaRafId)
      scrollAreaRafId = null
    }
    cancelScrollAreaPostFrame?.()
    cancelScrollAreaPostFrame = null
  }
  if (pendingScrollAreaNextFrameTasks.size === 0 && scrollAreaNextFrameRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(scrollAreaNextFrameRafId)
    scrollAreaNextFrameRafId = null
  }
  deleteIdleTask(task)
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
  const scrollTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const syncTaskRef = React.useRef<ScrollAreaSyncTask | null>(null)
  const cachedDimsRef = React.useRef<CachedScrollAreaDimensions>({
    clientHeight: null,
    clientWidth: null,
    trackHeight: null,
    trackWidth: null,
    trackInsetY: null,
    trackInsetX: null,
  })
  const overflowEdgesRef = React.useRef<ScrollAreaOverflowEdges>({ xStart: false, xEnd: false, yStart: false, yEnd: false })
  const hiddenStateRef = React.useRef<ScrollAreaHiddenState>({ x: true, y: true })
  const scrollingRef = React.useRef(false)
  const hoveringRef = React.useRef(false)
  const hasMeasuredOnceRef = React.useRef(false)

  const [hiddenState, setHiddenState] = React.useState<ScrollAreaHiddenState>({ x: true, y: true })
  const [hovering, setHoveringState] = React.useState(false)

  const invalidateDimensions = React.useCallback(() => {
    const dims = cachedDimsRef.current
    dims.clientHeight = null
    dims.clientWidth = null
    dims.trackHeight = null
    dims.trackWidth = null
    dims.trackInsetY = null
    dims.trackInsetX = null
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
  const bindScrollbarYRef = React.useCallback((node: HTMLDivElement | null) => {
    if (scrollbarYRef.current !== node) {
      cachedDimsRef.current.trackHeight = null
      cachedDimsRef.current.trackInsetY = null
    }
    scrollbarYRef.current = node
    node?.toggleAttribute("data-scrolling", scrollingRef.current)
  }, [])
  const bindScrollbarXRef = React.useCallback((node: HTMLDivElement | null) => {
    if (scrollbarXRef.current !== node) {
      cachedDimsRef.current.trackWidth = null
      cachedDimsRef.current.trackInsetX = null
    }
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

  const getTrackInsets = React.useCallback(
    (scrollbar: HTMLDivElement, isVertical: boolean, forceRefresh: boolean): TrackInsets => {
      const dims = cachedDimsRef.current
      const cached = isVertical ? dims.trackInsetY : dims.trackInsetX
      if (!forceRefresh && cached !== null) return cached
      const insets = readTrackInsets(scrollbar, isVertical)
      if (isVertical) {
        dims.trackInsetY = insets
      } else {
        dims.trackInsetX = insets
      }
      return insets
    },
    [],
  )

  const readThumbGeometry = React.useCallback((forceRefresh = false): ScrollAreaGeometrySnapshot | null => {
    const viewport = viewportRef.current
    if (!viewport) return null
    const dims = cachedDimsRef.current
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
      if (!forceRefresh && dims.trackHeight !== null) {
        trackHeight = dims.trackHeight
      } else {
        const insetsY = getTrackInsets(scrollbarY, true, forceRefresh)
        trackHeight = Math.max(0, (scrollbarY.offsetHeight || clientHeight) - insetsY.start - insetsY.end)
        dims.trackHeight = trackHeight
      }
    } else {
      dims.trackHeight = null
      dims.trackInsetY = null
    }
    let trackWidth = 0
    if (scrollbarX) {
      if (!forceRefresh && dims.trackWidth !== null) {
        trackWidth = dims.trackWidth
      } else {
        const insetsX = getTrackInsets(scrollbarX, false, forceRefresh)
        trackWidth = Math.max(0, (scrollbarX.offsetWidth || clientWidth) - insetsX.start - insetsX.end)
        dims.trackWidth = trackWidth
      }
    } else {
      dims.trackWidth = null
      dims.trackInsetX = null
    }
    const { scrollTop, scrollLeft } = viewport
    return {
      scrollHeight, scrollWidth, clientHeight, clientWidth, scrollTop, scrollLeft, trackHeight, trackWidth,
    }
  }, [getTrackInsets])

  const applyThumbGeometry = React.useCallback((snap: ScrollAreaGeometrySnapshot) => {
    hasMeasuredOnceRef.current = true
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
      const proportionalHeight = Math.round((clientHeight / scrollHeight) * trackHeight)
      const thumbHeight = Math.min(trackHeight, Math.max(MIN_THUMB_SIZE_PX, proportionalHeight))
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
      const proportionalWidth = Math.round((clientWidth / scrollWidth) * trackWidth)
      const thumbWidth = Math.min(trackWidth, Math.max(MIN_THUMB_SIZE_PX, proportionalWidth))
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

  const syncThumbPositionNow = React.useCallback((forceRefresh = true) => {
    if (syncTaskRef.current) cancelScrollAreaTask(syncTaskRef.current)
    const snap = readThumbGeometry(forceRefresh)
    if (snap) applyThumbGeometry(snap)
  }, [applyThumbGeometry, readThumbGeometry])

  const setHovering = React.useCallback<React.Dispatch<React.SetStateAction<boolean>>>((value) => {
    const next = typeof value === "function" ? value(hoveringRef.current) : value
    if (hoveringRef.current === next) return
    hoveringRef.current = next
    setHoveringState(next)
    if (next && syncTaskRef.current && idleTaskDeadlines.has(syncTaskRef.current)) syncThumbPositionNow()
  }, [syncThumbPositionNow])

  const scheduleResizeMeasure = React.useCallback(() => {
    if (typeof ResizeObserver === "undefined") {
      syncThumbPositionNow()
      return
    }
    const task = getSyncTask()
    if (dragRef.current !== null) scheduleScrollAreaPostFrameTask(task)
    else if (hoveringRef.current || !hasMeasuredOnceRef.current) scheduleScrollAreaRafTask(task, true)
    else scheduleScrollAreaIdleTask(task)
  }, [getSyncTask, syncThumbPositionNow])

  const computeThumbPosition = React.useCallback(() => {
    invalidateDimensions()
    scheduleResizeMeasure()
  }, [invalidateDimensions, scheduleResizeMeasure])

  const onViewportResize = React.useCallback((entries?: readonly ResizeObserverEntry[]) => {
    invalidateDimensions()
    const rect = entries?.[0]?.contentRect
    if (entries?.length && rect && rect.height === 0 && rect.width === 0) return
    scheduleResizeMeasure()
  }, [invalidateDimensions, scheduleResizeMeasure])

  const onContentResize = React.useCallback((entries?: readonly ResizeObserverEntry[]) => {
    const rect = entries?.[0]?.contentRect
    if (entries?.length && rect && rect.height === 0 && rect.width === 0) return
    scheduleResizeMeasure()
  }, [scheduleResizeMeasure])

  const onScrollbarResize = React.useCallback((axis: "x" | "y", entries?: readonly ResizeObserverEntry[]) => {
    if (axis === "y") {
      cachedDimsRef.current.trackHeight = null
      cachedDimsRef.current.trackInsetY = null
    } else {
      cachedDimsRef.current.trackWidth = null
      cachedDimsRef.current.trackInsetX = null
    }
    const rect = entries?.[0]?.contentRect
    if (entries?.length && rect && (axis === "y" ? rect.height <= 0 : rect.width <= 0)) return
    scheduleResizeMeasure()
  }, [scheduleResizeMeasure])

  React.useEffect(() => {
    if (hiddenState.x && hiddenState.y) return
    if (typeof ResizeObserver === "undefined") {
      queueMicrotask(syncThumbPositionNow)
    }
  }, [hiddenState.x, hiddenState.y, syncThumbPositionNow])

  const onViewportScroll = React.useCallback((event?: React.UIEvent<HTMLDivElement>) => {
    if (typeof ResizeObserver === "undefined" || typeof requestAnimationFrame !== "function") {
      syncThumbPositionNow()
    } else {
      scheduleScrollAreaRafTask(getSyncTask(), Boolean(event?.isTrusted) || !hasMeasuredOnceRef.current)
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
      if (syncTaskRef.current && idleTaskDeadlines.has(syncTaskRef.current)) syncThumbPositionNow()

      const isVertical = orientation === "vertical"
      const maxScroll = Math.max(
        0,
        isVertical
          ? viewport.scrollHeight - viewport.clientHeight
          : viewport.scrollWidth - viewport.clientWidth,
      )
      const insets = getTrackInsets(scrollbar, isVertical, false)
      const rawTrackSize = isVertical
        ? (scrollbar.offsetHeight || viewport.clientHeight)
        : (scrollbar.offsetWidth || viewport.clientWidth)
      const trackSize = Math.max(0, rawTrackSize - insets.start - insets.end)
      if (isVertical) {
        cachedDimsRef.current.trackHeight = trackSize
      } else {
        cachedDimsRef.current.trackWidth = trackSize
      }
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
    [clearScrollTimer, getTrackInsets, setScrolling, syncThumbPositionNow],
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
      syncThumbPositionNow(false)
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

  const onThumbLostPointerCapture = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return
      onThumbPointerUp(event)
    },
    [onThumbPointerUp],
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
      const insets = getTrackInsets(scrollbar, isVertical, false)
      const trackSize = Math.max(0, (isVertical ? rect.height : rect.width) - insets.start - insets.end)
      const thumbSize = thumb ? (isVertical ? thumb.offsetHeight : thumb.offsetWidth) : 0
      const maxThumbOffset = Math.max(1, trackSize - thumbSize)
      const pointerPos = isVertical ? event.clientY - rect.top : event.clientX - rect.left
      const pointerOffset = pointerPos - insets.start - thumbSize / 2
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
    [getTrackInsets, syncThumbPositionNow],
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
      bindScrollbarYRef,
      bindScrollbarXRef,
      hiddenState,
      hovering,
      setHovering,
      computeThumbPosition,
      onViewportResize,
      onContentResize,
      onScrollbarResize,
      onViewportScroll,
      onTrackPointerDown,
      onThumbPointerDown,
      onThumbPointerMove,
      onThumbPointerUp,
      onThumbLostPointerCapture,
    }),
    [
      bindRootRef,
      bindScrollbarXRef,
      bindScrollbarYRef,
      bindViewportRef,
      computeThumbPosition,
      hiddenState,
      hovering,
      onContentResize,
      onScrollbarResize,
      onThumbLostPointerCapture,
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
