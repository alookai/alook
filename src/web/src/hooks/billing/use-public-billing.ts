"use client"

import { useCallback, useMemo } from "react"
import {
  applicationKey,
  assertApplicationOwner,
  captureApplicationOwner,
  invalidateApplicationAuthentication,
  type ApplicationOwner,
} from "@/lib/application-owner-core"
import type { ApiRequestOptions } from "@/lib/api/client"
import { useBillingCore, type BillingOriginCapture } from "./use-billing-core"

export function captureApplicationBillingOrigin(application: ApplicationOwner): BillingOriginCapture {
  const token = captureApplicationOwner(application)
  return {
    assert: () => assertApplicationOwner(token),
    run: <T,>(
      load: (options: ApiRequestOptions) => Promise<T>,
      options?: Pick<ApiRequestOptions, "signal" | "assertActive">,
    ) =>
      load({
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
