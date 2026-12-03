"use client"

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"

export type RailActiveTabGeometry = {
  readonly top: number
  readonly left: number
  readonly height: number
  readonly flushTop: boolean
  readonly visible: boolean
  readonly animate: boolean
}

const TAB_PADDING = 4

function snapDevicePixel(value: number): number {
  const dpr = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
  return Math.round(value * dpr) / dpr
}

function measureActiveTab(
  nav: HTMLElement,
  scrollEl: HTMLElement | null,
): Omit<RailActiveTabGeometry, "animate"> | null {
  const target = nav.querySelector<HTMLElement>("[data-rail-active-tab-target]")
  if (!target) return null
  const iconBox = target.querySelector<HTMLElement>(
    "[data-rail-drag-preview], [data-testid='community-home-button'], [data-slot='community-rail-folder-backdrop']",
  ) ?? target
  const navRect = nav.getBoundingClientRect()
  const boxRect = iconBox.getBoundingClientRect()
  if (navRect.height <= 0 || boxRect.height <= 0) return null

  const kind = target.dataset.railActiveTabTarget
  const top = snapDevicePixel(boxRect.top - navRect.top - TAB_PADDING)
  const left = snapDevicePixel(Math.max(0, boxRect.left - navRect.left - TAB_PADDING))
  const height = snapDevicePixel(boxRect.height + TAB_PADDING * 2)
  const flushTop = kind === "home"

  let visible = true
  if (scrollEl && scrollEl.contains(target)) {
    const scrollRect = scrollEl.getBoundingClientRect()
    visible = boxRect.bottom > scrollRect.top + 8 && boxRect.top < scrollRect.bottom - 8
  }

  return { top, left, height, flushTop, visible }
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
          && current.left === next.left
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
    window.addEventListener("resize", syncStatic, { passive: true })
    window.visualViewport?.addEventListener("resize", syncStatic)
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(syncStatic) : null
    observer?.observe(nav)
    if (scrollEl) observer?.observe(scrollEl)
    const target = nav.querySelector<HTMLElement>("[data-rail-active-tab-target]")
    if (target) observer?.observe(target)
    return () => {
      scrollEl?.removeEventListener("scroll", syncStatic)
      window.removeEventListener("resize", syncStatic)
      window.visualViewport?.removeEventListener("resize", syncStatic)
      observer?.disconnect()
    }
  }, [activeKey, hidden, navRef, scrollRef])

  return geometry
}
