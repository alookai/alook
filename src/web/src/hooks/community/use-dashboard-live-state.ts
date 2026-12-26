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

export function useDashboardLiveState({ pageId, sourceMessageId, enabled, readOnly = false }: {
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

  const clearTimer = useCallback(() => {
    if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = null
  }, [])
  const clearRefreshPending = useCallback(() => {
    refreshBaseVerRef.current = null
    clearTimer()
    setRefreshing(false)
  }, [clearTimer])

  useEffect(() => {
    if (!enabled || !pageId) {
      lastVerRef.current = -1
      return
    }
    let cancelled = false
    const loadState = async () => {
      try {
        const snap = await apiFetch<DashboardLiveStateEnvelope>(pageEndpoint(pageId, "state", sourceMessageId), { method: "GET" })
        if (cancelled || snap.version <= lastVerRef.current) return
        lastVerRef.current = snap.version
        setLiveState(snap)
        if (refreshBaseVerRef.current !== null && snap.version > refreshBaseVerRef.current) clearRefreshPending()
      } catch {
        // Optional live state fetch; base dashboard JSON still renders cleanly.
      }
    }
    void loadState()
    const onVisibility = () => { if (document.visibilityState === "visible") void loadState() }
    const unsub = subscribePageStateUpdated((ev) => {
      if (ev === null || (ev.pageId === pageId && ev.version > lastVerRef.current)) void loadState()
    })
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      cancelled = true
      unsub()
      document.removeEventListener("visibilitychange", onVisibility)
      clearTimer()
    }
  }, [clearRefreshPending, clearTimer, enabled, pageId, sourceMessageId])

  const triggerRefresh = useCallback(async (prompt: string) => {
    const text = prompt.trim()
    if (!pageId || readOnly || refreshing || !text) return
    const startedAt = analyticsNowMs()
    refreshBaseVerRef.current = Math.max(0, lastVerRef.current)
    setRefreshing(true)
    clearTimer()
    refreshTimerRef.current = setTimeout(clearRefreshPending, REFRESH_TIMEOUT_MS)
    const emit = (outcome: "ok" | "error" | "cancelled" | "timeout", errorCode?: string) => trackAnalyticsEvent({
      kind: "operation", name: "dashboard.refresh", surface: "dashboard", outcome,
      ...(errorCode ? { errorCode } : {}), durationMs: Math.max(0, analyticsNowMs() - startedAt),
    })
    try {
      await apiFetch(pageEndpoint(pageId, "send", sourceMessageId), { method: "POST", body: JSON.stringify({ text }) })
      emit("ok")
    } catch (error) {
      clearRefreshPending()
      const { outcome, errorCode } = classifyOperationError(error)
      emit(outcome, errorCode)
      toast.error(error instanceof Error ? error.message : "Could not refresh dashboard")
    }
  }, [clearRefreshPending, clearTimer, pageId, readOnly, refreshing, sourceMessageId])

  return { liveState: enabled && pageId ? liveState : null, refreshing, triggerRefresh }
}
