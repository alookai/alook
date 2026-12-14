"use client"

import { useEffect, useRef } from "react"

export function useCancelTimerOnConnected(
  connected: boolean,
  started: boolean,
  clearTimer: () => void,
) {
  useEffect(() => {
    if (connected && started) clearTimer()
  }, [connected, started, clearTimer])
}

export function useNotifyDesktopConnected<T extends { id: string }>(
  connectedMachine: T | null,
  signal: AbortSignal,
  onConnected?: (machine: T) => void,
) {
  const notifiedRef = useRef<{ signal: AbortSignal; machineId: string } | null>(null)

  useEffect(() => {
    if (!connectedMachine || !onConnected || signal.aborted) return
    if (
      notifiedRef.current?.signal === signal
      && notifiedRef.current.machineId === connectedMachine.id
    ) {
      return
    }
    notifiedRef.current = { signal, machineId: connectedMachine.id }
    onConnected(connectedMachine)
  }, [connectedMachine, onConnected, signal])
}
