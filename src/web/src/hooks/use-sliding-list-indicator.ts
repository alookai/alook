import { useEffect, useRef, type RefObject } from "react"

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
  const lastHeightRef = useRef<number | null>(null)

  useEffect(() => {
    const indicator = indicatorRef.current
    const container = containerRef.current
    if (!indicator || !container || !activeId) {
      if (indicator) indicator.removeAttribute("data-visible")
      placedRef.current = false
      lastHeightRef.current = null
      return
    }

    const place = () => {
      const currentIndicator = indicatorRef.current
      const currentContainer = containerRef.current
      if (!currentIndicator || !currentContainer) return
      const node = itemNodesRef.current.get(activeId)
      if (!node) {
        currentIndicator.removeAttribute("data-visible")
        return
      }

      let y = 0
      let cursor: HTMLElement | null = node
      while (cursor && cursor !== currentContainer) {
        y += cursor.offsetTop
        cursor = cursor.offsetParent as HTMLElement | null
      }
      const h = node.offsetHeight

      if (!placedRef.current) {
        currentIndicator.setAttribute("data-instant", "true")
      } else {
        currentIndicator.removeAttribute("data-instant")
      }
      currentIndicator.style.transform = `translate3d(0, ${y}px, 0)`
      if (lastHeightRef.current !== h) {
        currentIndicator.style.height = `${h}px`
        lastHeightRef.current = h
      }
      currentIndicator.setAttribute("data-visible", "true")
      placedRef.current = true
    }

    if (typeof requestAnimationFrame !== "function") {
      place()
      return
    }
    let cancelled = false
    let channel: MessageChannel | null = null
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null
    const rafId = requestAnimationFrame(() => {
      if (cancelled) return
      if (typeof MessageChannel !== "undefined") {
        channel = new MessageChannel()
        channel.port1.onmessage = () => {
          if (!cancelled) place()
        }
        channel.port2.postMessage(null)
        return
      }
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null
        if (!cancelled) place()
      }, 0)
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(rafId)
      if (channel) {
        channel.port1.onmessage = null
        channel.port1.close()
        channel.port2.close()
      }
      if (fallbackTimer !== null) clearTimeout(fallbackTimer)
    }
  }, [activeId, containerRef, indicatorRef, itemNodesRef, layoutKey])
}
