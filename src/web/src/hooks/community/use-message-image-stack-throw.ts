"use client"

import { useCallback, useEffect, useRef, useState } from "react"

export type StackThrowPhase = "throw" | "settle"

interface StackThrownCard {
  itemIndex: number
  direction: -1 | 1
  phase: StackThrowPhase
}

const THROW_OUT_MS = 150

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

export function useMessageImageStackThrow() {
  const [thrownCard, setThrownCard] = useState<StackThrownCard | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rafRef = useRef<number | null>(null)
  const raf2Ref = useRef<number | null>(null)

  const cancelPending = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    if (raf2Ref.current !== null) {
      cancelAnimationFrame(raf2Ref.current)
      raf2Ref.current = null
    }
  }, [])

  useEffect(() => cancelPending, [cancelPending])

  const clearThrow = useCallback(() => {
    cancelPending()
    setThrownCard(null)
  }, [cancelPending])

  const triggerThrow = useCallback((itemIndex: number, direction: -1 | 1, returnsToBack = false) => {
    cancelPending()
    if (prefersReducedMotion()) {
      setThrownCard(null)
      return
    }
    setThrownCard({ itemIndex, direction, phase: "throw" })
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      if (!returnsToBack) {
        setThrownCard(null)
        return
      }
      setThrownCard({ itemIndex, direction, phase: "settle" })
      if (typeof requestAnimationFrame === "function") {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null
          raf2Ref.current = requestAnimationFrame(() => {
            raf2Ref.current = null
            setThrownCard(null)
          })
        })
      } else {
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          setThrownCard(null)
        }, 32)
      }
    }, THROW_OUT_MS)
  }, [cancelPending])

  return { thrownCard, triggerThrow, clearThrow }
}
