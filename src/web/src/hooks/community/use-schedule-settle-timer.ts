"use client"

import { useCallback, useEffect, useRef } from "react"

export function useScheduleSettleTimer() {
  const timerRef = useRef<number | null>(null)

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const schedule = useCallback(
    (callback: () => void, delayMs: number) => {
      clear()
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        callback()
      }, delayMs)
    },
    [clear],
  )

  useEffect(() => clear, [clear])

  return { schedule, clear }
}
