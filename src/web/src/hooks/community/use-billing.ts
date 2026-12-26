"use client"

import { useCallback, useMemo } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useCommunityMutationOrigin, useCommunityOnlineAccount } from "./community-origin"
import { applicationKey, type ApplicationOwner } from "@/lib/application-owner"
import type { ApiRequestOptions } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { captureApplicationBillingOrigin } from "@/hooks/billing/use-public-billing"
import {
  readBillingReturn,
  useBillingCore,
  type BillingController,
  type BillingReturn,
} from "@/hooks/billing/use-billing-core"

export { readBillingReturn, type BillingController, type BillingReturn }

export function useBilling(returnFrom: BillingReturn = null, enabled = false, application?: ApplicationOwner) {
  const qc = useQueryClient()
  const communityOrigin = useCommunityMutationOrigin()
  const registry = communityOrigin.registry
  const onlineAccount = useCommunityOnlineAccount()
  const admitted = registry ? onlineAccount : !!application
  const key = useMemo(() => (application ? applicationKey(application, "billing") : communityKeys.billing()), [application])
  const capture = useCallback(() => {
    if (application) return captureApplicationBillingOrigin(application)
    const token = communityOrigin.begin().token
    return {
      assert: () => communityOrigin.assert(token),
      run: <T,>(
        load: (options: ApiRequestOptions) => Promise<T>,
        options?: Pick<ApiRequestOptions, "signal" | "assertActive">,
      ) => communityOrigin.runWith<T>(token, load, options),
    }
  }, [application, communityOrigin])
  const canTryCapture = useCallback(() => !registry || registry.isOnlineAccount(), [registry])
  const invalidateDependents = useCallback(() => {
    if (!registry) return
    void qc.invalidateQueries({ queryKey: communityKeys.bots() })
    void qc.invalidateQueries({ queryKey: communityKeys.machines() })
  }, [qc, registry])
  const readCachedBotProjection = useCallback(() => {
    const cachedBots = registry
      ? qc.getQueryData<{ plan: { id: string }; isFounder: boolean }>(communityKeys.bots())
      : undefined
    return cachedBots ? `${cachedBots.plan.id}:${cachedBots.isFounder}` : null
  }, [qc, registry])

  return useBillingCore(returnFrom, enabled, {
    admitted,
    key,
    canTryCapture,
    capture,
    invalidateDependents,
    readCachedBotProjection,
  })
}
