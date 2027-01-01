import { PUSH_E2E_DISPATCH_EVENT } from "@alook/shared/analytics"
import {
  analyticsNowMs, finishAnalyticsTimer, startAnalyticsTimer, trackAnalyticsEvent,
} from "@/lib/analytics-foundation"
import type { MobilePushWakeOutcome } from "@/lib/client-errors"
import { isAbortError } from "@/lib/errors"
import {
  releasePushActivationLock,
  runWithAutoReloadBlocker,
} from "@/lib/service-worker/auto-reload-guard"

const MAX_ACTIVATIONS_PER_DRAIN = 32

export type NotificationActivationDrainOutcomeEvent = {
  source?: string
  outcome: MobilePushWakeOutcome
  durationMs: number
  error?: unknown
}

export function createNotificationActivationDrain<
  Activation extends { notificationId: string; viewerUserId?: string | null },
>(deps: {
  surface?: "desktop" | "mobile"
  peek: () => Promise<Activation | null>
  ack?: (notificationId: string) => Promise<void>
  expectedViewerUserId?: string
  hrefFor: (activation: Activation) => string
  targetIdFor?: (activation: Activation) => string | undefined
  queueDismiss: (notificationId: string, href: string, targetId?: string) => void
  prewarm?: (activation: Activation, href: string) => void
  navigate: (href: string) => void
  shouldAbortAck?: () => boolean
  onOutcome?: (event: NotificationActivationDrainOutcomeEvent) => void
}) {
  let disposed = false
  let draining = false
  let rerun = false
  let pendingSource: string | undefined
  let activeTargetId: string | undefined
  const report = (
    startedAt: number,
    outcome: "ok" | "error" | "cancelled",
    wakeOutcome: MobilePushWakeOutcome,
    source: string | undefined,
    errorCode?: string,
  ) => {
    const durationMs = Math.max(0, analyticsNowMs() - startedAt)
    trackAnalyticsEvent({
      kind: "operation",
      name: "push.activate",
      ...(deps.surface ? { surface: deps.surface } : {}),
      outcome,
      ...(errorCode ? { errorCode } : {}),
      durationMs,
    })
    if (outcome !== "ok" && errorCode && activeTargetId) {
      finishAnalyticsTimer(PUSH_E2E_DISPATCH_EVENT, { matchId: activeTargetId, outcome, errorCode })
    }
    deps.onOutcome?.({ source, outcome: wakeOutcome, durationMs })
  }
  async function drain(source?: string) {
    if (disposed) return
    if (draining) {
      rerun = true
      if (source) pendingSource = source
      return
    }
    draining = true
    let activeSource = source
    try {
      await runWithAutoReloadBlocker(async () => {
        do {
          rerun = false
          const seen = new Set<string>()
          let navigatedInPass = false
          for (let step = 0; step < MAX_ACTIVATIONS_PER_DRAIN && !disposed; step++) {
            const peekStartedAt = analyticsNowMs()
            let activation: Activation | null
            try {
              activation = await deps.peek()
            } catch (error) {
              if (!disposed && !isAbortError(error)) {
                deps.onOutcome?.({
                  source: activeSource,
                  outcome: "peek_failed",
                  durationMs: Math.max(0, analyticsNowMs() - peekStartedAt),
                  error,
                })
              }
              break
            }
            if (!activation || disposed) {
              break
            }
            if (seen.has(activation.notificationId)) break
            seen.add(activation.notificationId)

            if (
              deps.expectedViewerUserId
              && activation.viewerUserId
              && activation.viewerUserId !== deps.expectedViewerUserId
            ) {
              deps.onOutcome?.({
                source: activeSource,
                outcome: "viewer_mismatch",
                durationMs: Math.max(0, analyticsNowMs() - peekStartedAt),
              })
              if (!deps.ack) break
              try {
                await deps.ack(activation.notificationId)
              } catch {
                break
              }
              continue
            }

            activeTargetId = undefined
            const startedAt = analyticsNowMs()
            let href: string
            try {
              href = deps.hrefFor(activation)
            } catch (error) {
              if (disposed || isAbortError(error)) {
                report(startedAt, "cancelled", "aborted", activeSource, "aborted")
              } else {
                report(startedAt, "error", "navigate_failed", activeSource, "navigate_failed")
              }
              break
            }
            const targetId = deps.targetIdFor?.(activation)
            try {
              deps.queueDismiss(activation.notificationId, href, targetId)
            } catch {
              // Activation navigation survives unavailable dismissal storage.
            }
            if (disposed || deps.shouldAbortAck?.()) {
              report(startedAt, "cancelled", "aborted", activeSource, "aborted")
              break
            }
            try {
              deps.prewarm?.(activation, href)
            } catch {
              // Pre-warm is best-effort and must never block navigation.
            }
            if (disposed || deps.shouldAbortAck?.()) {
              report(startedAt, "cancelled", "aborted", activeSource, "aborted")
              break
            }
            try {
              if (deps.surface && targetId) {
                activeTargetId = targetId
                startAnalyticsTimer(PUSH_E2E_DISPATCH_EVENT, PUSH_E2E_DISPATCH_EVENT, {
                  surface: deps.surface, target: activeSource === "mount" ? "cold_open" : "click_land",
                  matchId: targetId, emitPhaseSpans: false, allowHiddenStart: true,
                })
              }
              deps.navigate(href)
              navigatedInPass = true
            } catch (error) {
              if (disposed || isAbortError(error)) {
                report(startedAt, "cancelled", "aborted", activeSource, "aborted")
              } else {
                report(startedAt, "error", "navigate_failed", activeSource, "navigate_failed")
              }
              break
            }
            if (!deps.ack) {
              report(startedAt, "ok", "navigated", activeSource)
              break
            }
            if (disposed || deps.shouldAbortAck?.()) {
              report(startedAt, "cancelled", "aborted", activeSource, "aborted")
              break
            }
            try {
              await deps.ack(activation.notificationId)
            } catch (error) {
              if (disposed || isAbortError(error)) {
                report(startedAt, "cancelled", "aborted", activeSource, "aborted")
              } else {
                report(startedAt, "error", "ack_failed", activeSource, "ack_failed")
              }
              break
            }
            report(startedAt, "ok", "navigated", activeSource)
          }
          if (!navigatedInPass) releasePushActivationLock()
          if (rerun) {
            activeSource = pendingSource ?? activeSource
            pendingSource = undefined
          }
        } while (rerun && !disposed)
      })
    } finally {
      draining = false
      pendingSource = undefined
    }
  }
  return {
    drain,
    dispose: () => {
      disposed = true
    },
    get disposed() {
      return disposed
    },
  }
}
