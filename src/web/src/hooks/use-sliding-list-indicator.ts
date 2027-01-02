import { useEffect, useRef, type RefObject } from "react"
import { schedulePostFrame } from "@/lib/post-frame"

/**
 * Tracks the active item inside a listbox container and positions a GPU-composited
 * sliding indicator element (`translate3d` + `height`) across section boundaries.
 */
export function useSlidingListIndicator(
  containerRef: RefObject<HTMLElement | null>,
  indicatorRef: RefObject<HTMLElement | null>,
  itemNodesRef: RefObject<Map<string, HTMLElement>>,
  activeId: string | undefined,
  layoutKey: unknown,
): void {
  const placedRef = useRef(false)
  const lastElRef = useRef<HTMLElement | null>(null)
  const lastYRef = useRef<number | null>(null)
  const lastHeightRef = useRef<number | null>(null)
  const latestActiveIdRef = useRef(activeId)
  const cancelPendingRef = useRef<(() => void) | null>(null)

  useEffect(() => () => {
    cancelPendingRef.current?.()
    cancelPendingRef.current = null
  }, [])

  useEffect(() => {
    latestActiveIdRef.current = activeId
    const indicator = indicatorRef.current
    const container = containerRef.current
    if (!indicator || !container || !activeId) {
      cancelPendingRef.current?.()
      cancelPendingRef.current = null
      if (placedRef.current) indicator?.removeAttribute("data-visible")
      placedRef.current = false
      lastElRef.current = null
      lastYRef.current = null
      lastHeightRef.current = null
      return
    }

    const place = () => {
      cancelPendingRef.current = null
      const el = indicatorRef.current
      const root = containerRef.current
      const node = latestActiveIdRef.current ? itemNodesRef.current.get(latestActiveIdRef.current) : undefined
      if (!el || !root || !node) {
        if (placedRef.current) el?.removeAttribute("data-visible")
        placedRef.current = false
        lastElRef.current = null
        lastYRef.current = null
        lastHeightRef.current = null
        return
      }
      let y = 0
      for (let cursor: HTMLElement | null = node; cursor && cursor !== root; cursor = cursor.offsetParent as HTMLElement | null) {
        y += cursor.offsetTop
      }
      const h = node.offsetHeight
      const isInitial = !placedRef.current || lastElRef.current !== el
      if (isInitial || el.hasAttribute("data-instant")) {
        el.toggleAttribute("data-instant", isInitial)
      }
      if (isInitial || lastYRef.current !== y) {
        el.style.transform = `translate3d(0, ${y}px, 0)`
        lastYRef.current = y
      }
      if (isInitial || lastHeightRef.current !== h) {
        el.style.height = `${h}px`
        lastHeightRef.current = h
      }
      if (isInitial) {
        el.setAttribute("data-visible", "true")
        placedRef.current = true
        lastElRef.current = el
      }
    }

    if (typeof requestAnimationFrame !== "function") {
      place()
      return
    }
    // Keep any in-flight frame alive across rapid key-hold activeId updates so
    // held ArrowDown/ArrowUp paints smoothly every frame without starving.
    if (cancelPendingRef.current) return
    let cancelPostFrame: (() => void) | null = null
    const rafId = requestAnimationFrame(() => {
      cancelPostFrame = schedulePostFrame(place)
    })
    cancelPendingRef.current = () => {
      cancelAnimationFrame(rafId)
      cancelPostFrame?.()
    }
  }, [activeId, containerRef, indicatorRef, itemNodesRef, layoutKey])
}
