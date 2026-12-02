"use client"

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"

export type RailActiveTabGeometry = {
  readonly top: number
  readonly height: number
  readonly flushTop: boolean
  readonly visible: boolean
  readonly animate: boolean
}

const TAB_VERTICAL_PADDING = 4

function measureActiveTab(
  nav: HTMLElement,
  scrollEl: HTMLElement | null,
): Omit<RailActiveTabGeometry, "animate"> | null {
  const target = nav.querySelector<HTMLElement>("[data-rail-active-tab-target]")
  if (!target) return null
  const navRect = nav.getBoundingClientRect()
  const targetRect = target.getBoundingClientRect()
  if (navRect.height <= 0 || targetRect.height <= 0) return null

  const kind = target.dataset.railActiveTabTarget
  const top = Math.round(targetRect.top - navRect.top - TAB_VERTICAL_PADDING)
  const height = Math.round(targetRect.height + TAB_VERTICAL_PADDING * 2)
  const flushTop = kind === "home"

  let visible = true
  if (scrollEl && scrollEl.contains(target)) {
    const scrollRect = scrollEl.getBoundingClientRect()
    visible = targetRect.bottom > scrollRect.top + 8 && targetRect.top < scrollRect.bottom - 8
  }

  return { top, height, flushTop, visible }
}

/**
 * Tracks the active Server/Home/Folder icon inside the Server Rail so a single
 * persistent folder-tab backdrop can smoothly glide between targets while
 * staying locked without transition lag during scroll or resize.
 */
export function useServerRailActiveTab({
  navRef,
  scrollRef,
  activeKey,
  hidden,
}: {
  navRef: RefObject<HTMLElement | null>
  scrollRef: RefObject<HTMLElement | null>
  activeKey: string
  hidden?: boolean
}): RailActiveTabGeometry | null {
  const [geometry, setGeometry] = useState<RailActiveTabGeometry | null>(null)
  const prevKeyRef = useRef<string | null>(null)

  useLayoutEffect(() => {
    const nav = navRef.current
    if (!nav) return
    const next = measureActiveTab(nav, scrollRef.current)
    const keyChanged = prevKeyRef.current !== null && prevKeyRef.current !== activeKey
    prevKeyRef.current = activeKey
    if (!next) {
      setGeometry(null)
      return
    }
    setGeometry({
      ...next,
      visible: next.visible && !hidden,
      animate: keyChanged,
    })
  }, [activeKey, hidden, navRef, scrollRef])

  useEffect(() => {
    const nav = navRef.current
    const scrollEl = scrollRef.current
    if (!nav) return

    const syncStatic = () => {
      const next = measureActiveTab(nav, scrollEl)
      if (!next) return
      setGeometry((current) => {
        const visible = next.visible && !hidden
        if (
          current
          && current.top === next.top
          && current.height === next.height
          && current.flushTop === next.flushTop
          && current.visible === visible
          && !current.animate
        ) {
          return current
        }
        return { ...next, visible, animate: false }
      })
    }

    scrollEl?.addEventListener("scroll", syncStatic, { passive: true })
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(syncStatic) : null
    observer?.observe(nav)
    if (scrollEl) observer?.observe(scrollEl)
    return () => {
      scrollEl?.removeEventListener("scroll", syncStatic)
      observer?.disconnect()
    }
  }, [activeKey, hidden, navRef, scrollRef])

  return geometry
}
