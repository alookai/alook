"use client"

import { useCallback, useEffect, useRef, type RefObject } from "react"
import type { MessageRequest } from "@/lib/community/messages/message-position"

export function useNeighborhoodPageTrigger({
  scrollRef,
  count,
  enabled = true,
  hasMore,
  isFetching,
  isError,
  onBeforeLoad,
  onLoad,
  requestKey,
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
  fillViewport?: { window: object; load: () => MessageRequest }
}) {
  const fillWindow = fillViewport?.window
  const fillLoad = fillViewport?.load
  const attempted = useRef<{ count: number; window?: object; legacy: boolean; pending: boolean } | null>(null)
  const load = useCallback((retry = false) => {
    const root = fillWindow && fillLoad ? scrollRef.current : null
    const filling = Boolean(
      fillWindow && fillLoad && root && root.clientHeight > 0 && root.scrollHeight <= root.clientHeight + 1,
    )
    const loadPage = filling ? fillLoad : onLoad
    const requestWindow = filling ? fillWindow : requestKey
    if (isFetching && attempted.current?.legacy) attempted.current = null
    if (
      (!filling && (!enabled || !hasMore || isFetching))
      || count === 0
      || (isError && !retry)
      || (retry && !isError)
      || !loadPage
    ) {
      return
    }
    if (attempted.current?.window === requestWindow && attempted.current?.pending) return
    if (!retry && attempted.current?.count === count && attempted.current.window === requestWindow) return
    const attempt = { count, window: requestWindow, legacy: false, pending: true }
    attempted.current = attempt
    const receive = filling ? onBeforeLoad?.(true) : onBeforeLoad?.()
    if (receive === false) {
      attempted.current = null
      return
    }
    const request = loadPage()
    attempt.legacy = !request
    attempt.pending = !!request?.accepted
    receive?.(request)
    if (request?.accepted) {
      const settle = () => {
        attempt.pending = false
      }
      void request.completed.then(settle, settle)
    }
  }, [count, enabled, fillLoad, fillWindow, hasMore, isError, isFetching, onBeforeLoad, onLoad, requestKey, scrollRef])
  useEffect(() => {
    load()
  }, [load])
  return useCallback(() => load(true), [load])
}
