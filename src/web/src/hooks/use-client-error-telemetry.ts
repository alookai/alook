"use client"

import { useEffect, useRef } from "react"
import { type ClientErrorKind } from "@alook/shared/client-errors"
import {
  recordClientErrorBreadcrumb,
  reportClientError,
} from "@/lib/client-errors"

export interface OnlineErrorTelemetryContext {
  detail?: string
  error?: unknown
  endpoint?: string
  source?: string
}

export function isTelemetryPreviewEnvironment(): boolean {
  if (typeof window === "undefined") return true
  try {
    const pathname = window.location?.pathname ?? ""
    if (pathname === "/brand-visual" || pathname.startsWith("/brand-visual/") || pathname === "/iframe.html") {
      return true
    }
    const win = window as Window & {
      __STORYBOOK_PREVIEW__?: unknown
      __STORYBOOK_ADDONS_PREVIEW__?: unknown
    }
    if (win.__STORYBOOK_PREVIEW__ !== undefined || win.__STORYBOOK_ADDONS_PREVIEW__ !== undefined) {
      return true
    }
    if (typeof document !== "undefined" && document.querySelector?.("[data-storybook-product-surface]")) {
      return true
    }
  } catch {
    return true
  }
  return false
}

function isOnlineForTelemetry(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === true
}

function normalizeContext(detailOrContext?: string | OnlineErrorTelemetryContext): OnlineErrorTelemetryContext {
  if (typeof detailOrContext === "string") return { detail: detailOrContext }
  return detailOrContext ?? {}
}

function resolveBoundary(boundary: string, source?: string): string {
  return source ? `${boundary}:${source}` : boundary
}

export function reportOnlineRetryAction(
  boundary: string,
  code: string,
  detailOrContext?: string | OnlineErrorTelemetryContext,
): boolean {
  if (!isOnlineForTelemetry() || isTelemetryPreviewEnvironment()) return false
  const ctx = normalizeContext(detailOrContext)
  const resolvedBoundary = resolveBoundary(boundary, ctx.source)
  recordClientErrorBreadcrumb(`retry:${resolvedBoundary}:${code}`)
  const hasError = ctx.error !== undefined && ctx.error !== null
  const fallbackMessage = ctx.detail ? `${resolvedBoundary}: ${ctx.detail}` : `${resolvedBoundary} ${code}`
  return reportClientError(hasError ? ctx.error : fallbackMessage, {
    kind: "ui_retry",
    boundary: resolvedBoundary,
    code,
    noStack: !hasError,
    ...(ctx.endpoint ? { state: { endpoint: ctx.endpoint } } : {}),
    force: true,
  })
}

export function useOnlineErrorSurfaceTelemetry(
  visible: boolean,
  boundary: string,
  code: string,
  detailOrContext?: string | OnlineErrorTelemetryContext,
): void {
  const ctx = normalizeContext(detailOrContext)
  const detail = ctx.detail
  const error = ctx.error
  const endpoint = ctx.endpoint
  const source = ctx.source
  const reportedForShowRef = useRef(false)
  useEffect(() => {
    if (!visible) {
      reportedForShowRef.current = false
      return
    }
    if (reportedForShowRef.current) return
    if (!isOnlineForTelemetry() || isTelemetryPreviewEnvironment()) return
    reportedForShowRef.current = true
    const resolvedBoundary = resolveBoundary(boundary, source)
    recordClientErrorBreadcrumb(`err_surface:${resolvedBoundary}:${code}`)
    const hasError = error !== undefined && error !== null
    const fallbackMessage = detail ? `${resolvedBoundary}: ${detail}` : `${resolvedBoundary} ${code}`
    reportClientError(hasError ? error : fallbackMessage, {
      kind: "ui_load_failed",
      boundary: resolvedBoundary,
      defaultCode: code,
      noStack: !hasError,
      ...(endpoint ? { state: { endpoint } } : {}),
    })
  }, [visible, boundary, code, detail, error, endpoint, source])
}

export function useReportClientError(
  error: unknown,
  boundary: string,
  options?: { kind?: ClientErrorKind; defaultKind?: ClientErrorKind; code?: string },
): void {
  const kind = options?.kind
  const defaultKind = options?.defaultKind
  const code = options?.code
  useEffect(() => {
    if (!error) return
    reportClientError(error, { boundary, kind, defaultKind, code })
  }, [error, boundary, kind, defaultKind, code])
}

export function useReportLazyFeedbackFailure(
  phase: "failed" | "render",
  label?: string,
  error?: unknown,
): void {
  useEffect(() => {
    if (phase !== "failed") return
    const hasError = error !== undefined && error !== null
    reportClientError(hasError ? error : `Lazy view load failed: ${label ?? "view"}`, {
      kind: "chunk_load",
      boundary: "lazy_feedback",
      code: "chunk_load",
      noStack: !hasError,
    })
  }, [phase, label, error])
}
