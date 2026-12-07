import { useLayoutEffect, useRef, type RefObject } from "react"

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

  useLayoutEffect(() => {
    const indicator = indicatorRef.current
    const container = containerRef.current
    if (!indicator || !container || !activeId) {
      if (indicator) indicator.removeAttribute("data-visible")
      placedRef.current = false
      return
    }
    const node = itemNodesRef.current.get(activeId)
    if (!node) {
      indicator.removeAttribute("data-visible")
      return
    }

    let y = 0
    let cursor: HTMLElement | null = node
    while (cursor && cursor !== container) {
      y += cursor.offsetTop
      cursor = cursor.offsetParent as HTMLElement | null
    }
    const h = node.offsetHeight

    if (!placedRef.current) {
      indicator.setAttribute("data-instant", "true")
    } else {
      indicator.removeAttribute("data-instant")
    }
    indicator.style.transform = `translate3d(0, ${y}px, 0)`
    indicator.style.height = `${h}px`
    indicator.setAttribute("data-visible", "true")
    placedRef.current = true
  }, [activeId, containerRef, indicatorRef, itemNodesRef, layoutKey])
}
