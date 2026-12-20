"use client"

import { useEffect, useState, type RefObject } from "react"

export function useElementScale(ref: RefObject<HTMLElement | null>, baseWidth: number): number {
  const [scale, setScale] = useState(1)

  useEffect(() => {
    const element = ref.current
    if (!element || baseWidth <= 0) return
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width
        if (width && width > 0) setScale(width / baseWidth)
      })
      observer.observe(element)
      return () => observer.disconnect()
    }
    const frame = window.requestAnimationFrame(() => {
      const width = element.getBoundingClientRect().width
      if (width > 0) setScale(width / baseWidth)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [baseWidth, ref])

  return scale
}
