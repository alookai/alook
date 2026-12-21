"use client"

import { useCallback, useEffect, useRef } from "react"
import type { QueryClient } from "@tanstack/react-query"
import {
  assertCommunityLiveSnapshotTokenCurrent,
  captureCommunityLiveSnapshotToken,
} from "@/lib/community-db/sync"
import { useLatestRef } from "@/hooks/use-latest-ref"

type PendingJump<M> = {
  cancel: () => void
  originHref: string
  meta: M
  onCancel: (meta: M, rollback: boolean) => void
}

function schedulePostPaintFrame(run: () => void): () => void {
  let cancelled = false
  let rafId: number | null = null
  let timerId: number | null = null
  rafId = window.requestAnimationFrame(() => {
    rafId = null
    if (cancelled) return
    timerId = window.setTimeout(() => {
      timerId = null
      if (cancelled) return
      run()
    }, 0)
  })
  return () => {
    cancelled = true
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId)
      rafId = null
    }
    if (timerId !== null) {
      window.clearTimeout(timerId)
      timerId = null
    }
  }
}

export function useDeferredPostPaintJump<M>({
  queryClient,
  publishedHref,
  navigationPending,
  pendingHref,
}: {
  queryClient: QueryClient
  publishedHref: string
  navigationPending: boolean
  pendingHref: string | null
}) {
  const navStateRef = useLatestRef({ publishedHref, navigationPending, pendingHref })
  const pendingRef = useRef<PendingJump<M> | null>(null)

  const cancel = useCallback((rollback: boolean) => {
    const pending = pendingRef.current
    if (!pending) return
    pendingRef.current = null
    pending.cancel()
    pending.onCancel(pending.meta, rollback)
  }, [])

  useEffect(() => {
    const pending = pendingRef.current
    if (!pending) return
    if (publishedHref !== pending.originHref || navigationPending || pendingHref !== null) {
      cancel(true)
    }
  }, [cancel, navigationPending, pendingHref, publishedHref])

  useEffect(() => () => {
    cancel(false)
  }, [cancel])

  const schedule = useCallback((options: {
    meta: M
    onCancel: (meta: M, rollback: boolean) => void
    onCommit: (meta: M) => void
  }) => {
    const { meta, onCancel, onCommit } = options
    const originHref = navStateRef.current.publishedHref
    const snapshotToken = captureCommunityLiveSnapshotToken(queryClient)
    const stop = schedulePostPaintFrame(() => {
      if (pendingRef.current?.cancel !== stop) return
      pendingRef.current = null
      let tokenValid = true
      try {
        assertCommunityLiveSnapshotTokenCurrent(queryClient, snapshotToken, undefined)
      } catch {
        tokenValid = false
      }
      const nav = navStateRef.current
      if (
        !tokenValid
        || nav.publishedHref !== originHref
        || nav.navigationPending
        || nav.pendingHref !== null
      ) {
        onCancel(meta, true)
        return
      }
      onCommit(meta)
    })
    pendingRef.current = { cancel: stop, originHref, meta, onCancel }
  }, [navStateRef, queryClient])

  return { cancel, schedule }
}
