"use client"

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { scheduleIdleTask } from "@/hooks/use-service-worker-entry-warm"

export const INBOX_INITIAL_TAIL_ITEMS = 8
const INBOX_TAIL_HYDRATE_DELAY_MS = 220
const INBOX_TAIL_HYDRATE_IDLE_TIMEOUT_MS = 180
const SCROLL_TOP_HYDRATE_THRESHOLD_PX = 24

type ScrollAnchorSnapshot = {
  viewport: HTMLElement
  scrollHeight: number
  scrollTop: number
}

export function useInboxProgressiveTail(
  scopeKey: string,
  totalCount: number,
  containerRef: RefObject<HTMLElement | null>,
): { visibleCount: number; hasHiddenEarlier: boolean } {
  const [hydratedScope, setHydratedScope] = useState<string | null>(null)
  const pendingAnchorRef = useRef<ScrollAnchorSnapshot | null>(null)
  const isHydrated = hydratedScope === scopeKey || totalCount <= INBOX_INITIAL_TAIL_ITEMS
  const visibleCount = isHydrated ? totalCount : INBOX_INITIAL_TAIL_ITEMS
  const hasHiddenEarlier = !isHydrated && totalCount > visibleCount

  useEffect(() => {
    if (!hasHiddenEarlier) return
    let cancelled = false
    let rafId: number | null = null
    let timerId: ReturnType<typeof setTimeout> | null = null
    let cancelIdle: (() => void) | undefined

    const hydrate = () => {
      if (cancelled) return
      const viewport = containerRef.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null
      if (viewport && viewport.scrollHeight > 0) {
        pendingAnchorRef.current = {
          viewport,
          scrollHeight: viewport.scrollHeight,
          scrollTop: viewport.scrollTop,
        }
      }
      setHydratedScope(scopeKey)
    }

    const viewport = containerRef.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null
    const onScroll = () => {
      if (!viewport || viewport.scrollTop > SCROLL_TOP_HYDRATE_THRESHOLD_PX) return
      hydrate()
    }
    viewport?.addEventListener("scroll", onScroll, { passive: true })

    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      timerId = setTimeout(hydrate, INBOX_TAIL_HYDRATE_DELAY_MS)
    } else {
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        timerId = setTimeout(() => {
          timerId = null
          cancelIdle = scheduleIdleTask(hydrate, INBOX_TAIL_HYDRATE_IDLE_TIMEOUT_MS)
        }, INBOX_TAIL_HYDRATE_DELAY_MS)
      })
    }

    return () => {
      cancelled = true
      viewport?.removeEventListener("scroll", onScroll)
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      if (timerId !== null) clearTimeout(timerId)
      cancelIdle?.()
    }
  }, [containerRef, hasHiddenEarlier, scopeKey])

  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current
    if (!anchor || hasHiddenEarlier) return
    pendingAnchorRef.current = null
    const delta = anchor.viewport.scrollHeight - anchor.scrollHeight
    if (delta > 0) {
      anchor.viewport.scrollTop = anchor.scrollTop + delta
    }
  }, [hasHiddenEarlier, visibleCount])

  return { visibleCount, hasHiddenEarlier }
}
