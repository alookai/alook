"use client"

import { useEffect, useRef, useState, type RefObject } from "react"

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
const FOLDER_TRANSITION_TRACK_MS = 260

function snapDevicePixel(value: number): number {
  const dpr = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1
  return Math.round(value * dpr) / dpr
}

type MeasuredActiveTab = Omit<RailActiveTabGeometry, "animate" | "folderTransition"> & {
  readonly kind: string
}

function measureActiveTab(
  nav: HTMLElement,
  scrollEl: HTMLElement | null,
): MeasuredActiveTab | null {
  const target = nav.querySelector<HTMLElement>("[data-rail-active-tab-target]")
  if (!target) return null
  const iconBox = target.querySelector<HTMLElement>("[data-rail-active-tab-box]")
    ?? target.querySelector<HTMLElement>(
      "[data-rail-drag-preview], [data-testid='community-home-button'], [data-slot='community-rail-folder-backdrop']",
    )
    ?? target
  const navRect = nav.getBoundingClientRect()
  if (navRect.height <= 0) return null

  const scaleX = nav.offsetWidth > 0 && navRect.width > 0 ? navRect.width / nav.offsetWidth : 1
  const scaleY = nav.offsetHeight > 0 && navRect.height > 0 ? navRect.height / nav.offsetHeight : 1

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

  const kind = target.dataset.railActiveTabTarget ?? "server"
  const top = snapDevicePixel((effectiveTop - navRect.top) / scaleY - TAB_PADDING)
  const left = snapDevicePixel(Math.max(0, (boxRect.left - navRect.left) / scaleX - TAB_PADDING))
  const height = snapDevicePixel(boxRect.height / scaleY + TAB_PADDING * 2)
  const flushTop = kind === "home"

  let visible = true
  if (scrollEl && scrollEl.contains(target)) {
    const scrollRect = scrollEl.getBoundingClientRect()
    const effectiveBottom = effectiveTop + boxRect.height
    const margin = 8 * scaleY
    visible = effectiveBottom > scrollRect.top + margin && effectiveTop < scrollRect.bottom - margin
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
  hidden,
}: {
  navRef: RefObject<HTMLElement | null>
  scrollRef: RefObject<HTMLElement | null>
  activeKey: string
  layoutKey?: string
  hidden?: boolean
}): RailActiveTabGeometry | null {
  const [geometry, setGeometry] = useState<RailActiveTabGeometry | null>(null)
  const prevStateRef = useRef<{ activeKey: string; layoutKey: string; kind: string } | null>(null)

  useEffect(() => {
    const nav = navRef.current
    const scrollEl = scrollRef.current
    if (!nav) return

    let didInitialSync = false
    const syncInitial = () => {
      didInitialSync = true
      const next = measureActiveTab(nav, scrollEl)
      const prev = prevStateRef.current
      const activeChanged = prev !== null && prev.activeKey !== activeKey
      const layoutChanged = prev !== null && prev.layoutKey !== layoutKey
      const collapsedIntoFolder = !activeChanged && layoutChanged && prev?.kind === "server" && next?.kind === "folder"

      if (!next) {
        prevStateRef.current = { activeKey, layoutKey, kind: prev?.kind ?? "" }
        if (!nav.querySelector("[data-rail-active-tab-target]")) {
          setGeometry(null)
        }
        return
      }
      prevStateRef.current = { activeKey, layoutKey, kind: next.kind }
      setGeometry({
        top: next.top,
        left: next.left,
        height: next.height,
        flushTop: next.flushTop,
        visible: next.visible && !hidden,
        animate: activeChanged || collapsedIntoFolder,
        folderTransition: collapsedIntoFolder,
      })
    }

    const syncStatic = () => {
      if (!didInitialSync) {
        syncInitial()
        return
      }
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

    let rafId: number | null = null
    const stopTracking = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
    }
    // Track folder grid-template-rows expand/collapse (150ms ease-out) frame-by-frame
    // whenever a real CSS drawer transition runs so the cutout stays pixel-locked
    // without queueing idle animation frames when no transition is active.
    const startFolderTracking = (event: TransitionEvent) => {
      if (event.propertyName !== "grid-template-rows") return
      if (typeof requestAnimationFrame !== "function") return
      stopTracking()
      const startTime = typeof performance !== "undefined" ? performance.now() : Date.now()
      const step = () => {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now()
        const target = nav.querySelector<HTMLElement>("[data-rail-active-tab-target]")
        if (target?.dataset.railActiveTabTarget !== "folder") {
          syncStatic()
        }
        if (now - startTime < FOLDER_TRANSITION_TRACK_MS) {
          rafId = requestAnimationFrame(step)
        } else {
          rafId = null
          syncStatic()
        }
      }
      rafId = requestAnimationFrame(step)
    }
    const endFolderTracking = (event: TransitionEvent) => {
      if (event.propertyName !== "grid-template-rows") return
      stopTracking()
      syncStatic()
    }

    nav.addEventListener("transitionrun", startFolderTracking)
    nav.addEventListener("transitionend", endFolderTracking)
    nav.addEventListener("transitioncancel", endFolderTracking)
    scrollEl?.addEventListener("scroll", syncStatic, { passive: true })
    window.addEventListener("resize", syncStatic, { passive: true })
    window.addEventListener("alook:geometry-change", syncStatic)
    window.visualViewport?.addEventListener("resize", syncStatic)
    const target = nav.querySelector<HTMLElement>("[data-rail-active-tab-target]")
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(syncStatic) : null
    if (observer) {
      observer.observe(nav)
      if (scrollEl) observer.observe(scrollEl)
      if (target) {
        observer.observe(target)
      } else {
        prevStateRef.current = { activeKey, layoutKey, kind: prevStateRef.current?.kind ?? "" }
        didInitialSync = true
        setGeometry(null)
      }
    } else {
      syncInitial()
    }
    return () => {
      stopTracking()
      nav.removeEventListener("transitionrun", startFolderTracking)
      nav.removeEventListener("transitionend", endFolderTracking)
      nav.removeEventListener("transitioncancel", endFolderTracking)
      scrollEl?.removeEventListener("scroll", syncStatic)
      window.removeEventListener("resize", syncStatic)
      window.removeEventListener("alook:geometry-change", syncStatic)
      window.visualViewport?.removeEventListener("resize", syncStatic)
      observer?.disconnect()
    }
  }, [activeKey, hidden, layoutKey, navRef, scrollRef])

  return geometry
}
