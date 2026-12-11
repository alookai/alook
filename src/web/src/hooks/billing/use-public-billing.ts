"use client"

import { useCallback, useMemo } from "react"
import {
  applicationKey,
  assertApplicationOwner,
  captureApplicationOwner,
  invalidateApplicationAuthentication,
  type ApplicationOwner,
} from "@/lib/application-owner-core"
import { apiFetch, type ApiRequestOptions } from "@/lib/api/client"
import { useBillingCore, type BillingOriginCapture } from "./use-billing-core"

export function captureApplicationBillingOrigin(application: ApplicationOwner): BillingOriginCapture {
  const token = captureApplicationOwner(application)
  return {
    assert: () => assertApplicationOwner(token),
    request: <T,>(path: string, options?: ApiRequestOptions) =>
      apiFetch<T>(path, {
        ...options,
        authenticationAccount: application.userId,
        assertActive: () => {
          assertApplicationOwner(token, options?.signal ?? undefined)
          options?.assertActive?.()
        },
        onUnauthorized: () => invalidateApplicationAuthentication(token, options?.signal ?? undefined),
      }),
  }
}

const noop = () => {}
const noCachedProjection = () => null
const alwaysEligible = () => true

export function usePublicBilling(enabled: boolean, application: ApplicationOwner) {
  const key = useMemo(() => applicationKey(application, "billing"), [application])
  const capture = useCallback(() => captureApplicationBillingOrigin(application), [application])
  return useBillingCore(null, enabled, {
    admitted: true,
    key,
    canTryCapture: alwaysEligible,
    capture,
    invalidateDependents: noop,
    readCachedBotProjection: noCachedProjection,
  })
}
