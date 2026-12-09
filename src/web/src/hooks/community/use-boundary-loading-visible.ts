"use client"

import { useEffect, useLayoutEffect, useState, type RefObject } from "react"
import { distanceFromEnd } from "./use-conversation-scroll-geometry"

const LOADING_INDICATOR_GRACE_MS = 150
const LOADING_INDICATOR_EDGE_RATIO = 0.35
const MIN_LOADING_INDICATOR_EDGE_PX = 160

function isNearLoadingBoundary(root: HTMLDivElement | null, direction: "older" | "newer"): boolean {
  if (!root || root.clientHeight <= 0) return false
  if (root.scrollHeight <= root.clientHeight + 1) return true
  const edgeThreshold = Math.max(MIN_LOADING_INDICATOR_EDGE_PX, Math.round(root.clientHeight * LOADING_INDICATOR_EDGE_RATIO))
  return direction === "older"
    ? root.scrollTop <= edgeThreshold
    : distanceFromEnd(root) <= edgeThreshold
}

export function useSyncScrollRef(
  targetRef: RefObject<HTMLDivElement | null>,
  sourceRef: RefObject<HTMLDivElement | null>,
): void {
  useLayoutEffect(() => {
    const node = sourceRef.current
    targetRef.current = node
    return () => {
      if (targetRef.current === node) targetRef.current = null
    }
  }, [sourceRef, targetRef])
}

export function useBoundaryLoadingVisible(
  scrollRef: RefObject<HTMLDivElement | null>,
  fetching: boolean,
  direction: "older" | "newer",
): boolean {
  const [state, setState] = useState({ graceElapsed: false, nearEdge: false })
  useEffect(() => {
    if (!fetching) return
    let active = true
    const syncNear = () => {
      if (!active) return
      const nextNear = isNearLoadingBoundary(scrollRef.current, direction)
      setState((prev) => (prev.nearEdge === nextNear ? prev : { ...prev, nearEdge: nextNear }))
    }
    const timer = window.setTimeout(() => {
      if (!active) return
      const nextNear = isNearLoadingBoundary(scrollRef.current, direction)
      setState({ graceElapsed: true, nearEdge: nextNear })
    }, LOADING_INDICATOR_GRACE_MS)
    const root = scrollRef.current
    if (root && typeof root.addEventListener === "function") {
      root.addEventListener("scroll", syncNear, { passive: true })
    }
    let ro: ResizeObserver | null = null
    if (root && typeof Element !== "undefined" && root instanceof Element && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(syncNear)
      ro.observe(root)
    }
    return () => {
      active = false
      window.clearTimeout(timer)
      if (root && typeof root.removeEventListener === "function") {
        root.removeEventListener("scroll", syncNear)
      }
      ro?.disconnect()
      setState({ graceElapsed: false, nearEdge: false })
    }
  }, [direction, fetching, scrollRef])
  return fetching && state.graceElapsed && state.nearEdge
}
