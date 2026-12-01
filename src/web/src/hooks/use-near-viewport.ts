"use client"

import { useEffect, useRef, useState } from "react"

export function useNearViewport<T extends Element>(rootMargin = "300px 0px") {
  const ref = useRef<T>(null)
  const [near, setNear] = useState(() => typeof window !== "undefined" && typeof IntersectionObserver === "undefined")

  useEffect(() => {
    if (near) return
    const element = ref.current
    if (!element || typeof IntersectionObserver === "undefined") return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNear(true)
          observer.disconnect()
        }
      },
      { rootMargin },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [near, rootMargin])

  return [ref, near] as const
}
