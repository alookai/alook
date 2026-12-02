"use client"

import { useCallback, useEffect, useRef, useState } from "react"

interface StackThrownCard {
  itemIndex: number
  direction: -1 | 1
}

const THROW_SETTLE_MS = 150

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

export function useMessageImageStackThrow() {
  const [thrownCard, setThrownCard] = useState<StackThrownCard | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const clearThrow = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setThrownCard(null)
  }, [])

  const triggerThrow = useCallback((itemIndex: number, direction: -1 | 1) => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (prefersReducedMotion()) {
      setThrownCard(null)
      return
    }
    setThrownCard({ itemIndex, direction })
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setThrownCard(null)
    }, THROW_SETTLE_MS)
  }, [])

  return { thrownCard, triggerThrow, clearThrow }
}
