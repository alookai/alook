"use client"

import { useCallback, useEffect, useMemo, useRef } from "react"

export type AsyncNavigationAttempt = {
  signal: AbortSignal
  isCurrent: () => boolean
}

export function useInboxReplyJumpGuard(scopeKey: string) {
  const epochRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  const invalidate = useCallback(() => {
    epochRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
  }, [])

  const begin = useCallback((): AsyncNavigationAttempt => {
    invalidate()
    const epoch = epochRef.current
    const controller = new AbortController()
    abortRef.current = controller
    return {
      signal: controller.signal,
      isCurrent: () => epochRef.current === epoch && !controller.signal.aborted,
    }
  }, [invalidate])

  useEffect(() => () => invalidate(), [invalidate, scopeKey])

  return useMemo(() => ({ begin, invalidate }), [begin, invalidate])
}
