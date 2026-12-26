"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import type { DashboardLiveStateEnvelope } from "@alook/shared/dashboard"
import { analyticsNowMs, classifyOperationError, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { apiFetch } from "@/lib/api/client"
import { buildPageInteractiveUrl, subscribePageStateUpdated } from "@/lib/community/media/open-artifact"

const REFRESH_TIMEOUT_MS = 20_000

export function useDashboardLiveState({ pageId, sourceMessageId, enabled }: {
  pageId: string | null
  sourceMessageId?: string
  enabled: boolean
}) {
  const scopeKey = enabled && pageId ? `${pageId}:${sourceMessageId?.trim() ?? ""}` : null
  const [liveEntry, setLiveEntry] = useState<{ key: string; snap: DashboardLiveStateEnvelope } | null>(null)
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null)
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
    setRefreshingKey(null)
  }, [clearTimer])

  useEffect(() => {
    lastVerRef.current = -1
    refreshBaseVerRef.current = null
    clearTimer()
    if (!scopeKey || !pageId) return

    let cancelled = false
    const loadState = async () => {
      try {
        const url = buildPageInteractiveUrl(pageId, "state", sourceMessageId)
        const snap = await apiFetch<DashboardLiveStateEnvelope>(url, { method: "GET" })
        if (cancelled || snap.version <= lastVerRef.current) return
        lastVerRef.current = snap.version
        setLiveEntry({ key: scopeKey, snap })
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
  }, [clearRefreshPending, clearTimer, pageId, scopeKey, sourceMessageId])

  const refreshing = scopeKey !== null && refreshingKey === scopeKey

  const triggerRefresh = useCallback(async (prompt: string) => {
    const text = prompt.trim()
    if (!scopeKey || !pageId || refreshing || !text) return
    const startedAt = analyticsNowMs()
    refreshBaseVerRef.current = Math.max(0, lastVerRef.current)
    setRefreshingKey(scopeKey)
    clearTimer()
    refreshTimerRef.current = setTimeout(clearRefreshPending, REFRESH_TIMEOUT_MS)
    const emit = (outcome: "ok" | "error" | "cancelled" | "timeout", errorCode?: string) => trackAnalyticsEvent({
      kind: "operation", name: "dashboard.refresh", surface: "dashboard", outcome,
      ...(errorCode ? { errorCode } : {}), durationMs: Math.max(0, analyticsNowMs() - startedAt),
    })
    try {
      const url = buildPageInteractiveUrl(pageId, "send", sourceMessageId)
      await apiFetch(url, { method: "POST", body: JSON.stringify({ text }) })
      emit("ok")
    } catch (error) {
      clearRefreshPending()
      const { outcome, errorCode } = classifyOperationError(error)
      emit(outcome, errorCode)
      toast.error(error instanceof Error ? error.message : "Could not refresh dashboard")
    }
  }, [clearRefreshPending, clearTimer, pageId, refreshing, scopeKey, sourceMessageId])

  const liveState = scopeKey && liveEntry?.key === scopeKey ? liveEntry.snap : null
  return { liveState, refreshing, triggerRefresh }
}
