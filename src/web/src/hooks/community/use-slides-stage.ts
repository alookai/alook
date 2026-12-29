"use client"

import { useEffect, useState, type RefObject } from "react"
import { isImeConfirming } from "@/lib/ime"

export function useSlideStageScale(
  ref: RefObject<HTMLDivElement | null>,
  stageWidth: number,
  stageHeight: number,
): number {
  const [scale, setScale] = useState(0.65)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => {
      const { width, height } = el.getBoundingClientRect()
      if (width > 0 && height > 0) {
        setScale(Math.max(0.2, Math.min(width / stageWidth, height / stageHeight)))
      }
    }
    update()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref, stageWidth, stageHeight])
  return scale
}

export function useSlideKeyboardNav(options: {
  enabled: boolean
  showGrid: boolean
  onNext: () => void
  onPrev: () => void
  onToggleGrid: () => void
  onCloseGrid: () => void
}): void {
  const { enabled, showGrid, onNext, onPrev, onToggleGrid, onCloseGrid } = options
  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isImeConfirming(e)) return
      const el = e.target instanceof Element ? e.target : null
      if (el?.tagName === "INPUT" || el?.tagName === "TEXTAREA" || el?.tagName === "SELECT" || (el instanceof HTMLElement && el.isContentEditable)) return
      if (e.key === "Escape" && showGrid) {
        e.preventDefault()
        e.stopPropagation()
        onCloseGrid()
        return
      }
      if (el?.closest("[data-slot='popover-content'], [role='menu'], [role='listbox']")) return
      if (e.key === " " && el?.closest("button, a, select, summary, [role='button'], [role='menuitem'], [role='switch']")) return
      if (e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault()
        onNext()
      } else if (e.key === "ArrowLeft") {
        e.preventDefault()
        onPrev()
      } else if (e.key === "g" || e.key === "G") {
        e.preventDefault()
        onToggleGrid()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [enabled, onCloseGrid, onNext, onPrev, onToggleGrid, showGrid])
}
