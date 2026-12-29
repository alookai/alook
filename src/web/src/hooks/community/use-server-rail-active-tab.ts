"use client"

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { RAIL_ICON_SIZE, RAIL_VIEWPORT_PADDING_Y } from "@/lib/community/navigation/server-rail-layout"

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

export type RailActiveTabGeometry = {
  readonly top: number
  readonly left: number
  readonly height: number
  readonly flushTop: boolean
  readonly visible: boolean
  readonly animate: boolean
  readonly folderTransition?: boolean
}

const TAB_PADDING = 4

function snapDevicePixel(value: number): number {
  const dpr = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
  return Math.round(value * dpr) / dpr
}

type MeasuredActiveTab = Omit<RailActiveTabGeometry, "animate" | "folderTransition"> & {
  readonly kind: string
}

type CachedNavGeometry = {
  readonly scrollTopInNav: number
  readonly scrollBottomInNav: number
  readonly boxLeftInNav: number
}

function computeAnalyticalActiveTab(
  cached: CachedNavGeometry,
  analyticalOffset: number,
  scrollTop: number,
  kind: string,
): MeasuredActiveTab {
  const targetBoxTop = cached.scrollTopInNav + RAIL_VIEWPORT_PADDING_Y + analyticalOffset - scrollTop
  const top = snapDevicePixel(targetBoxTop - TAB_PADDING)
  const left = snapDevicePixel(Math.max(0, cached.boxLeftInNav - TAB_PADDING))
  const height = snapDevicePixel(RAIL_ICON_SIZE + TAB_PADDING * 2)
  const visible =
    targetBoxTop + RAIL_ICON_SIZE > cached.scrollTopInNav + 8
    && targetBoxTop < cached.scrollBottomInNav - 8
  return { top, left, height, flushTop: kind === "home", visible, kind }
}

function measureActiveTab(
  nav: HTMLElement,
  scrollEl: HTMLElement | null,
  analyticalOffset?: number,
  cachedNavGeometryRef?: RefObject<CachedNavGeometry | null>,
  cachedScrollTopRef?: RefObject<number | null>,
): MeasuredActiveTab | null {
  const target = nav.querySelector<HTMLElement>("[data-rail-active-tab-target]")
  if (!target) return null
  const kind = target.dataset.railActiveTabTarget ?? "server"

  // Analytical fast path during folder motion: zero DOM geometry reads
  // (avoids UpdateLayoutTree/Layout forced reflow right after React mutates folder DOM).
  if (
    analyticalOffset !== undefined
    && analyticalOffset >= 0
    && scrollEl
    && scrollEl.contains(target)
    && cachedNavGeometryRef?.current
    && cachedScrollTopRef
    && cachedScrollTopRef.current !== null
  ) {
    return computeAnalyticalActiveTab(
      cachedNavGeometryRef.current,
      analyticalOffset,
      cachedScrollTopRef.current,
      kind,
    )
  }

  const iconBox = target.querySelector<HTMLElement>("[data-rail-active-tab-box]")
    ?? target.querySelector<HTMLElement>(
      "[data-rail-drag-preview], [data-testid='community-home-button'], [data-slot='community-rail-folder-backdrop']",
    )
    ?? target
  const navRect = nav.getBoundingClientRect()
  if (navRect.height <= 0) return null

  const scaleX = nav.offsetWidth > 0 && navRect.width > 0 ? navRect.width / nav.offsetWidth : 1
  const scaleY = nav.offsetHeight > 0 && navRect.height > 0 ? navRect.height / nav.offsetHeight : 1

  const flushTop = kind === "home"

  if (
    analyticalOffset !== undefined
    && analyticalOffset >= 0
    && scrollEl
    && scrollEl.contains(target)
  ) {
    const scrollRect = scrollEl.getBoundingClientRect()
    const boxRect = iconBox.getBoundingClientRect()
    const scrollTopInNav = (scrollRect.top - navRect.top) / scaleY
    const scrollBottomInNav = (scrollRect.bottom - navRect.top) / scaleY
    const fallbackLeft = nav.offsetWidth > 0 ? (nav.offsetWidth - RAIL_ICON_SIZE) / 2 : 8
    const boxLeftInNav = boxRect.width > 0 ? (boxRect.left - navRect.left) / scaleX : fallbackLeft
    const scrollTop = scrollEl.scrollTop
    if (cachedNavGeometryRef) {
      cachedNavGeometryRef.current = { scrollTopInNav, scrollBottomInNav, boxLeftInNav }
    }
    if (cachedScrollTopRef) {
      cachedScrollTopRef.current = scrollTop
    }
    return computeAnalyticalActiveTab(
      { scrollTopInNav, scrollBottomInNav, boxLeftInNav },
      analyticalOffset,
      scrollTop,
      kind,
    )
  }

  let boxRect = iconBox.getBoundingClientRect()
  let effectiveTop = boxRect.top

  const drawer = target.closest<HTMLElement>("[data-rail-folder-drawer]")
  const folderSurface = drawer?.closest<HTMLElement>("[data-slot='community-rail-folder-surface']")
  const folderHeader = folderSurface?.querySelector<HTMLElement>("[data-rail-active-tab-box]")
    ?? folderSurface?.querySelector<HTMLElement>("[data-rail-drag-preview]")
  if (drawer && folderHeader) {
    const headerRect = folderHeader.getBoundingClientRect()
    const drawerRect = drawer.getBoundingClientRect()
    if (boxRect.height <= 0) {
      boxRect = headerRect
      effectiveTop = headerRect.top
    } else if (headerRect.height > 0 && boxRect.bottom > drawerRect.bottom + scaleY) {
      effectiveTop = Math.min(boxRect.top, Math.max(headerRect.top, drawerRect.bottom - boxRect.height))
    }
  }

  if (boxRect.height <= 0) return null

  const top = snapDevicePixel((effectiveTop - navRect.top) / scaleY - TAB_PADDING)
  const left = snapDevicePixel(Math.max(0, (boxRect.left - navRect.left) / scaleX - TAB_PADDING))
  const height = snapDevicePixel(boxRect.height / scaleY + TAB_PADDING * 2)

  let visible = true
  if (scrollEl && scrollEl.contains(target)) {
    const scrollRect = scrollEl.getBoundingClientRect()
    const effectiveBottom = effectiveTop + boxRect.height
    const margin = 8 * scaleY
    visible = effectiveBottom > scrollRect.top + margin && effectiveTop < scrollRect.bottom - margin
    if (cachedNavGeometryRef) {
      cachedNavGeometryRef.current = {
        scrollTopInNav: (scrollRect.top - navRect.top) / scaleY,
        scrollBottomInNav: (scrollRect.bottom - navRect.top) / scaleY,
        boxLeftInNav: (boxRect.left - navRect.left) / scaleX,
      }
    }
    if (cachedScrollTopRef) {
      cachedScrollTopRef.current = scrollEl.scrollTop
    }
  }

  return { top, left, height, flushTop, visible, kind }
}

/**
 * Tracks the active Server/Home/Folder icon inside the Server Rail so a single
 * persistent folder-tab backdrop can smoothly glide between targets while
 * staying locked without transition lag during scroll, folder expand/collapse,
 * or resize.
 */
export function useServerRailActiveTab({
  navRef,
  scrollRef,
  activeKey,
  layoutKey = "",
  activeEntityOffset,
  folderMotionActive = false,
  hidden,
}: {
  navRef: RefObject<HTMLElement | null>
  scrollRef: RefObject<HTMLElement | null>
  activeKey: string
  layoutKey?: string
  activeEntityOffset?: number
  folderMotionActive?: boolean
  hidden?: boolean
}): RailActiveTabGeometry | null {
  const [geometry, setGeometry] = useState<RailActiveTabGeometry | null>(null)
  const prevStateRef = useRef<{ activeKey: string; layoutKey: string; kind: string; offset?: number } | null>(null)
  const cachedNavGeometryRef = useRef<CachedNavGeometry | null>(null)
  const cachedScrollTopRef = useRef<number | null>(null)

  useIsomorphicLayoutEffect(() => {
    const nav = navRef.current
    const scrollEl = scrollRef.current
    if (!nav) return

    const analyticalOffset = folderMotionActive ? activeEntityOffset : undefined

    let didInitialSync = false
    const syncInitial = () => {
      didInitialSync = true
      const next = measureActiveTab(
        nav,
        scrollEl,
        analyticalOffset,
        cachedNavGeometryRef,
        cachedScrollTopRef,
      )
      const prev = prevStateRef.current
      const activeChanged = prev !== null && prev.activeKey !== activeKey
      const layoutChanged = prev !== null && prev.layoutKey !== layoutKey
      const collapsedIntoFolder = !activeChanged && layoutChanged && prev?.kind === "server" && next?.kind === "folder"
      const offsetMoved =
        !activeChanged
        && layoutChanged
        && folderMotionActive
        && prev?.offset !== undefined
        && activeEntityOffset !== undefined
        && prev.offset !== activeEntityOffset

      if (!next) {
        prevStateRef.current = { activeKey, layoutKey, kind: prev?.kind ?? "", offset: activeEntityOffset }
        if (!nav.querySelector("[data-rail-active-tab-target]")) {
          setGeometry(null)
        }
        return
      }
      prevStateRef.current = { activeKey, layoutKey, kind: next.kind, offset: activeEntityOffset }
      setGeometry({
        top: next.top,
        left: next.left,
        height: next.height,
        flushTop: next.flushTop,
        visible: next.visible && !hidden,
        animate: activeChanged || collapsedIntoFolder || offsetMoved,
        folderTransition: collapsedIntoFolder || offsetMoved,
      })
    }

    const syncStatic = (invalidateCache = false) => {
      if (invalidateCache) {
        cachedNavGeometryRef.current = null
      }
      if (!didInitialSync) {
        syncInitial()
        return
      }
      const next = measureActiveTab(
        nav,
        scrollEl,
        analyticalOffset,
        invalidateCache ? cachedNavGeometryRef : undefined,
        invalidateCache ? cachedScrollTopRef : undefined,
      )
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
        ) {
          return current
        }
        return {
          top: next.top,
          left: next.left,
          height: next.height,
          flushTop: next.flushTop,
          visible,
          animate: false,
          folderTransition: false,
        }
      })
    }

    const handleScroll = () => {
      if (scrollEl) cachedScrollTopRef.current = scrollEl.scrollTop
      syncStatic(false)
    }
    const handleViewportResize = () => {
      syncStatic(true)
    }
    const handleResizeEntries = (entries: readonly ResizeObserverEntry[]) => {
      const navOrScrollResized = entries.some((entry) => entry.target === nav || entry.target === scrollEl)
      syncStatic(navOrScrollResized)
    }

    scrollEl?.addEventListener("scroll", handleScroll, { passive: true })
    window.addEventListener("resize", handleViewportResize, { passive: true })
    window.addEventListener("alook:geometry-change", handleViewportResize)
    window.visualViewport?.addEventListener("resize", handleViewportResize)
    const target = nav.querySelector<HTMLElement>("[data-rail-active-tab-target]")
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(handleResizeEntries) : null
    if (observer) {
      if (folderMotionActive) {
        syncInitial()
      }
      observer.observe(nav)
      if (scrollEl) observer.observe(scrollEl)
      if (target) {
        observer.observe(target)
      } else {
        prevStateRef.current = { activeKey, layoutKey, kind: prevStateRef.current?.kind ?? "", offset: activeEntityOffset }
        didInitialSync = true
        setGeometry(null)
      }
    } else {
      syncInitial()
    }
    return () => {
      scrollEl?.removeEventListener("scroll", handleScroll)
      window.removeEventListener("resize", handleViewportResize)
      window.removeEventListener("alook:geometry-change", handleViewportResize)
      window.visualViewport?.removeEventListener("resize", handleViewportResize)
      observer?.disconnect()
    }
  }, [activeEntityOffset, activeKey, folderMotionActive, hidden, layoutKey, navRef, scrollRef])

  return geometry
}
