import { analyticsNowMs, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { releasePushActivationLock, runWithAutoReloadBlocker } from "@/lib/service-worker/auto-reload-guard"

const MAX_ACTIVATIONS_PER_DRAIN = 32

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
}) {
  let disposed = false
  let draining = false
  let rerun = false
  const report = (startedAt: number, outcome: "ok" | "error" | "cancelled", errorCode?: string) => {
    trackAnalyticsEvent({
      kind: "operation",
      name: "push.activate",
      ...(deps.surface ? { surface: deps.surface } : {}),
      outcome,
      ...(errorCode ? { errorCode } : {}),
      durationMs: Math.max(0, analyticsNowMs() - startedAt),
    })
  }
  async function drain() {
    if (disposed) return
    if (draining) { rerun = true; return }
    draining = true
    try {
      await runWithAutoReloadBlocker(async () => {
        do {
          rerun = false
          const seen = new Set<string>()
          let navigatedInPass = false
          for (let step = 0; step < MAX_ACTIVATIONS_PER_DRAIN && !disposed; step++) {
            let activation: Activation | null
            try { activation = await deps.peek() }
            catch { break }
            if (!activation || disposed) {
              if (!navigatedInPass) releasePushActivationLock()
              break
            }
            if (seen.has(activation.notificationId)) break
            seen.add(activation.notificationId)

            if (
              deps.expectedViewerUserId
              && activation.viewerUserId
              && activation.viewerUserId !== deps.expectedViewerUserId
            ) {
              if (!deps.ack) break
              try { await deps.ack(activation.notificationId) }
              catch { break }
              continue
            }

            const startedAt = analyticsNowMs()
            const href = deps.hrefFor(activation)
            const targetId = deps.targetIdFor?.(activation)
            try { deps.queueDismiss(activation.notificationId, href, targetId) }
            catch { /* Activation navigation survives unavailable dismissal storage. */ }
            if (disposed || deps.shouldAbortAck?.()) { report(startedAt, "cancelled", "aborted"); break }
            try { deps.prewarm?.(activation, href) }
            catch { /* Pre-warm is best-effort and must never block navigation. */ }
            if (disposed || deps.shouldAbortAck?.()) { report(startedAt, "cancelled", "aborted"); break }
            try {
              deps.navigate(href)
              navigatedInPass = true
            } catch {
              report(startedAt, "error", "navigate_failed")
              break
            }
            if (!deps.ack) { report(startedAt, "ok"); break }
            if (disposed || deps.shouldAbortAck?.()) { report(startedAt, "cancelled", "aborted"); break }
            try { await deps.ack(activation.notificationId) }
            catch { report(startedAt, "error", "ack_failed"); break }
            report(startedAt, "ok")
          }
        } while (rerun && !disposed)
      })
    } finally { draining = false }
  }
  return { drain, dispose: () => { disposed = true }, get disposed() { return disposed } }
}
