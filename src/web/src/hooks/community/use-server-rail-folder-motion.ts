"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react"
import type { RailState } from "@/lib/community/navigation/server-rail-model"
import {
  RAIL_ICON_SIZE,
  RAIL_VIEWPORT_PADDING_Y,
  estimateRailEntryHeight,
} from "@/lib/community/navigation/server-rail-layout"
import {
  RAIL_FOLDER_MOTION_DURATION_MS,
  RAIL_FOLDER_MOTION_EASING,
} from "./use-server-rail-virtualizer"

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

type PendingFolderToggle = {
  folderId: string
  direction: "expand" | "collapse"
  hadActiveAddAnimation: boolean
  prevAddTop: number | null
  prevDisplayedHeight: number
  addOffsetHeight: number
  viewportClientHeight: number
  prevBackdropTransform: string
  prevHeaderTransform: string
}

export function useServerRailFolderMotion({
  viewportRootRef,
  itemsRef,
  addRef,
  animateRailDisplacement,
  heldRailHeight,
  getRailTotalSize,
  renderState,
  activeEndDropFolderId,
  expanded,
}: {
  viewportRootRef: RefObject<HTMLDivElement | null>
  itemsRef: RefObject<HTMLDivElement | null>
  addRef: RefObject<HTMLDivElement | null>
  animateRailDisplacement: boolean
  heldRailHeight: number | null
  getRailTotalSize: () => number
  renderState: RailState
  activeEndDropFolderId: string | null
  expanded: readonly string[]
}) {
  const pendingFolderToggleRef = useRef<PendingFolderToggle | null>(null)
  const addAnimationRef = useRef<Animation | null>(null)
  const folderAnimationsRef = useRef<Map<string, Animation[]>>(new Map())

  const captureFolderToggle = useCallback(
    (folderId: string, direction: "expand" | "collapse") => {
      const addEl = addRef.current
      const viewportRoot = viewportRootRef.current
      const itemsEl = itemsRef.current
      const prevTargetSize = getRailTotalSize()
      const prevDisplayedHeight =
        heldRailHeight !== null ? Math.max(heldRailHeight, prevTargetSize) : prevTargetSize
      let prevBackdropTransform = "none"
      let prevHeaderTransform = "none"
      const previous = folderAnimationsRef.current.get(folderId)
      if (previous && itemsEl && typeof getComputedStyle === "function") {
        const surface = Array.from(
          itemsEl.querySelectorAll<HTMLElement>('[data-slot="community-rail-folder-surface"]'),
        ).find((node) => node.dataset.folderId === folderId)
        const backdrop = surface?.querySelector<HTMLElement>('[data-slot="community-rail-folder-backdrop"]')
        const header = surface?.querySelector<HTMLElement>('[data-slot="community-rail-folder-header"]')
        if (backdrop) prevBackdropTransform = getComputedStyle(backdrop).transform
        if (header) prevHeaderTransform = getComputedStyle(header).transform
      }
      const hadActiveAddAnimation = Boolean(addAnimationRef.current || addEl?.style.transform)
      const viewportClientHeight = viewportRoot ? viewportRoot.clientHeight : 0
      const addOffsetHeight = addEl ? addEl.offsetHeight : 0
      const needDomAddTop = hadActiveAddAnimation || viewportClientHeight <= 0
      pendingFolderToggleRef.current = {
        folderId,
        direction,
        hadActiveAddAnimation,
        prevAddTop: addEl && needDomAddTop ? addEl.getBoundingClientRect().top : null,
        prevDisplayedHeight,
        addOffsetHeight,
        viewportClientHeight,
        prevBackdropTransform,
        prevHeaderTransform,
      }
    },
    [addRef, getRailTotalSize, heldRailHeight, itemsRef, viewportRootRef],
  )

  useIsomorphicLayoutEffect(() => {
    const addEl = addRef.current
    const folderAnimations = folderAnimationsRef.current

    const cancelAllFolderMotion = () => {
      if (addAnimationRef.current) {
        addAnimationRef.current.cancel()
        addAnimationRef.current = null
      }
      if (addEl && addEl.style.transform) {
        addEl.style.transform = ""
      }
      for (const animations of folderAnimations.values()) {
        for (const animation of animations) animation.cancel()
      }
      folderAnimations.clear()
    }

    if (!animateRailDisplacement) {
      pendingFolderToggleRef.current = null
      cancelAllFolderMotion()
      return
    }

    const toggle = pendingFolderToggleRef.current
    if (!toggle) return
    pendingFolderToggleRef.current = null

    if (addEl) {
      if (addAnimationRef.current) {
        addAnimationRef.current.cancel()
        addAnimationRef.current = null
      }
      if (addEl.style.transform) {
        addEl.style.transform = ""
      }
      const resolvedTargetSize = getRailTotalSize()
      const resolvedDisplayedHeight =
        heldRailHeight !== null ? Math.max(heldRailHeight, resolvedTargetSize) : resolvedTargetSize
      let startY = 0
      let targetY = 0
      if (toggle.viewportClientHeight > 0 && !toggle.hadActiveAddAnimation) {
        // Analytical fast path: derive add-slot displacement without forcing
        // UpdateLayoutTree/Layout via getBoundingClientRect right after React mutates folder DOM.
        const maxViewportHeight = Math.max(0, toggle.viewportClientHeight - toggle.addOffsetHeight)
        const prevViewportHeight = Math.min(
          toggle.prevDisplayedHeight + RAIL_VIEWPORT_PADDING_Y * 2,
          maxViewportHeight,
        )
        const displayedViewportHeight = Math.min(
          resolvedDisplayedHeight + RAIL_VIEWPORT_PADDING_Y * 2,
          maxViewportHeight,
        )
        const targetViewportHeight = Math.min(
          resolvedTargetSize + RAIL_VIEWPORT_PADDING_Y * 2,
          maxViewportHeight,
        )
        startY = prevViewportHeight - displayedViewportHeight
        targetY = targetViewportHeight - displayedViewportHeight
      } else {
        const addRect = addEl.getBoundingClientRect()
        const addHeight = toggle.addOffsetHeight || addEl.offsetHeight
        const scaleY = addHeight > 0 && addRect.height > 0 ? addRect.height / addHeight : 1
        startY = toggle.prevAddTop !== null ? (toggle.prevAddTop - addRect.top) / scaleY : 0
        if (toggle.viewportClientHeight > 0) {
          const maxViewportHeight = Math.max(0, toggle.viewportClientHeight - addHeight)
          const displayedViewportHeight = Math.min(
            resolvedDisplayedHeight + RAIL_VIEWPORT_PADDING_Y * 2,
            maxViewportHeight,
          )
          const targetViewportHeight = Math.min(
            resolvedTargetSize + RAIL_VIEWPORT_PADDING_Y * 2,
            maxViewportHeight,
          )
          targetY = targetViewportHeight - displayedViewportHeight
        } else {
          targetY = resolvedTargetSize - resolvedDisplayedHeight
        }
      }

      if (Math.abs(startY - targetY) > 0.5) {
        if (typeof addEl.animate === "function") {
          addAnimationRef.current = addEl.animate(
            [
              { transform: `translate3d(0, ${startY}px, 0)` },
              { transform: `translate3d(0, ${targetY}px, 0)` },
            ],
            {
              duration: RAIL_FOLDER_MOTION_DURATION_MS,
              easing: RAIL_FOLDER_MOTION_EASING,
              fill: targetY !== 0 ? "forwards" : "none",
            },
          )
        } else {
          addEl.style.transform = targetY !== 0 ? `translate3d(0, ${targetY}px, 0)` : ""
        }
      }
    }

    const itemsEl = itemsRef.current
    if (!itemsEl) return
    const surface = Array.from(
      itemsEl.querySelectorAll<HTMLElement>('[data-slot="community-rail-folder-surface"]'),
    ).find((node) => node.dataset.folderId === toggle.folderId)
    if (!surface) return

    const backdrop = surface.querySelector<HTMLElement>('[data-slot="community-rail-folder-backdrop"]')
    const header = surface.querySelector<HTMLElement>('[data-slot="community-rail-folder-header"]')
    const previous = folderAnimations.get(toggle.folderId)
    const currentBackdropTransform = previous ? toggle.prevBackdropTransform : "none"
    const currentHeaderTransform = previous ? toggle.prevHeaderTransform : "none"

    if (previous) {
      for (const animation of previous) animation.cancel()
      folderAnimations.delete(toggle.folderId)
    }

    const expandedHeight = estimateRailEntryHeight(
      { kind: "folder", id: toggle.folderId },
      {
        ...renderState,
        expanded: renderState.expanded.includes(toggle.folderId)
          ? renderState.expanded
          : [...renderState.expanded, toggle.folderId],
      },
      { activeEndDropFolderId },
    )
    const collapsedScale = `scale3d(${(RAIL_ICON_SIZE / 48).toFixed(6)}, ${(RAIL_ICON_SIZE / Math.max(RAIL_ICON_SIZE, expandedHeight)).toFixed(6)}, 1)`
    const expandedScale = "scale3d(1, 1, 1)"
    const expanding = toggle.direction === "expand"
    const nextAnimations: Animation[] = []

    if (backdrop && typeof backdrop.animate === "function") {
      const fromTransform =
        currentBackdropTransform && currentBackdropTransform !== "none"
          ? currentBackdropTransform
          : expanding
            ? collapsedScale
            : expandedScale
      const toTransform = expanding ? expandedScale : collapsedScale
      nextAnimations.push(
        backdrop.animate(
          [{ transform: fromTransform }, { transform: toTransform }],
          {
            duration: RAIL_FOLDER_MOTION_DURATION_MS,
            easing: RAIL_FOLDER_MOTION_EASING,
            fill: expanding ? "none" : "forwards",
          },
        ),
      )
    }

    if (header && typeof header.animate === "function") {
      const fromTransform =
        currentHeaderTransform && currentHeaderTransform !== "none"
          ? currentHeaderTransform
          : expanding
            ? "translate3d(0, -4px, 0)"
            : "translate3d(0, 0, 0)"
      const toTransform = expanding ? "translate3d(0, 0, 0)" : "translate3d(0, -4px, 0)"
      nextAnimations.push(
        header.animate(
          [{ transform: fromTransform }, { transform: toTransform }],
          {
            duration: RAIL_FOLDER_MOTION_DURATION_MS,
            easing: RAIL_FOLDER_MOTION_EASING,
            fill: expanding ? "none" : "forwards",
          },
        ),
      )
    }

    if (nextAnimations.length > 0) {
      folderAnimations.set(toggle.folderId, nextAnimations)
    }
  }, [
    activeEndDropFolderId,
    addRef,
    animateRailDisplacement,
    expanded,
    getRailTotalSize,
    heldRailHeight,
    itemsRef,
    renderState,
    viewportRootRef,
  ])

  useEffect(() => {
    const folderAnimations = folderAnimationsRef.current
    return () => {
      if (addAnimationRef.current) {
        addAnimationRef.current.cancel()
        addAnimationRef.current = null
      }
      for (const animations of folderAnimations.values()) {
        for (const animation of animations) animation.cancel()
      }
      folderAnimations.clear()
    }
  }, [])

  return { captureFolderToggle }
}
