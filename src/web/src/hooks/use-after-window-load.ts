"use client"

import { useEffect, useState } from "react"

/**
 * Returns `true` immediately when the document has already finished loading
 * (`document.readyState === "complete"`), or after `window`'s `load` event +
 * an idle slice during initial page load. Used to keep non-critical third-party
 * scripts out of the critical first-screen path and off `window.load`.
 */
export function useAfterWindowLoad(): boolean {
  const [loaded, setLoaded] = useState(
    () => typeof document !== "undefined" && document.readyState === "complete",
  )

  useEffect(() => {
    if (loaded || typeof window === "undefined") return

    let cancelled = false
    let idleId: number | undefined
    let timeoutId: ReturnType<typeof setTimeout> | undefined

    const finish = () => {
      if (!cancelled) setLoaded(true)
    }

    const scheduleIdle = () => {
      if (cancelled) return
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(finish, { timeout: 1500 })
      } else {
        timeoutId = setTimeout(finish, 0)
      }
    }

    if (document.readyState === "complete") {
      scheduleIdle()
    } else {
      window.addEventListener("load", scheduleIdle, { once: true })
    }

    return () => {
      cancelled = true
      window.removeEventListener("load", scheduleIdle)
      if (idleId !== undefined && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId)
      }
      if (timeoutId !== undefined) clearTimeout(timeoutId)
    }
  }, [loaded])

  return loaded
}
