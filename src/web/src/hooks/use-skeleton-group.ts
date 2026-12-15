"use client"

import { useCallback, type Ref, type RefCallback } from "react"

const SKELETON_BAR_SELECTOR = '[data-slot="skeleton"], [data-skeleton-shimmer="true"]'
const SKELETON_GROUP_SELECTOR = "[data-skeleton-group]"
const SKELETON_SWEEP_PERIOD_MS = 1800

function computeGlobalSkeletonPhaseDelayMs(): number {
  const rawTime =
    typeof document !== "undefined" && typeof document.timeline?.currentTime === "number"
      ? document.timeline.currentTime
      : typeof performance !== "undefined" && typeof performance.now === "function"
        ? performance.now()
        : 0
  if (!Number.isFinite(rawTime)) return 0
  const phase = ((rawTime % SKELETON_SWEEP_PERIOD_MS) + SKELETON_SWEEP_PERIOD_MS) % SKELETON_SWEEP_PERIOD_MS
  const rounded = Math.round(phase)
  return rounded === 0 || rounded >= SKELETON_SWEEP_PERIOD_MS ? 0 : -rounded
}

function roundPx(value: number): number {
  return Math.round(value * 100) / 100
}

function syncSkeletonGroupGeometry(group: HTMLElement): void {
  const groupRect = group.getBoundingClientRect()
  if (groupRect.width <= 0) return

  const measurements: Array<{ bar: HTMLElement; offsetX: number }> = []
  for (const candidate of group.querySelectorAll<HTMLElement>(SKELETON_BAR_SELECTOR)) {
    if (candidate.closest(SKELETON_GROUP_SELECTOR) !== group) continue
    const barRect = candidate.getBoundingClientRect()
    if (barRect.width <= 0) continue
    measurements.push({
      bar: candidate,
      offsetX: roundPx(barRect.left - groupRect.left),
    })
  }

  group.style.setProperty("--skeleton-sweep-width", `${roundPx(groupRect.width)}px`)
  for (const { bar, offsetX } of measurements) {
    bar.style.setProperty("--skeleton-offset-x", `${offsetX}px`)
  }
}

function attachExternalRef<T extends HTMLElement>(
  ref: Ref<T> | undefined,
  node: T,
): (() => void) | undefined {
  if (!ref) return undefined
  if (typeof ref === "function") {
    const cleanup = ref(node)
    return typeof cleanup === "function" ? cleanup : () => { ref(null) }
  }
  ref.current = node
  return () => {
    ref.current = null
  }
}

export function useSkeletonGroupRef<T extends HTMLElement = HTMLDivElement>(
  externalRef?: Ref<T>,
): RefCallback<T> {
  return useCallback((node: T | null) => {
    if (!node) return
    const detachExternal = attachExternalRef(externalRef, node)
    node.style.setProperty("--skeleton-phase-delay", `${computeGlobalSkeletonPhaseDelayMs()}ms`)

    let rafId: number | null = null
    const scheduleSync = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        if (node.isConnected) {
          syncSkeletonGroupGeometry(node)
        }
      })
    }

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        syncSkeletonGroupGeometry(node)
      })
      resizeObserver.observe(node)
    } else {
      syncSkeletonGroupGeometry(node)
    }

    let mutationObserver: MutationObserver | null = null
    if (typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(() => {
        scheduleSync()
      })
      mutationObserver.observe(node, { childList: true, subtree: true })
    }

    return () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
      node.style.removeProperty("--skeleton-sweep-width")
      node.style.removeProperty("--skeleton-phase-delay")
      detachExternal?.()
    }
  }, [externalRef])
}
