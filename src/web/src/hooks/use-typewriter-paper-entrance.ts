"use client"

import { useEffect, type RefObject } from "react"

export function useTypewriterPaperEntrance(
  containerRef: RefObject<HTMLElement | null>,
  animateEntrance: boolean,
  entranceDelay: number,
): void {
  useEffect(() => {
    if (!animateEntrance) return
    const paperEl = containerRef.current?.querySelector<HTMLElement>(".tw-paper")
    if (!paperEl) return
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || typeof paperEl.animate !== "function") {
      paperEl.style.transform = "translateY(0)"
      paperEl.style.opacity = "1"
      return
    }
    const animation = paperEl.animate(
      [
        { transform: `translateY(${paperEl.offsetHeight}px)`, opacity: 1 },
        { transform: "translateY(0)", opacity: 1 },
      ],
      {
        duration: 3000,
        delay: entranceDelay * 1000,
        easing: "cubic-bezier(0.25, 0.46, 0.45, 0.94)",
        fill: "forwards",
      },
    )
    return () => { animation.cancel() }
  }, [animateEntrance, containerRef, entranceDelay])
}
