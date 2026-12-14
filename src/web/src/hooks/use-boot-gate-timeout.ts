"use client"

import { useEffect, useState } from "react"

export function useBootGateTimeout(active: boolean, timeoutMs: number, resetKey = 0): boolean {
  const [timedOutKey, setTimedOutKey] = useState<number | null>(null)

  useEffect(() => {
    if (!active) return
    const timer = setTimeout(() => {
      setTimedOutKey(resetKey)
    }, timeoutMs)
    return () => {
      clearTimeout(timer)
    }
  }, [active, resetKey, timeoutMs])

  return active && timedOutKey === resetKey
}
