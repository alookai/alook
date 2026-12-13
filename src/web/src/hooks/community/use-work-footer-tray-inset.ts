"use client"

import { useCallback, useEffect, useRef } from "react"

function readObservedBlockSize(entry: ResizeObserverEntry): number {
  const borderBox = Array.isArray(entry.borderBoxSize)
    ? entry.borderBoxSize[0]
    : entry.borderBoxSize
  if (borderBox && Number.isFinite(borderBox.blockSize)) {
    return borderBox.blockSize
  }
  return Number.isFinite(entry.contentRect.height) ? entry.contentRect.height : 0
}

export function useWorkFooterTrayInset() {
  const spacerRef = useRef<HTMLDivElement | null>(null)
  const insetPxRef = useRef(0)
  const cleanupRef = useRef<(() => void) | null>(null)

  const applySpacerHeight = useCallback((nextPx: number) => {
    const normalized = Number.isFinite(nextPx) && nextPx > 0 ? Math.ceil(nextPx) : 0
    insetPxRef.current = normalized
    const spacer = spacerRef.current
    if (!spacer) return
    const nextValue = `${normalized}px`
    if (spacer.style.height !== nextValue) {
      spacer.style.height = nextValue
    }
  }, [])

  const bindOverlay = useCallback((overlay: HTMLDivElement | null) => {
    cleanupRef.current?.()
    cleanupRef.current = null

    if (!overlay) {
      applySpacerHeight(0)
      return
    }

    const heights = new Map<Element, number>()

    const recompute = () => {
      let total = 0
      for (const h of heights.values()) {
        total += h
      }
      applySpacerHeight(total)
    }

    const ro = typeof ResizeObserver === "function"
      ? new ResizeObserver((entries) => {
          let updated = false
          for (const entry of entries) {
            if (!heights.has(entry.target)) continue
            const next = readObservedBlockSize(entry)
            if (heights.get(entry.target) !== next) {
              heights.set(entry.target, next)
              updated = true
            }
          }
          if (updated) {
            recompute()
          }
        })
      : null

    const syncChildren = () => {
      const current = new Set<Element>(Array.from(overlay.children))
      let removed = false
      for (const el of Array.from(heights.keys())) {
        if (!current.has(el)) {
          ro?.unobserve(el)
          heights.delete(el)
          removed = true
        }
      }
      for (const el of current) {
        if (!heights.has(el)) {
          heights.set(el, 0)
          ro?.observe(el)
        }
      }
      if (removed || current.size === 0) {
        recompute()
      }
    }

    const mo = typeof MutationObserver === "function"
      ? new MutationObserver(syncChildren)
      : null
    mo?.observe(overlay, { childList: true })
    syncChildren()

    cleanupRef.current = () => {
      mo?.disconnect()
      ro?.disconnect()
      heights.clear()
    }
  }, [applySpacerHeight])

  const bindSpacer = useCallback((spacer: HTMLDivElement | null) => {
    spacerRef.current = spacer
    if (!spacer) return
    const nextValue = `${insetPxRef.current}px`
    if (spacer.style.height !== nextValue) {
      spacer.style.height = nextValue
    }
  }, [])

  useEffect(() => {
    return () => {
      cleanupRef.current?.()
      cleanupRef.current = null
    }
  }, [])

  return {
    bindOverlay,
    bindSpacer,
  }
}
