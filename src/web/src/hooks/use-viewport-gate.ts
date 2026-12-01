"use client"

import { useEffect, useState, type RefObject } from "react"

export function useViewportGate(
  ref: RefObject<HTMLElement | null>,
  triggerHashes?: ReadonlySet<string>,
): boolean {
  const [reached, setReached] = useState(() => {
    if (typeof window === "undefined") return false
    return typeof window.IntersectionObserver !== "function"
      || Boolean(triggerHashes?.has(window.location.hash))
  })

  useEffect(() => {
    if (reached) return
    const element = ref.current
    if (!element) return
    const onHashChange = () => {
      if (triggerHashes?.has(window.location.hash)) setReached(true)
    }
    if (triggerHashes) window.addEventListener("hashchange", onHashChange)
    if (typeof window.IntersectionObserver !== "function") {
      return () => {
        if (triggerHashes) window.removeEventListener("hashchange", onHashChange)
      }
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setReached(true)
          observer.disconnect()
        }
      },
      { threshold: 0.01 },
    )
    observer.observe(element)
    return () => {
      observer.disconnect()
      if (triggerHashes) window.removeEventListener("hashchange", onHashChange)
    }
  }, [reached, ref, triggerHashes])

  return reached
}
