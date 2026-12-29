"use client"

import { useEffect, useState, type RefObject } from "react"
import { scheduleIdleTask } from "@/hooks/use-service-worker-entry-warm"

export const INBOX_INITIAL_VISIBLE_ITEMS = 8
const INBOX_PROGRESSIVE_IDLE_TIMEOUT_MS = 100

/**
 * Progressively hydrates top-anchored Inbox unread cards: mounts the first
 * {@link INBOX_INITIAL_VISIBLE_ITEMS} rows on Frame 1 (matching scrollTop = 0)
 * and appends the remaining items below after 2 rAFs + idle (or immediately on
 * scroll) with 0px scrollTop shift. Once a scope has rendered <= 8 live rows or
 * completed hydration, it stays hydrated so subsequent WS messages never crop.
 */
export function useInboxProgressiveBatch(
  scopeKey: string,
  totalCount: number,
  containerRef: RefObject<HTMLElement | null>,
): { visibleCount: number; hasDeferredItems: boolean; hydrated: boolean } {
  const [hydratedScope, setHydratedScope] = useState<string | null>(() => (
    totalCount > 0 && totalCount <= INBOX_INITIAL_VISIBLE_ITEMS ? scopeKey : null
  ))
  if (hydratedScope !== scopeKey && totalCount > 0 && totalCount <= INBOX_INITIAL_VISIBLE_ITEMS) {
    setHydratedScope(scopeKey)
  }
  const isHydrated = hydratedScope === scopeKey || totalCount <= INBOX_INITIAL_VISIBLE_ITEMS
  const visibleCount = isHydrated ? totalCount : INBOX_INITIAL_VISIBLE_ITEMS
  const hasDeferredItems = !isHydrated && totalCount > visibleCount

  useEffect(() => {
    if (!hasDeferredItems) return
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

    firstRafId = window.requestAnimationFrame(() => {
      firstRafId = null
      if (viewport && viewport.scrollTop > 0) {
        hydrate()
        return
      }
      secondRafId = window.requestAnimationFrame(() => {
        secondRafId = null
        cancelIdle = scheduleIdleTask(hydrate, INBOX_PROGRESSIVE_IDLE_TIMEOUT_MS)
      })
    })

    return () => {
      cancelled = true
      viewport?.removeEventListener("scroll", onScroll)
      if (firstRafId !== null) window.cancelAnimationFrame(firstRafId)
      if (secondRafId !== null) window.cancelAnimationFrame(secondRafId)
      cancelIdle?.()
    }
  }, [containerRef, hasDeferredItems, scopeKey])

  return { visibleCount, hasDeferredItems, hydrated: hydratedScope === scopeKey }
}
