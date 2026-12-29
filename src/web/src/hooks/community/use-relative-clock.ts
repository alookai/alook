"use client"

import { useEffect, useState } from "react"

export function useRelativeClock(active: boolean, intervalMs = 30_000): number {
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setNowMs(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [active, intervalMs])

  return nowMs
}
