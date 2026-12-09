"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react"
import type { MessageRequest } from "@/lib/community/messages/message-position"
import { MESSAGE_LIST_CONTENT_SELECTOR, MESSAGE_ROWS_SELECTOR } from "@/lib/community/navigation/conversation-dom-contract"

const PREFETCH_VIEWPORT_MULTIPLIER = 2.25

function isWithinPrefetchDistance(root: HTMLDivElement | null, direction: "older" | "newer"): boolean {
  if (!root || root.clientHeight <= 0) return false
  const lookaheadPx = root.clientHeight * PREFETCH_VIEWPORT_MULTIPLIER
  if (direction === "older") return root.scrollTop <= lookaheadPx
  const distanceToEnd = Math.max(0, root.scrollHeight - root.clientHeight - root.scrollTop)
  return distanceToEnd <= lookaheadPx
}

function hasUnsettledVirtualJump(root: HTMLDivElement): boolean {
  const rows = root.querySelectorAll<HTMLElement>("[data-msg-id]")
  if (rows.length === 0) return false
  const viewport = root.getBoundingClientRect()
  if (viewport.height <= 0) return false
  for (const row of rows) {
    const rect = row.getBoundingClientRect()
    if (rect.height > 0 && rect.bottom > viewport.top + 1 && rect.top < viewport.bottom - 1) {
      return false
    }
  }
  return true
}

export function useNeighborhoodPageTrigger({
  scrollRef,
  count,
  enabled = true,
  hasMore,
  isFetching,
  isError,
  onBeforeLoad,
  onLoad,
  direction,
  requestKey,
  cursor,
  windowKey,
  fillViewport,
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  count: number
  enabled?: boolean
  hasMore?: boolean
  isFetching?: boolean
  isError?: boolean
  onBeforeLoad?: (fillingViewport?: boolean) => void | false | ((request: MessageRequest | void) => void)
  onLoad?: () => MessageRequest | void
  direction: "older" | "newer"
  requestKey?: object
  cursor?: string | null
  windowKey?: object
  fillViewport?: { window: object; load: () => MessageRequest; cursor?: string | null }
}) {
  const fillWindow = fillViewport?.window
  const fillLoad = fillViewport?.load
  const fillCursor = fillViewport?.cursor
  const attempted = useRef<{
    count: number
    cursor: string | null
    window?: object
    legacy: boolean
    pending: boolean
  } | null>(null)

  const load = useCallback((retry = false) => {
    const root = scrollRef.current
    const filling = Boolean(
      fillWindow && fillLoad && root && root.clientHeight > 0 && root.scrollHeight <= root.clientHeight + 1,
    )
    const edgeCursor = cursor ?? null
    const nearEdge = !filling && enabled && Boolean(edgeCursor) && isWithinPrefetchDistance(root, direction)
    const shouldLoad = filling || (enabled && (Boolean(hasMore) || nearEdge))
    const loadPage = filling ? fillLoad : onLoad
    const requestWindow = filling ? fillWindow : (edgeCursor ? (windowKey ?? requestKey) : requestKey)
    const activeCursor = filling ? (fillCursor ?? edgeCursor) : edgeCursor
    if (isFetching && attempted.current?.legacy) attempted.current = null
    if (
      (!filling && (!shouldLoad || isFetching))
      || count === 0
      || (isError && !retry)
      || (retry && !isError)
      || !loadPage
    ) {
      return
    }
    if (attempted.current?.pending) {
      if (activeCursor !== null) {
        if (attempted.current.cursor === activeCursor && attempted.current.window === requestWindow) return
      } else if (attempted.current.window === requestWindow) {
        return
      }
    }
    if (!retry && attempted.current) {
      if (activeCursor !== null) {
        if (attempted.current.cursor === activeCursor && attempted.current.window === requestWindow) return
      } else if (attempted.current.count === count && attempted.current.window === requestWindow) {
        return
      }
    }
    const attempt = { count, cursor: activeCursor, window: requestWindow, legacy: false, pending: true }
    attempted.current = attempt
    const receive = filling ? onBeforeLoad?.(true) : onBeforeLoad?.()
    if (receive === false) {
      attempted.current = null
      return
    }
    const request = loadPage()
    if (request && !request.accepted) {
      attempted.current = null
      receive?.(request)
      return
    }
    attempt.legacy = !request
    attempt.pending = Boolean(request?.accepted)
    receive?.(request)
    if (request?.accepted) {
      const settle = () => {
        attempt.pending = false
      }
      void request.completed.then(settle, settle)
    }
  }, [count, cursor, direction, enabled, fillCursor, fillLoad, fillWindow, hasMore, isError, isFetching, onBeforeLoad, onLoad, requestKey, scrollRef, windowKey])

  const loadRef = useRef(load)
  useLayoutEffect(() => {
    loadRef.current = load
  }, [load])

  useEffect(() => {
    load()
  }, [load])

  const hasScrollTrigger = Boolean(
    (enabled && (cursor || hasMore))
    || (fillWindow && fillLoad),
  )

  useEffect(() => {
    const root = scrollRef.current
    if (!root || !hasScrollTrigger) return
    const trigger = () => loadRef.current(false)
    let scrollRafId: number | null = null
    let settleRetries = 0
    const runScrollTrigger = () => {
      scrollRafId = null
      if (settleRetries < 2 && hasUnsettledVirtualJump(root)) {
        settleRetries += 1
        scrollRafId = window.requestAnimationFrame(runScrollTrigger)
        return
      }
      settleRetries = 0
      loadRef.current(false)
    }
    const scheduleScrollTrigger = () => {
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
        trigger()
        return
      }
      settleRetries = 0
      if (scrollRafId !== null) return
      scrollRafId = window.requestAnimationFrame(runScrollTrigger)
    }
    if (typeof root.addEventListener === "function") {
      root.addEventListener("scroll", scheduleScrollTrigger, { passive: true })
    }
    const onResize = () => {
      if (root.clientHeight > 0 && root.scrollHeight <= root.clientHeight + 1) {
        trigger()
        return
      }
      scheduleScrollTrigger()
    }
    let ro: ResizeObserver | null = null
    let mo: MutationObserver | null = null
    let rowsEl: HTMLElement | null = null
    let contentEl: HTMLElement | null = null
    if (typeof Element !== "undefined" && root instanceof Element && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(onResize)
      ro.observe(root)
      rowsEl = root.querySelector<HTMLElement>(MESSAGE_ROWS_SELECTOR)
      if (rowsEl) ro.observe(rowsEl)
      contentEl = root.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
      if (typeof MutationObserver !== "undefined") {
        mo = new MutationObserver(() => {
          const nextContent = root.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
          if (nextContent && nextContent !== contentEl) {
            contentEl = nextContent
            mo?.observe(nextContent, { childList: true })
          }
          const nextRows = root.querySelector<HTMLElement>(MESSAGE_ROWS_SELECTOR)
          if (nextRows === rowsEl) return
          if (rowsEl) ro?.unobserve(rowsEl)
          rowsEl = nextRows
          if (rowsEl) ro?.observe(rowsEl)
          onResize()
        })
        mo.observe(root, { childList: true })
        if (contentEl) mo.observe(contentEl, { childList: true })
      }
    }
    return () => {
      if (scrollRafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(scrollRafId)
      }
      if (typeof root.removeEventListener === "function") {
        root.removeEventListener("scroll", scheduleScrollTrigger)
      }
      ro?.disconnect()
      mo?.disconnect()
    }
  }, [hasScrollTrigger, scrollRef])

  return useCallback(() => load(true), [load])
}
