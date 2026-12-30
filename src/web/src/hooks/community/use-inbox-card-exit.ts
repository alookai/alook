"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react"
import { prefersReducedMotion } from "@/lib/reduced-motion"

export { prefersReducedMotion }

type CachedCardBox = {
  left: number
  bottom: number
  width: number
  height: number
}

const STRIP_ATTRS = [
  "data-testid",
  "id",
  "role",
  "data-deck-slot",
  "data-deck-active",
  "data-slot",
  "tabindex",
] as const

function sanitizeGhostTree(root: HTMLElement) {
  for (const attr of STRIP_ATTRS) root.removeAttribute(attr)
  const descendants = root.querySelectorAll("*")
  for (const node of descendants) {
    for (const attr of STRIP_ATTRS) node.removeAttribute(attr)
  }
}

export function useInboxCardExit<T>({
  hostRef,
  items,
  getKey,
  activeKey,
  suppressExitRef,
  suppressExitKeyRef,
}: {
  hostRef: RefObject<HTMLElement | null>
  items: readonly T[]
  getKey: (item: T) => string
  activeKey: string | null
  suppressExitRef?: RefObject<boolean>
  suppressExitKeyRef?: RefObject<string | null>
}) {
  const activeNodeRef = useRef<HTMLElement | null>(null)
  const cachedBoxRef = useRef<CachedCardBox | null>(null)
  const rafRef = useRef<number | null>(null)
  const settleTimerRef = useRef<number | null>(null)
  const activeGhostsRef = useRef<Set<HTMLElement>>(new Set())
  const prevRef = useRef<{
    keys: Set<string>
    activeKey: string | null
    node: HTMLElement | null
    box: CachedCardBox | null
  }>({
    keys: new Set(),
    activeKey: null,
    node: null,
    box: null,
  })

  const measureNow = useCallback(() => {
    const host = hostRef.current
    const card = activeNodeRef.current
    if (!host || !card || !card.isConnected || !host.isConnected) return
    const hostRect = host.getBoundingClientRect()
    const cardRect = card.getBoundingClientRect()
    if (cardRect.width <= 0 || cardRect.height <= 0) return
    const box: CachedCardBox = {
      left: cardRect.left - hostRect.left,
      bottom: hostRect.bottom - cardRect.bottom,
      width: cardRect.width,
      height: cardRect.height,
    }
    cachedBoxRef.current = box
    prevRef.current.box = box
  }, [hostRef])

  const scheduleMeasure = useCallback(() => {
    if (typeof window === "undefined") return
    if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current)
    if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current)
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null
      measureNow()
    })
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = null
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current)
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null
        measureNow()
      })
    }, 320)
  }, [measureNow])

  const bindActiveSlot = useCallback((node: HTMLDivElement | null) => {
    activeNodeRef.current = node
    if (node) scheduleMeasure()
  }, [scheduleMeasure])

  useLayoutEffect(() => {
    const currentKeys = new Set(items.map(getKey))
    const prev = prevRef.current

    const activeRemoved = prev.activeKey !== null
      && prev.keys.has(prev.activeKey)
      && !currentKeys.has(prev.activeKey)
    const activeChanged = prev.activeKey !== null && activeKey !== prev.activeKey
    const suppressedByKey = prev.activeKey !== null
      && suppressExitKeyRef?.current === prev.activeKey
    if (suppressedByKey && suppressExitKeyRef && (activeRemoved || activeChanged)) {
      suppressExitKeyRef.current = null
    }

    if (
      !suppressExitRef?.current
      && !suppressedByKey
      && activeRemoved
      && prev.node
      && prev.box
      && hostRef.current
      && typeof prev.node.cloneNode === "function"
    ) {
      const host = hostRef.current
      const { left, bottom, width, height } = prev.box
      if (width > 0 && height > 0) {
        const ghost = prev.node.cloneNode(true) as HTMLElement
        sanitizeGhostTree(ghost)
        ghost.setAttribute("aria-hidden", "true")
        ghost.setAttribute("data-inbox-exit-ghost", "true")
        ghost.inert = true
        ghost.style.position = "absolute"
        ghost.style.left = `${left}px`
        ghost.style.bottom = `${bottom}px`
        ghost.style.top = "auto"
        ghost.style.right = "auto"
        ghost.style.width = `${width}px`
        ghost.style.height = `${height}px`
        ghost.style.margin = "0"
        ghost.style.pointerEvents = "none"
        ghost.style.zIndex = "45"
        ghost.style.transformOrigin = "50% 60%"
        ghost.style.willChange = "transform, opacity"

        if (typeof ghost.animate === "function") {
          host.appendChild(ghost)
          activeGhostsRef.current.add(ghost)
          const reduced = prefersReducedMotion()
          const keyframes: Keyframe[] = reduced
            ? [{ opacity: 1 }, { opacity: 0 }]
            : [
                {
                  transform: "translate3d(0, 0, 0) scale(1) rotate(0deg)",
                  opacity: 1,
                },
                {
                  transform: "translate3d(-26px, -18px, 0) scale(0.91) rotate(-2.5deg)",
                  opacity: 0,
                },
              ]
          const animation = ghost.animate(keyframes, {
            duration: reduced ? 120 : 240,
            easing: reduced ? "ease-out" : "cubic-bezier(0.22, 1, 0.36, 1)",
            fill: "forwards",
          })
          const cleanup = () => {
            activeGhostsRef.current.delete(ghost)
            ghost.remove()
          }
          animation.onfinish = cleanup
          animation.oncancel = cleanup
        }
      }
    }

    prevRef.current = {
      keys: currentKeys,
      activeKey,
      node: activeNodeRef.current,
      box: cachedBoxRef.current,
    }
    if (activeNodeRef.current) scheduleMeasure()
  }, [activeKey, getKey, hostRef, items, scheduleMeasure, suppressExitKeyRef, suppressExitRef])

  useEffect(() => {
    const ghosts = activeGhostsRef.current
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current)
        settleTimerRef.current = null
      }
      for (const ghost of ghosts) ghost.remove()
      ghosts.clear()
    }
  }, [])

  return bindActiveSlot
}
