"use client"

import {
  installGlobalClientErrorListeners,
  recordClientErrorBreadcrumb,
  reportClientError as reportSharedClientError,
  type MobilePushWakeOutcome,
  type MobilePushWakeSource,
  type NotifPipelineOutcome,
  type NotifPipelineStage,
  type ReportClientErrorOptions,
} from "@alook/shared/client-errors/collector"

export type {
  MobilePushWakeOutcome,
  MobilePushWakeSource,
  NotifPipelineOutcome,
  NotifPipelineStage,
}

export function reportClientError(error: unknown, options?: ReportClientErrorOptions): boolean {
  const raw = typeof window !== "undefined"
    ? (window as Window & { __ALOOK_NATIVE_RUNTIME__?: { appVersion?: unknown } }).__ALOOK_NATIVE_RUNTIME__?.appVersion
    : undefined
  const v = typeof raw === "string" ? raw.trim() : ""
  return reportSharedClientError(
    error,
    v && v.length <= 32 && /^\d+\.\d+\.\d+/.test(v) && options?.state?.shellVersion === undefined
      ? { ...options, state: { ...options?.state, shellVersion: v } }
      : options,
  )
}

export { installGlobalClientErrorListeners, recordClientErrorBreadcrumb }
