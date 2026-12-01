"use client"

import { useEffect, useState } from "react"

/**
 * Holds a temporary state value that automatically clears back to `null`
 * after `durationMs` milliseconds (resetting whenever `value` or `resetKey` changes).
 */
export function useTransientState<T>(durationMs: number, resetKey?: unknown) {
  const [value, setValue] = useState<T | null>(null)

  useEffect(() => {
    if (value === null) return
    const timer = window.setTimeout(() => setValue(null), durationMs)
    return () => window.clearTimeout(timer)
  }, [value, durationMs, resetKey])

  return [value, setValue] as const
}
