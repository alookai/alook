"use client"

import {
  installGlobalClientErrorListeners,
  recordClientErrorBreadcrumb,
  reportClientError as reportSharedClientError,
  type ReportClientErrorOptions,
} from "@alook/shared/client-errors/collector"

const NATIVE_SHELL_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

function readInjectedNativeShellVersion(): string | undefined {
  if (typeof window === "undefined") return undefined
  const raw = (window as Window & { __ALOOK_NATIVE_RUNTIME__?: { appVersion?: unknown } })
    .__ALOOK_NATIVE_RUNTIME__?.appVersion
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  return trimmed.length <= 32 && NATIVE_SHELL_VERSION_RE.test(trimmed) ? trimmed : undefined
}

export function reportClientError(error: unknown, options?: ReportClientErrorOptions): boolean {
  if (options?.state?.shellVersion !== undefined) {
    return reportSharedClientError(error, options)
  }
  const shellVersion = readInjectedNativeShellVersion()
  if (!shellVersion) {
    return reportSharedClientError(error, options)
  }
  return reportSharedClientError(error, {
    ...options,
    state: {
      ...options?.state,
      shellVersion,
    },
  })
}

export {
  installGlobalClientErrorListeners,
  recordClientErrorBreadcrumb,
}
