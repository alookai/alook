"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import type { DashboardLiveStateEnvelope } from "@alook/shared/dashboard"
import { analyticsNowMs, classifyOperationError, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { apiFetch } from "@/lib/api/client"
import { subscribePageStateUpdated } from "@/lib/community/media/open-artifact"

const REFRESH_TIMEOUT_MS = 20_000

const pageEndpoint = (pageId: string, suffix: "state" | "send", sourceMessageId?: string) =>
  `/api/community/pages/${encodeURIComponent(pageId)}/${suffix}${sourceMessageId?.trim() ? `?sourceMessageId=${encodeURIComponent(sourceMessageId.trim())}` : ""}`

export function useDashboardLiveState({
  pageId,
  sourceMessageId,
  enabled,
  readOnly = false,
}: {
  pageId: string | null
  sourceMessageId?: string
  enabled: boolean
  readOnly?: boolean
}) {
  const [liveState, setLiveState] = useState<DashboardLiveStateEnvelope | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const lastVerRef = useRef(-1)
  const refreshBaseVerRef = useRef<number | null>(null)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearRefreshPending = useCallback(() => {
    refreshBaseVerRef.current = null
    if (refreshTimerRef.current !== null) {
      clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = null
    }
    setRefreshing(false)
  }, [])

  useEffect(() => {
    if (!enabled || !pageId) {
      lastVerRef.current = -1
      return
    }
    let cancelled = false
    const loadState = async () => {
      try {
        const snap = await apiFetch<DashboardLiveStateEnvelope>(pageEndpoint(pageId, "state", sourceMessageId), { method: "GET" })
        if (cancelled) return
        if (snap.version > lastVerRef.current) {
          lastVerRef.current = snap.version
          setLiveState(snap)
          if (refreshBaseVerRef.current !== null && snap.version > refreshBaseVerRef.current) {
            clearRefreshPending()
          }
        }
      } catch {
        // Optional live state fetch; base dashboard JSON still renders cleanly.
      }
    }
    void loadState()
    const onVisibility = () => {
      if (document.visibilityState === "visible") void loadState()
    }
    const unsub = subscribePageStateUpdated((ev) => {
      if (ev === null || (ev.pageId === pageId && ev.version > lastVerRef.current)) void loadState()
    })
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      cancelled = true
      unsub()
      document.removeEventListener("visibilitychange", onVisibility)
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [clearRefreshPending, enabled, pageId, sourceMessageId])

  const triggerRefresh = useCallback(async (prompt: string) => {
    if (!pageId || readOnly || refreshing) return
    const text = prompt.trim()
    if (!text) return
    const startedAt = analyticsNowMs()
    refreshBaseVerRef.current = Math.max(0, lastVerRef.current)
    setRefreshing(true)
    if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = setTimeout(clearRefreshPending, REFRESH_TIMEOUT_MS)
    try {
      await apiFetch(pageEndpoint(pageId, "send", sourceMessageId), {
        method: "POST",
        body: JSON.stringify({ text }),
      })
      trackAnalyticsEvent({
        kind: "operation",
        name: "dashboard.refresh",
        surface: "dashboard",
        outcome: "ok",
        durationMs: Math.max(0, analyticsNowMs() - startedAt),
      })
    } catch (error) {
      clearRefreshPending()
      const { outcome, errorCode } = classifyOperationError(error)
      trackAnalyticsEvent({
        kind: "operation",
        name: "dashboard.refresh",
        surface: "dashboard",
        outcome,
        errorCode,
        durationMs: Math.max(0, analyticsNowMs() - startedAt),
      })
      toast.error(error instanceof Error ? error.message : "Could not refresh dashboard")
    }
  }, [clearRefreshPending, pageId, readOnly, refreshing, sourceMessageId])

  const scopedLiveState = enabled && pageId ? liveState : null
  return { liveState: scopedLiveState, refreshing, triggerRefresh }
}
