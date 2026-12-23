"use client"

import { useEffect } from "react"
import { businessSchemaLifecycle } from "@/lib/business-schema-lifecycle"
import { recordClientErrorBreadcrumb, reportClientError } from "@/lib/client-errors"
import { isTelemetryPreviewEnvironment } from "./use-client-error-telemetry"

export const COMMUNITY_BOOT_STALL_MS = 10_000

interface BootStallTrackerState {
  active: boolean
  ready: boolean
  hasError: boolean
  fired: boolean
  stage: string
  timer: ReturnType<typeof setTimeout> | null
  timerStartedAt: number | null
}

const tracker: BootStallTrackerState = {
  active: false,
  ready: false,
  hasError: false,
  fired: false,
  stage: "hydration",
  timer: null,
  timerStartedAt: null,
}

function clearTimer(): void {
  if (tracker.timer !== null) {
    clearTimeout(tracker.timer)
    tracker.timer = null
  }
  tracker.timerStartedAt = null
}

function hasActiveErrorOrLazyFailureSurface(): boolean {
  if (typeof document === "undefined") return false
  try {
    return Boolean(
      document.querySelector?.(
        '[data-slot="community-chunk-load-error"], [data-slot="lazy-feedback-error"], [data-testid="business-schema-update"], [data-testid="desktop-runtime-boot"]',
      ),
    )
  } catch {
    return false
  }
}

function isEligibleNow(): boolean {
  if (!tracker.active || tracker.ready || tracker.hasError || tracker.fired) return false
  if (isTelemetryPreviewEnvironment()) return false
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return false
  if (typeof navigator !== "undefined" && navigator.onLine !== true) return false
  if (businessSchemaLifecycle.get().phase !== "current") return false
  if (hasActiveErrorOrLazyFailureSurface()) return false
  return true
}

function syncTimer(reset = false): void {
  if (!isEligibleNow()) {
    clearTimer()
    return
  }
  if (reset) clearTimer()
  if (tracker.timer !== null) return
  tracker.timerStartedAt = Date.now()
  tracker.timer = setTimeout(() => {
    const startedAt = tracker.timerStartedAt
    tracker.timer = null
    tracker.timerStartedAt = null
    if (!isEligibleNow()) return
    tracker.fired = true
    const stage = tracker.stage
    const elapsedMs = startedAt !== null ? Math.max(COMMUNITY_BOOT_STALL_MS, Date.now() - startedAt) : COMMUNITY_BOOT_STALL_MS
    recordClientErrorBreadcrumb(`boot:stall:${stage}`)
    reportClientError(`Community boot stalled at ${stage}`, {
      kind: "boot_stall",
      boundary: "community_boot_stall",
      code: "boot_stall",
      noStack: true,
      state: {
        stallStage: stage,
        elapsedMs,
      },
    })
  }, COMMUNITY_BOOT_STALL_MS)
}

function updateCommunityBootStage(stage: string): void {
  if (tracker.stage !== stage) {
    tracker.stage = stage
    recordClientErrorBreadcrumb(`boot:${stage}`)
  }
  syncTimer(false)
}

function setCommunityBootErrorState(hasError: boolean): void {
  tracker.hasError = hasError
  syncTimer(hasError)
}

function markCommunityBootShellReady(): void {
  tracker.ready = true
  clearTimer()
}

export function resetCommunityBootStallForTests(): void {
  clearTimer()
  tracker.active = false
  tracker.ready = false
  tracker.hasError = false
  tracker.fired = false
  tracker.stage = "hydration"
}

export function useCommunityBootStallMonitor(stage: string, suppressed = false): void {
  useEffect(() => {
    tracker.active = true
    tracker.ready = false
    tracker.hasError = suppressed
    tracker.fired = false
    tracker.stage = stage
    recordClientErrorBreadcrumb(`boot:${stage}`)
    syncTimer(true)

    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        clearTimer()
      } else {
        syncTimer(true)
      }
    }
    const onOffline = () => clearTimer()
    const onOnline = () => syncTimer(true)
    const lifecycleSub = businessSchemaLifecycle.subscribe(() => {
      if (businessSchemaLifecycle.get().phase !== "current") clearTimer()
      else syncTimer(true)
    })

    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange)
    if (typeof window !== "undefined") {
      window.addEventListener("online", onOnline)
      window.addEventListener("offline", onOffline)
    }

    return () => {
      tracker.active = false
      clearTimer()
      lifecycleSub.unsubscribe()
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange)
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline)
        window.removeEventListener("offline", onOffline)
      }
    }
    // Mount-scoped lifecycle for `/c` boot; dynamic stage/suppressed transitions sync via dedicated hooks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    updateCommunityBootStage(stage)
  }, [stage])

  useEffect(() => {
    setCommunityBootErrorState(suppressed)
  }, [suppressed])
}

export function useCommunityBootStageSignal(stage: string, hasError: boolean, ready = false): void {
  useEffect(() => {
    if (ready) {
      markCommunityBootShellReady()
      return
    }
    updateCommunityBootStage(stage)
    setCommunityBootErrorState(hasError)
  }, [stage, hasError, ready])
}
