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
  hiddenState: ScrollAreaHiddenState
  overflowEdges: ScrollAreaOverflowEdges
  hovering: boolean
  scrolling: boolean
  setHovering: React.Dispatch<React.SetStateAction<boolean>>
  computeThumbPosition: () => void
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

export function useScrollAreaController(): ScrollAreaContextValue {
  const viewportRef = React.useRef<HTMLDivElement | null>(null)
  const scrollbarYRef = React.useRef<HTMLDivElement | null>(null)
  const thumbYRef = React.useRef<HTMLDivElement | null>(null)
  const scrollbarXRef = React.useRef<HTMLDivElement | null>(null)
  const thumbXRef = React.useRef<HTMLDivElement | null>(null)
  const dragRef = React.useRef<DragState | null>(null)
  const scrollTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollFrameRef = React.useRef<number | null>(null)

  const [hiddenState, setHiddenState] = React.useState<ScrollAreaHiddenState>({ x: true, y: true })
  const [overflowEdges, setOverflowEdges] = React.useState<ScrollAreaOverflowEdges>({
    xStart: false,
    xEnd: false,
    yStart: false,
    yEnd: false,
  })
  const [hovering, setHovering] = React.useState(false)
  const [scrolling, setScrolling] = React.useState(false)

  const clearScrollTimer = React.useCallback(() => {
    if (scrollTimerRef.current !== null) {
      clearTimeout(scrollTimerRef.current)
      scrollTimerRef.current = null
    }
  }, [])

  const clearScrollFrame = React.useCallback(() => {
    if (scrollFrameRef.current !== null) {
      window.cancelAnimationFrame(scrollFrameRef.current)
      scrollFrameRef.current = null
    }
  }, [])

  React.useEffect(() => () => {
    clearScrollTimer()
    clearScrollFrame()
  }, [clearScrollFrame, clearScrollTimer])

  const computeThumbPosition = React.useCallback(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    const scrollbarY = scrollbarYRef.current
    const thumbY = thumbYRef.current
    const scrollbarX = scrollbarXRef.current
    const thumbX = thumbXRef.current

    const scrollHeight = viewport.scrollHeight
    const scrollWidth = viewport.scrollWidth
    const clientHeight = viewport.clientHeight
    const clientWidth = viewport.clientWidth
    const scrollTop = viewport.scrollTop
    const scrollLeft = viewport.scrollLeft

    if (scrollHeight === 0 || scrollWidth === 0) return

    const trackHeight = scrollbarY ? (scrollbarY.offsetHeight || clientHeight) : 0
    const existingThumbH = thumbY ? thumbY.offsetHeight : 0
    const trackWidth = scrollbarX ? (scrollbarX.offsetWidth || clientWidth) : 0
    const existingThumbW = thumbX ? thumbX.offsetWidth : 0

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
      const effectiveThumbH = existingThumbH > 0 ? existingThumbH : thumbHeight
      const maxThumbOffsetY = Math.max(0, trackHeight - effectiveThumbH)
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
      const effectiveThumbW = existingThumbW > 0 ? existingThumbW : thumbWidth
      const maxThumbOffsetX = Math.max(0, trackWidth - effectiveThumbW)
      const offsetX = maxScrollX > 0 ? Math.max(0, Math.min(maxThumbOffsetX, (scrollLeft / maxScrollX) * maxThumbOffsetX)) : 0
      const nextTransformX = `translate3d(${offsetX}px,0,0)`
      if (thumbX.style.transform !== nextTransformX) {
        thumbX.style.transform = nextTransformX
      }
    }

    setHiddenState((prev) => (prev.x === hiddenX && prev.y === hiddenY ? prev : { x: hiddenX, y: hiddenY }))

    const nextEdges: ScrollAreaOverflowEdges = {
      xStart: !hiddenX && scrollLeft > OVERFLOW_EPSILON_PX,
      xEnd: !hiddenX && maxScrollX - scrollLeft > OVERFLOW_EPSILON_PX,
      yStart: !hiddenY && scrollTop > OVERFLOW_EPSILON_PX,
      yEnd: !hiddenY && maxScrollY - scrollTop > OVERFLOW_EPSILON_PX,
    }
    setOverflowEdges((prev) => (
      prev.xStart === nextEdges.xStart
      && prev.xEnd === nextEdges.xEnd
      && prev.yStart === nextEdges.yStart
      && prev.yEnd === nextEdges.yEnd
        ? prev
        : nextEdges
    ))
  }, [])

  React.useEffect(() => {
    if (hiddenState.x && hiddenState.y) return
    if (typeof ResizeObserver === "undefined") {
      queueMicrotask(computeThumbPosition)
    }
  }, [computeThumbPosition, hiddenState.x, hiddenState.y])

  const onViewportScroll = React.useCallback(() => {
    if (typeof ResizeObserver === "undefined") {
      computeThumbPosition()
    } else if (scrollFrameRef.current === null) {
      scrollFrameRef.current = window.requestAnimationFrame(() => {
        scrollFrameRef.current = null
        computeThumbPosition()
      })
    }
    setScrolling(true)
    clearScrollTimer()
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null
      if (!dragRef.current) setScrolling(false)
    }, SCROLL_IDLE_TIMEOUT_MS)
  }, [clearScrollTimer, computeThumbPosition])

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
    [clearScrollTimer],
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
      computeThumbPosition()
    },
    [computeThumbPosition],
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
    [clearScrollTimer],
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
      computeThumbPosition()
    },
    [computeThumbPosition],
  )

  return React.useMemo(
    () => ({
      viewportRef,
      scrollbarYRef,
      thumbYRef,
      scrollbarXRef,
      thumbXRef,
      hiddenState,
      overflowEdges,
      hovering,
      scrolling,
      setHovering,
      computeThumbPosition,
      onViewportScroll,
      onTrackPointerDown,
      onThumbPointerDown,
      onThumbPointerMove,
      onThumbPointerUp,
    }),
    [
      computeThumbPosition,
      hiddenState,
      hovering,
      onThumbPointerDown,
      onThumbPointerMove,
      onThumbPointerUp,
      onTrackPointerDown,
      onViewportScroll,
      overflowEdges,
      scrolling,
    ],
  )
}

export function useScrollAreaElementObserver(
  elementRef: React.RefObject<HTMLDivElement | null>,
  onResize: (() => void) | undefined,
  fallbackMicrotaskWhenNoObserver: boolean,
) {
  React.useEffect(() => {
    const element = elementRef.current
    if (!element || !onResize) return
    if (typeof ResizeObserver === "undefined") {
      if (fallbackMicrotaskWhenNoObserver) {
        queueMicrotask(onResize)
      }
      return
    }
    const observer = new ResizeObserver(onResize)
    observer.observe(element)
    return () => observer.disconnect()
  }, [elementRef, fallbackMicrotaskWhenNoObserver, onResize])
}
