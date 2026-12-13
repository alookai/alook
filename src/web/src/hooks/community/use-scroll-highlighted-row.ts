"use client"

import { useEffect, useRef, type RefObject } from "react"

export function useScrollHighlightedRowIntoView(
  highlightedId: string | undefined,
  rowRefs: RefObject<Record<string, HTMLElement | null>>,
): void {
  const scrolledIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!highlightedId) {
      scrolledIdRef.current = null
      return
    }
    if (scrolledIdRef.current === highlightedId) return
    const target = rowRefs.current[highlightedId]
    if (!target) return
    scrolledIdRef.current = highlightedId
    const reducedMotion = typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches
    if (typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" })
    }
  }, [highlightedId, rowRefs])
}
