"use client"

import { useQueryClient, type QueryKey } from "@tanstack/react-query"
import { useEffect, useState } from "react"

export const POST_BOOT_HYDRATION_IDLE_MS = 1_000

/**
 * Defers a non-critical background query until in-flight boot queries have
 * stayed quiet for `idleMs`, keeping the query off the initial route boot
 * API window while still hydrating cold caches cleanly afterward.
 */
export function usePostBootHydration({
  eager,
  queryKey,
  idleMs = POST_BOOT_HYDRATION_IDLE_MS,
}: {
  eager: boolean
  queryKey: QueryKey
  idleMs?: number
}): boolean {
  const queryClient = useQueryClient()
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (eager || ready) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }
    const schedule = () => {
      if (queryClient.getQueryData(queryKey) !== undefined) {
        clearTimer()
        return
      }
      if (queryClient.isFetching() > 0) {
        clearTimer()
        return
      }
      if (timer !== null) return
      timer = setTimeout(() => {
        timer = null
        if (queryClient.isFetching() > 0) {
          schedule()
          return
        }
        setReady(true)
      }, idleMs)
    }

    schedule()
    const unsubscribe = queryClient.getQueryCache().subscribe(schedule)
    return () => {
      unsubscribe()
      clearTimer()
    }
  }, [eager, idleMs, queryClient, queryKey, ready])

  return eager || ready
}
