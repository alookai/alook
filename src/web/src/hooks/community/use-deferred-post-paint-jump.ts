"use client"

import { useCallback, useEffect, useRef } from "react"
import type { QueryClient } from "@tanstack/react-query"
import {
  assertCommunityLiveSnapshotOwnerCurrent,
  captureCommunityLiveSnapshotToken,
} from "@/lib/community-db/sync"
import { useLatestRef } from "@/hooks/use-latest-ref"

type DeferredInboxJumpMeta = {
  epoch?: number
  handoffNonce?: string | null
}

type PendingJump = {
  cancel: () => void
  originHref: string
  meta: DeferredInboxJumpMeta
  onCancel: (meta: DeferredInboxJumpMeta, rollback: boolean) => void
}

function scheduleAfterNextPaint(callback: () => void): () => void {
  let cancelled = false
  let timerId: number | null = null
  const rafId = window.requestAnimationFrame(() => {
    if (cancelled) return
    timerId = window.setTimeout(() => {
      timerId = null
      if (!cancelled) callback()
    }, 0)
  })
  return () => {
    cancelled = true
    window.cancelAnimationFrame(rafId)
    if (timerId !== null) window.clearTimeout(timerId)
  }
}

export function useDeferredPostPaintJump({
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
  const pendingRef = useRef<PendingJump | null>(null)
  const afterPaintCancelRef = useRef<(() => void) | null>(null)

  const cancel = useCallback((rollback: boolean) => {
    const pending = pendingRef.current
    if (!pending) return
    pendingRef.current = null
    pending.cancel()
    pending.onCancel(pending.meta, rollback)
  }, [])

  useEffect(() => {
    const pending = pendingRef.current
    if (pending && (publishedHref !== pending.originHref || navigationPending || pendingHref !== null)) {
      cancel(true)
    }
  }, [cancel, navigationPending, pendingHref, publishedHref])

  useEffect(() => () => {
    cancel(false)
    afterPaintCancelRef.current?.()
    afterPaintCancelRef.current = null
  }, [cancel])

  const scheduleAfterPaint = useCallback((callback: () => void) => {
    afterPaintCancelRef.current?.()
    const stop = scheduleAfterNextPaint(() => {
      if (afterPaintCancelRef.current === stop) afterPaintCancelRef.current = null
      callback()
    })
    afterPaintCancelRef.current = stop
  }, [])

  const schedule = useCallback((
    meta: DeferredInboxJumpMeta,
    onCancel: (meta: DeferredInboxJumpMeta, rollback: boolean) => void,
    onCommit: (meta: DeferredInboxJumpMeta) => void,
  ) => {
    const originHref = navStateRef.current.publishedHref
    const snapshotToken = captureCommunityLiveSnapshotToken(queryClient)
    const stop = scheduleAfterNextPaint(() => {
      if (pendingRef.current?.cancel !== stop) return
      pendingRef.current = null
      let ownerValid = true
      try {
        assertCommunityLiveSnapshotOwnerCurrent(queryClient, snapshotToken, undefined)
      } catch {
        ownerValid = false
      }
      const nav = navStateRef.current
      if (!ownerValid || nav.publishedHref !== originHref || nav.navigationPending || nav.pendingHref !== null) {
        onCancel(meta, true)
        return
      }
      onCommit(meta)
    })
    pendingRef.current = { cancel: stop, originHref, meta, onCancel }
  }, [navStateRef, queryClient])

  return { cancel, schedule, scheduleAfterPaint }
}
