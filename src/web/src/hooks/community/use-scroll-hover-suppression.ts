"use client"

import { useEffect, type RefObject } from "react"
import { MESSAGE_ROWS_SELECTOR } from "@/lib/community/navigation/conversation-dom-contract"

const SCROLL_IDLE_SETTLE_MS = 120

export function useScrollHoverSuppression(
  scrollRef: RefObject<HTMLDivElement | null> | undefined,
  onScrollingChange: (scrolling: boolean) => void,
): void {
  useEffect(() => {
    const root = scrollRef?.current
    if (!root) return

    let scrolling = false
    let settleTimer: number | null = null
    let rowsEl: HTMLElement | null = null

    const resolveRows = (): HTMLElement | null => {
      if (rowsEl && rowsEl.isConnected) return rowsEl
      rowsEl = root.querySelector<HTMLElement>(MESSAGE_ROWS_SELECTOR)
      return rowsEl
    }

    const clearSettleTimer = () => {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer)
        settleTimer = null
      }
    }

    const settle = () => {
      settleTimer = null
      if (!scrolling) return
      scrolling = false
      const rows = resolveRows()
      if (rows) delete rows.dataset.scrolling
      onScrollingChange(false)
    }

    const onScroll = () => {
      if (!scrolling) {
        scrolling = true
        const rows = resolveRows()
        if (rows) rows.dataset.scrolling = "true"
        onScrollingChange(true)
      }
      clearSettleTimer()
      settleTimer = window.setTimeout(settle, SCROLL_IDLE_SETTLE_MS)
    }

    root.addEventListener("scroll", onScroll, { passive: true })
    return () => {
      root.removeEventListener("scroll", onScroll)
      clearSettleTimer()
      if (scrolling) {
        scrolling = false
        const rows = resolveRows()
        if (rows) delete rows.dataset.scrolling
        onScrollingChange(false)
      }
    }
  }, [onScrollingChange, scrollRef])
}
