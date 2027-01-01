"use client"

import {
  community_billing_err_cancel_change,
} from "#paraglide/messages/community_billing_err_cancel_change"
import {
  community_billing_err_checkout_in_progress,
} from "#paraglide/messages/community_billing_err_checkout_in_progress"
import {
  community_billing_err_founder_protected,
} from "#paraglide/messages/community_billing_err_founder_protected"
import {
  community_billing_err_open_checkout,
} from "#paraglide/messages/community_billing_err_open_checkout"
import {
  community_billing_err_open_portal,
} from "#paraglide/messages/community_billing_err_open_portal"
import {
  community_billing_err_price_unavailable,
} from "#paraglide/messages/community_billing_err_price_unavailable"
import {
  community_billing_err_subscription_exists,
} from "#paraglide/messages/community_billing_err_subscription_exists"
import {
  community_billing_err_subscription_required,
} from "#paraglide/messages/community_billing_err_subscription_required"
import {
  community_billing_err_subscription_unsupported,
} from "#paraglide/messages/community_billing_err_subscription_unsupported"
import {
  community_billing_err_unavailable,
} from "#paraglide/messages/community_billing_err_unavailable"
import { useEffect, useLayoutEffect, useCallback, useMemo } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { parseBillingRedirectResponse, parseBillingSummary } from "@/lib/billing/public-billing-parsers"
import { isTauri } from "@alook/shared/mode"
import { useCreateStore, useSelector } from "@tanstack/react-store"
import { readTauriOpenUrl } from "@/lib/external-link"
import { isAbortError, type FeatureErrorMap } from "@/lib/errors"
import { webBillingSdk } from "@/lib/alook-billing-sdk"
import { getErrorMessage, type ApiRequestOptions } from "@/lib/api/client"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { toAnalyticsPlanId, trackBeginCheckout, type BillingEntryPoint } from "@/lib/analytics"
import { stripeAmountToMajorUnit } from "@alook/shared/analytics"
import type { DisplayReadProof } from "@/lib/community/navigation/display-window-persistence"

import { readBillingReturn, type BillingReturn } from "@/lib/billing/billing-return"

export { readBillingReturn, type BillingReturn }

export const BILLING_ERROR_MAP: FeatureErrorMap = {
  billing_checkout_in_progress: () => community_billing_err_checkout_in_progress(),
  billing_founder_protected: () => community_billing_err_founder_protected(),
  billing_price_unavailable: () => community_billing_err_price_unavailable(),
  billing_subscription_exists: () => community_billing_err_subscription_exists(),
  billing_subscription_required: () => community_billing_err_subscription_required(),
  billing_subscription_unsupported: () => community_billing_err_subscription_unsupported(),
  billing_unavailable: () => community_billing_err_unavailable(),
}

type BillingAction =
  | {
      kind: "checkout"
      priceId: string
      founderAcknowledged: boolean
      entryPoint: BillingEntryPoint
    }
  | { kind: "portal"; priceId?: string }

export type BillingOriginCapture = {
  assert: () => void
  run: <T>(
    load: (options: ApiRequestOptions) => Promise<T>,
    options?: Pick<ApiRequestOptions, "signal" | "assertActive">,
  ) => Promise<T>
}

export type BillingOriginAdapter = {
  admitted: boolean
  key: readonly unknown[]
  canTryCapture: () => boolean
  capture: () => BillingOriginCapture
  invalidateDependents: () => void
  readCachedBotProjection: () => string | null
}

export function useBillingCore(
  returnFrom: BillingReturn,
  enabled: boolean,
  adapter: BillingOriginAdapter,
) {
  const qc = useQueryClient()
  const { admitted, key, canTryCapture, capture, invalidateDependents, readCachedBotProjection } = adapter
  const viewActive = enabled && admitted
  const tryCapture = useCallback(() => {
    if (!admitted || !canTryCapture()) return
    try {
      const original = capture()
      original.assert()
      return original
    } catch (error) {
      if (!isAbortError(error)) throw error
    }
  }, [admitted, canTryCapture, capture])
  const keySignature = JSON.stringify(key)
  const ui = useCreateStore({
    scopeKey: keySignature,
    active: viewActive, generation: 0, lock: null as symbol | null, redirecting: false,
    awaitingExternalReturn: false,
    actionError: null as string | null, polling: false, observedPlan: null as string | null,
    handledReturn: null as BillingReturn, returnStartedAt: 0, returnComplete: false,
  })
  const state = useSelector(ui, (current) => current)
  useLayoutEffect(() => {
    ui.setState((current) => {
      if (current.scopeKey !== keySignature) {
        return {
          scopeKey: keySignature,
          active: viewActive,
          generation: current.generation + 1,
          lock: null,
          redirecting: false,
          awaitingExternalReturn: false,
          actionError: null,
          polling: false,
          observedPlan: null,
          handledReturn: null,
          returnStartedAt: 0,
          returnComplete: false,
        }
      }
      return {
        ...current,
        active: viewActive,
        ...(!current.active && viewActive ? { lock: null, redirecting: false } : {}),
      }
    })
    return () => ui.setState((current) => ({ ...current, active: false, generation: current.generation + 1 }))
  }, [keySignature, ui, viewActive])
  const captureView = useCallback(() => {
    const original = capture()
    const generation = ui.get().generation
    return {
      ...original,
      assertView: () => {
        original.assert()
        const current = ui.get()
        if (!current.active || current.generation !== generation) {
          throw new DOMException("Retired billing view", "AbortError")
        }
      },
    }
  }, [capture, ui])
  const query = useQuery({
    queryKey: key,
    enabled: enabled && admitted,
    subscribed: enabled,
    queryFn: async ({ signal }) => {
      const original = capture()
      const summary = parseBillingSummary(await original.run((o) => webBillingSdk.getSummary(o), { signal }))
      original.assert()
      return { ...summary, ...({ observed: true } satisfies DisplayReadProof) }
    },
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    refetchInterval: state.polling ? 2_000 : false,
    retry: false,
  })
  const queryData = query.data
  const data = useMemo(() => (queryData ? parseBillingSummary(queryData) : undefined), [queryData])
  const isCurrentRead = useCallback(() => {
    const current = qc.getQueryState<typeof queryData>(key)
    return enabled && admitted && current?.status === "success" && !current.isInvalidated && current.data === queryData && current.data?.observed === true
  }, [enabled, admitted, key, qc, queryData])
  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      ui.setState((current) => ({ ...current, lock: null, redirecting: false }))
      if (enabled && tryCapture()) {
        void qc.invalidateQueries({ queryKey: key, exact: true })
        invalidateDependents()
      }
    }
    window.addEventListener("pageshow", restore)
    return () => window.removeEventListener("pageshow", restore)
  }, [tryCapture, enabled, invalidateDependents, key, qc, ui])
  useEffect(() => {
    if (!enabled || !state.awaitingExternalReturn) return
    const onReturn = () => {
      if (!ui.get().awaitingExternalReturn) return
      if (!tryCapture()) return
      ui.setState((prev) => ({ ...prev, awaitingExternalReturn: false }))
      void qc.invalidateQueries({ queryKey: key, exact: true })
      invalidateDependents()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") onReturn()
    }
    window.addEventListener("focus", onReturn)
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      window.removeEventListener("focus", onReturn)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [enabled, state.awaitingExternalReturn, tryCapture, ui, qc, key, invalidateDependents])
  useEffect(() => {
    const current = ui.get()
    if (!returnFrom || !enabled) {
      ui.setState((prev) => ({ ...prev, polling: false, handledReturn: returnFrom ? prev.handledReturn : null }))
      return
    }
    if (current.handledReturn === returnFrom) {
      if (!current.returnComplete && returnFrom !== "cancel" && Date.now() - current.returnStartedAt < 30_000) {
        ui.setState((prev) => ({ ...prev, polling: true }))
      }
      return
    }
    if (!tryCapture()) return
    ui.setState((prev) => ({
      ...prev,
      handledReturn: returnFrom,
      returnComplete: false,
      returnStartedAt: Date.now(),
      polling: returnFrom !== "cancel",
    }))
    void qc.invalidateQueries({ queryKey: key, exact: true })
    invalidateDependents()
  }, [enabled, returnFrom, qc, ui, tryCapture, key, invalidateDependents])
  useEffect(() => {
    if (!enabled || !state.polling || !tryCapture()) return
    const original = captureView()
    const timer = setTimeout(() => {
      try { original.assertView() } catch { return }
      ui.setState((prev) => ({ ...prev, returnComplete: true, polling: false }))
    }, Math.max(0, 30_000 - (Date.now() - state.returnStartedAt)))
    return () => clearTimeout(timer)
  }, [captureView, tryCapture, enabled, state.polling, state.returnStartedAt, ui])
  useEffect(() => {
    if (!enabled || !query.data || !isCurrentRead()) return
    if (!tryCapture()) return
    const projection = `${query.data.plan.id}:${query.data.isFounder}`
    const previous = ui.get().observedPlan ?? readCachedBotProjection()
    if (previous !== null && previous !== projection) invalidateDependents()
    const settled = returnFrom === "checkout" && !query.data.isFounder && query.dataUpdatedAt >= ui.get().returnStartedAt
      && query.data.subscription?.status === "active" && query.data.subscription.plan.id === query.data.plan.id
    ui.setState((prev) => ({ ...prev, observedPlan: projection, ...(settled ? { returnComplete: true, polling: false } : {}) }))
  }, [enabled, returnFrom, query.data, query.dataUpdatedAt, ui, tryCapture, invalidateDependents, readCachedBotProjection, isCurrentRead])
  type Original = ReturnType<typeof captureView>
  const redirect = useMutation({
    mutationKey: [...key, "redirect"],
    retry: false,
    mutationFn: async ({ action, original }: { action: BillingAction; original: Original }) => {
      original.assertView()
      const body = action.priceId ? {
        priceId: action.priceId,
        ...(action.kind === "checkout" && action.founderAcknowledged ? { founderAcknowledged: true } : {}),
      } : undefined
      const requestRedirect = () => original.run(
        (o) => webBillingSdk.createSession(action.kind, body, o), { assertActive: original.assertView },
      )
      const raw = action.kind === "portal"
        ? await measureAnalyticsOperation("billing.portal", requestRedirect, { surface: action.priceId ? "change_plan" : "manage" })
        : await requestRedirect()
      const result = parseBillingRedirectResponse(raw)
      original.assertView()
      const url = new URL(result.url)
      if (url.protocol !== "https:") throw new Error("INVALID_BILLING_URL")
      return url.href
    },
  })
  const start = async (action: BillingAction) => {
    if (ui.get().lock || !query.data || !isCurrentRead()) return
    if (query.data.isFounder && (action.kind !== "checkout" || !action.founderAcknowledged)) return
    const original = captureView()
    const lock = Symbol("billing-action")
    original.assertView()
    const offer = action.kind === "checkout" ? query.data.offers.find((item) => item.priceId === action.priceId) : undefined
    ui.setState((prev) => ({ ...prev, lock, actionError: null }))
    try {
      const url = await redirect.mutateAsync({ action, original })
      original.assertView()
      if (ui.get().lock !== lock) return
      const planId = offer ? toAnalyticsPlanId(offer.plan.id) : null
      if (offer && planId && planId !== "free" && action.kind === "checkout") {
        const value = stripeAmountToMajorUnit(offer.unitAmount, offer.currency)
        if (value !== null) {
          void trackBeginCheckout({ plan_id: planId, currency: offer.currency, value, entry_point: action.entryPoint }, original.assertView)
        }
      }
      if (isTauri()) {
        const openUrl = readTauriOpenUrl()
        if (!openUrl) throw new Error("NATIVE_OPENER_UNAVAILABLE")
        await openUrl(url)
        original.assertView()
        if (ui.get().lock === lock) {
          ui.setState((prev) => ({ ...prev, lock: null, redirecting: false, awaitingExternalReturn: true }))
        }
        return
      }
      ui.setState((prev) => ({ ...prev, redirecting: true }))
      window.location.assign(url)
    } catch (error) {
      try { original.assertView() } catch { return }
      if (isAbortError(error) || ui.get().lock !== lock) return
      const fallback = action.kind === "checkout"
        ? community_billing_err_open_checkout()
        : community_billing_err_open_portal()
      ui.setState((prev) => ({
        ...prev,
        lock: null,
        redirecting: false,
        actionError: getErrorMessage(error, fallback, BILLING_ERROR_MAP),
      }))
      void query.refetch({ cancelRefetch: false })
    }
  }
  const cancelMutation = useMutation({
    mutationKey: [...key, "cancel-change"],
    retry: false,
    mutationFn: async (original: Original) => {
      original.assertView()
      await qc.cancelQueries({ queryKey: key, exact: true })
      original.assertView()
      const resource = qc.getQueryCache().find({ queryKey: key, exact: true })
      const before = resource?.state.data
      const summary = parseBillingSummary(
        await original.run((o) => webBillingSdk.cancelChange(o), { assertActive: original.assertView }),
      )
      original.assert()
      if (resource && qc.getQueryCache().find({ queryKey: key, exact: true }) === resource) {
        qc.setQueryData(key, (current: unknown) => (current === before ? { ...summary, observed: false } : current))
      }
      original.assert()
      await qc.invalidateQueries({ queryKey: key, exact: true })
      original.assert()
      return summary
    },
  })
  const cancelChange = async () => {
    if (ui.get().lock || !query.data?.subscription?.scheduledChange || query.data.isFounder || !isCurrentRead()) return
    const original = captureView()
    const lock = Symbol("billing-cancel")
    original.assertView()
    ui.setState((prev) => ({ ...prev, lock, actionError: null }))
    try {
      await cancelMutation.mutateAsync(original)
      original.assertView()
    } catch (error) {
      try { original.assertView() } catch { return }
      if (!isAbortError(error) && ui.get().lock === lock) {
        const message = getErrorMessage(
          error,
          community_billing_err_cancel_change(),
          BILLING_ERROR_MAP,
        )
        ui.setState((prev) => ({ ...prev, actionError: message }))
        void query.refetch({ cancelRefetch: false })
      }
    } finally {
      try {
        original.assertView()
        if (ui.get().lock === lock) ui.setState((prev) => ({ ...prev, lock: null }))
      } catch {}
    }
  }
  const refresh = () => {
    captureView().assertView()
    ui.setState((prev) => (prev.actionError ? { ...prev, actionError: null } : prev))
    void query.refetch({ cancelRefetch: false })
    invalidateDependents()
  }
  return {
    ...query,
    data,
    isCurrentRead,
    returnFrom,
    polling: state.polling,
    actionError: state.actionError,
    isBusy: redirect.isPending || state.redirecting || cancelMutation.isPending,
    isCancelingChange: cancelMutation.isPending,
    cancelChange,
    checkout: (priceId: string, founderAcknowledged: boolean, entryPoint: BillingEntryPoint) =>
      start({ kind: "checkout", priceId, founderAcknowledged, entryPoint }),
    portal: (priceId?: string) => start({ kind: "portal", priceId }),
    refresh,
  }
}

export type BillingController = ReturnType<typeof useBillingCore>
