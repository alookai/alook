"use client"

import { useEffect, useRef } from "react"
import { type ClientErrorKind } from "@alook/shared/client-errors"
import {
  recordClientErrorBreadcrumb,
  reportClientError,
} from "@/lib/client-errors"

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

export function reportOnlineRetryAction(
  boundary: string,
  code: string,
  detail?: string,
): boolean {
  if (!isOnlineForTelemetry() || isTelemetryPreviewEnvironment()) return false
  recordClientErrorBreadcrumb(`retry:${boundary}:${code}`)
  return reportClientError(new Error(detail ? `${boundary}: ${detail}` : `${boundary} ${code}`), {
    kind: "react_boundary",
    boundary,
    code,
    force: true,
  })
}

export function useOnlineErrorSurfaceTelemetry(
  visible: boolean,
  boundary: string,
  code: string,
  detail?: string,
): void {
  const reportedForShowRef = useRef(false)
  useEffect(() => {
    if (!visible) {
      reportedForShowRef.current = false
      return
    }
    if (reportedForShowRef.current) return
    if (!isOnlineForTelemetry() || isTelemetryPreviewEnvironment()) return
    reportedForShowRef.current = true
    recordClientErrorBreadcrumb(`err_surface:${boundary}:${code}`)
    reportClientError(new Error(detail ? `${boundary}: ${detail}` : `${boundary} ${code}`), {
      kind: "react_boundary",
      boundary,
      code,
    })
  }, [visible, boundary, code, detail])
}

export function useReportClientError(
  error: unknown,
  boundary: string,
  options?: { kind?: ClientErrorKind; code?: string },
): void {
  const kind = options?.kind
  const code = options?.code
  useEffect(() => {
    if (!error) return
    reportClientError(error, { boundary, kind, code })
  }, [error, boundary, kind, code])
}

export function useReportLazyFeedbackFailure(phase: "failed" | "render", label?: string): void {
  useEffect(() => {
    if (phase !== "failed") return
    reportClientError(new Error(`Lazy view load failed: ${label ?? "view"}`), {
      kind: "chunk_load",
      boundary: "lazy_feedback",
      code: "chunk_load",
    })
  }, [phase, label])
}
