"use client"

import { useEffect } from "react"

export function useCancelTimerOnConnected(
  connected: boolean,
  started: boolean,
  clearTimer: () => void,
) {
  useEffect(() => {
    if (connected && started) clearTimer()
  }, [connected, started, clearTimer])
}
