"use client"

import { useEffect } from "react"

export function useCountdownSeconds(
  value: number | null,
  setValue: (updater: (current: number | null) => number | null) => void,
): void {
  useEffect(() => {
    if (value == null) return
    const id = setTimeout(() => {
      setValue((current) => (current == null || current <= 1 ? null : current - 1))
    }, 1000)
    return () => clearTimeout(id)
  }, [value, setValue])
}
