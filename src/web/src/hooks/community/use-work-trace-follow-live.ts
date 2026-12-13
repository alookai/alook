import { useEffect, type RefObject } from "react"

export const WORK_TRACE_FOLLOW_BOTTOM_THRESHOLD_PX = 8

export function isViewportAtBottom(
  viewport: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
  thresholdPx = WORK_TRACE_FOLLOW_BOTTOM_THRESHOLD_PX,
): boolean {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= thresholdPx
}

function pinViewportToBottom(viewport: HTMLElement): number | null {
  const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
  if (Math.abs(viewport.scrollTop - maxScrollTop) <= 1) return null
  viewport.scrollTop = viewport.scrollHeight
  return viewport.scrollTop
}

export function useWorkTraceFollowLive({
  viewportRef,
  active,
}: {
  viewportRef: RefObject<HTMLDivElement | null>
  active: boolean
}): void {
  useEffect(() => {
    if (!active) return
    const viewport = viewportRef.current
    if (!viewport) return

    let followLive = true
    let lastProgrammaticScrollTop = pinViewportToBottom(viewport)

    const handleScroll = () => {
      if (
        lastProgrammaticScrollTop !== null
        && Math.abs(viewport.scrollTop - lastProgrammaticScrollTop) <= 1
      ) {
        lastProgrammaticScrollTop = null
        return
      }
      lastProgrammaticScrollTop = null
      followLive = isViewportAtBottom(viewport)
    }

    viewport.addEventListener("scroll", handleScroll, { passive: true })

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        if (!followLive) return
        const pinnedTop = pinViewportToBottom(viewport)
        if (pinnedTop !== null) {
          lastProgrammaticScrollTop = pinnedTop
        }
      })
      observer.observe(viewport)
      const content = viewport.firstElementChild
      if (content) {
        observer.observe(content)
      }
    }

    return () => {
      viewport.removeEventListener("scroll", handleScroll)
      observer?.disconnect()
    }
  }, [active, viewportRef])
}
