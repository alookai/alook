"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { persistQueryClientRestore, type PersistQueryClientOptions } from "@tanstack/react-query-persist-client"
import { subscribeCoalescedQueryPersist, type CoalescedQueryPersistHandle } from "@/lib/coalesced-query-persist"

type UseCoalescedQueryPersistOptions = PersistQueryClientOptions & {
  coalesceMs: number
  onSuccess?: () => void | Promise<void>
  onError?: () => void | Promise<void>
}

export function useCoalescedQueryPersist({
  queryClient,
  persister,
  maxAge,
  buster,
  dehydrateOptions,
  coalesceMs,
  onSuccess,
  onError,
}: UseCoalescedQueryPersistOptions) {
  const [isRestoring, setIsRestoring] = useState(true)
  const didRestoreRef = useRef(false)
  const mountedRef = useRef(false)
  const handleRef = useRef<CoalescedQueryPersistHandle | null>(null)
  const handlersRef = useRef({ onSuccess, onError })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    handlersRef.current = { onSuccess, onError }
  }, [onSuccess, onError])

  useEffect(() => {
    const options: PersistQueryClientOptions = {
      queryClient,
      persister,
      maxAge,
      buster,
      dehydrateOptions,
    }
    if (!didRestoreRef.current) {
      didRestoreRef.current = true
      void persistQueryClientRestore(options)
        .then(() => (mountedRef.current ? handlersRef.current.onSuccess?.() : undefined))
        .catch(() => (mountedRef.current ? handlersRef.current.onError?.() : undefined))
        .finally(() => {
          if (mountedRef.current) setIsRestoring(false)
        })
    }
    if (isRestoring) return
    const handle = subscribeCoalescedQueryPersist({
      ...options,
      coalesceMs,
    })
    handleRef.current = handle
    return () => {
      if (handleRef.current === handle) handleRef.current = null
      handle.unsubscribe()
    }
  }, [buster, coalesceMs, dehydrateOptions, isRestoring, maxAge, persister, queryClient])

  const flush = useCallback(() => handleRef.current?.flush(), [])
  const stop = useCallback(() => {
    handleRef.current?.unsubscribe()
    handleRef.current = null
  }, [])

  return { isRestoring, flush, stop }
}
