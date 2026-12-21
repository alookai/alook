"use client"

import { useCallback, useEffect, useRef } from "react"
import type { QueryClient } from "@tanstack/react-query"
import { readCommunityApplicationHref } from "@/lib/community/navigation/application-location"
import {
  assertCommunityLiveSnapshotOwnerCurrent,
  captureCommunityLiveSnapshotToken,
} from "@/lib/community-db/sync"
import { inboxDestinationMatches } from "@/hooks/community/use-inbox-auto-collapse"
import { useLatestRef } from "@/hooks/use-latest-ref"

type DeferredInboxJumpMeta = {
  epoch?: number
  handoffNonce?: string | null
}

type PendingJump = {
  cancel: () => void
  originHref: string
  queryClient: QueryClient
  meta: DeferredInboxJumpMeta
  onCancel: (meta: DeferredInboxJumpMeta, rollback: boolean) => void
}

type PendingAfterPaint = {
  cancel: () => void
  expectedHref: string
  originHref: string
  queryClient: QueryClient
  observedExpected: boolean
  onCancel: (rollback: boolean) => void
}

function matchesExpectedRoute(
  nav: { publishedHref: string; navigationPending: boolean; pendingHref: string | null },
  expectedHref: string,
): boolean {
  const liveHref = readCommunityApplicationHref()
  return inboxDestinationMatches(nav.publishedHref, expectedHref)
    || (liveHref !== null && liveHref !== nav.publishedHref && inboxDestinationMatches(liveHref, expectedHref))
    || (nav.navigationPending && inboxDestinationMatches(nav.pendingHref, expectedHref))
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
  const afterPaintRef = useRef<PendingAfterPaint | null>(null)

  const cancelAfterPaint = useCallback((rollback: boolean) => {
    const pending = afterPaintRef.current
    if (!pending) return
    afterPaintRef.current = null
    pending.cancel()
    pending.onCancel(rollback)
  }, [])

  const cancel = useCallback((rollback: boolean) => {
    const pending = pendingRef.current
    if (pending) {
      pendingRef.current = null
      pending.cancel()
      pending.onCancel(pending.meta, rollback)
    }
    cancelAfterPaint(rollback)
  }, [cancelAfterPaint])

  useEffect(() => {
    const pending = pendingRef.current
    if (pending && (
      pending.queryClient !== queryClient
      || publishedHref !== pending.originHref
      || navigationPending
      || pendingHref !== null
    )) {
      pendingRef.current = null
      pending.cancel()
      pending.onCancel(pending.meta, true)
    }
    const afterPaint = afterPaintRef.current
    if (!afterPaint) return
    if (afterPaint.queryClient !== queryClient) {
      cancelAfterPaint(true)
      return
    }
    if (matchesExpectedRoute({ publishedHref, navigationPending, pendingHref }, afterPaint.expectedHref)) {
      afterPaint.observedExpected = true
      return
    }
    if (
      afterPaint.observedExpected
      || (navigationPending && pendingHref !== null && !inboxDestinationMatches(pendingHref, afterPaint.expectedHref))
      || !inboxDestinationMatches(publishedHref, afterPaint.originHref)
    ) {
      cancelAfterPaint(true)
    }
  }, [cancelAfterPaint, navigationPending, pendingHref, publishedHref, queryClient])

  useEffect(() => () => cancel(false), [cancel])

  const scheduleAfterPaint = useCallback((options: {
    expectedHref: string
    originHref: string
    onCancel: (rollback: boolean) => void
    onCommit: () => void
  }) => {
    const { expectedHref, originHref, onCancel, onCommit } = options
    cancelAfterPaint(false)
    const snapshotToken = captureCommunityLiveSnapshotToken(queryClient)
    const entry: PendingAfterPaint = {
      cancel: () => undefined,
      expectedHref,
      originHref,
      queryClient,
      observedExpected: matchesExpectedRoute(navStateRef.current, expectedHref),
      onCancel,
    }
    const stop = scheduleAfterNextPaint(() => {
      if (afterPaintRef.current !== entry) return
      afterPaintRef.current = null
      let ownerValid = true
      try {
        assertCommunityLiveSnapshotOwnerCurrent(queryClient, snapshotToken, undefined)
      } catch {
        ownerValid = false
      }
      const nav = navStateRef.current
      const atExpected = matchesExpectedRoute(nav, expectedHref)
      const diverged = !atExpected && (
        entry.observedExpected
        || !inboxDestinationMatches(nav.publishedHref, originHref)
        || (nav.navigationPending && nav.pendingHref !== null)
      )
      if (!ownerValid || diverged) {
        onCancel(true)
        return
      }
      onCommit()
    })
    entry.cancel = stop
    afterPaintRef.current = entry
  }, [cancelAfterPaint, navStateRef, queryClient])

  const schedule = useCallback((
    meta: DeferredInboxJumpMeta,
    onCancel: (meta: DeferredInboxJumpMeta, rollback: boolean) => void,
    onCommit: (meta: DeferredInboxJumpMeta, originHref: string) => void,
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
      onCommit(meta, originHref)
    })
    pendingRef.current = { cancel: stop, originHref, queryClient, meta, onCancel }
  }, [navStateRef, queryClient])

  return { cancel, schedule, scheduleAfterPaint }
}
