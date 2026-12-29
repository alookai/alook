"use client"

import { useEffect, useState, type RefObject } from "react"
import { scheduleIdleTask } from "@/hooks/use-service-worker-entry-warm"

export const INBOX_INITIAL_TAIL_ITEMS = 8
const INBOX_PROGRESSIVE_IDLE_TIMEOUT_MS = 100

export function useInboxProgressiveTail(
  scopeKey: string,
  totalCount: number,
  containerRef: RefObject<HTMLElement | null>,
): { visibleCount: number; hasHiddenEarlier: boolean } {
  const [hydratedScope, setHydratedScope] = useState<string | null>(null)
  const isHydrated = hydratedScope === scopeKey || totalCount <= INBOX_INITIAL_TAIL_ITEMS
  const visibleCount = isHydrated ? totalCount : INBOX_INITIAL_TAIL_ITEMS
  const hasHiddenEarlier = !isHydrated && totalCount > visibleCount

  useEffect(() => {
    if (!hasHiddenEarlier) return
    let cancelled = false
    let firstRafId: number | null = null
    let secondRafId: number | null = null
    let cancelIdle: (() => void) | undefined

    const hydrate = () => {
      if (cancelled) return
      setHydratedScope(scopeKey)
    }

    const viewport = containerRef.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null
    const onScroll = () => {
      hydrate()
    }
    viewport?.addEventListener("scroll", onScroll, { passive: true })

    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      cancelIdle = scheduleIdleTask(hydrate, INBOX_PROGRESSIVE_IDLE_TIMEOUT_MS)
    } else {
      firstRafId = window.requestAnimationFrame(() => {
        firstRafId = null
        secondRafId = window.requestAnimationFrame(() => {
          secondRafId = null
          cancelIdle = scheduleIdleTask(hydrate, INBOX_PROGRESSIVE_IDLE_TIMEOUT_MS)
        })
      })
    }

    return () => {
      cancelled = true
      viewport?.removeEventListener("scroll", onScroll)
      if (firstRafId !== null) window.cancelAnimationFrame(firstRafId)
      if (secondRafId !== null) window.cancelAnimationFrame(secondRafId)
      cancelIdle?.()
    }
  }, [containerRef, hasHiddenEarlier, scopeKey])

  return { visibleCount, hasHiddenEarlier }
}
