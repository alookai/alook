"use client"

/* eslint-disable @next/next/no-location-assign-relative-destination -- Product entrances require a new document to unload public tracking. */

import { lazy, Suspense, useEffect, useRef, type ReactNode, type RefObject } from "react"
import * as m from "#paraglide/messages"
import { useSearchParams } from "next/navigation"
import { useQuery } from "@tanstack/react-query"
import type { PublicPricing, BillingOffer } from "@alook/shared/billing"
import { parsePublicPricing } from "@/lib/billing/public-billing-parsers"
import { useSession } from "@/lib/auth-client"
import { apiFetch } from "@/lib/api/client"
import { usePublicBilling } from "@/hooks/billing/use-public-billing"
import { ApplicationPublicQueryProvider, useApplicationOwner } from "@/lib/application-owner-core"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { trackLandingCtaClicked, toAnalyticsCurrentPlan, toAnalyticsPlanId, trackPricingCtaClick, trackPricingView, type PricingCtaAction } from "@/lib/analytics"
import { PricingDetails, PricingFrame } from "./pricing-view"

const LazyFounderPlanChangeDialog = lazy(() =>
  import("@/components/community/billing/founder-plan-change-dialog").then((module) => ({
    default: module.FounderPlanChangeDialog,
  })),
)

function SelectedPlanMessage({ offer, fallback }: {
  offer: (plan: string) => BillingOffer | undefined
  fallback: string
}) {
  const search = useSearchParams()
  const selected = offer(search.get("plan") ?? "")
  const text = selected ? m.pricing_status_selected_plan({ planName: selected.plan.displayName }) : fallback
  return <span>{text}</span>
}

function PricingContent({ signedIn, sessionPending, sessionError, viewTrackedRef }: {
  signedIn: boolean
  sessionPending: boolean
  sessionError: boolean
  viewTrackedRef: RefObject<boolean>
}) {
  const catalog = useQuery({
    queryKey: ["public-pricing"],
    queryFn: async ({ signal }) => ({ ...parsePublicPricing(await apiFetch<unknown>("/api/pricing", { signal })), observed: true }),
    staleTime: 30_000,
    retry: false,
  })
  const owner = useApplicationOwner()
  const billing = usePublicBilling(signedIn, owner)
  const summary = signedIn ? billing.data : undefined
  const [founderSelection, setFounderSelection] = useAtom(useCreateAtom<{ userId: string; priceId: string } | null>(null))
  const founderOfferId = founderSelection?.userId === owner.userId ? founderSelection.priceId : null
  const founderOffer = summary?.offers.find((offer) => offer.priceId === founderOfferId) ?? null
  const setFounderOffer = (offer: BillingOffer | null) =>
    setFounderSelection(offer ? { userId: owner.userId, priceId: offer.priceId } : null)
  const paymentOffer = (plan: string) => summary?.offers.find((item) => item.plan.id === plan)
  const offer = (plan: string) => paymentOffer(plan) ?? catalog.data?.offers.find((item) => item.plan.id === plan)
  const busy = sessionPending || billing.isBusy || catalog.isPending || (signedIn && billing.isPending)
  const unavailable = sessionError || catalog.isError || (signedIn && billing.isError)
  const disabled = (plan: string) => busy || unavailable || catalog.data?.observed !== true || signedIn && !billing.isCurrentRead() || (plan !== "free" && (
    !offer(plan) || (signedIn && !paymentOffer(plan)) || (!summary?.isFounder && summary?.plan.id === plan) || summary?.subscription?.scheduledChange?.plan.id === plan
  ))
  const currentPlan = signedIn && summary ? toAnalyticsCurrentPlan(summary.plan.id, summary.isFounder) : "none"
  useEffect(() => {
    if (viewTrackedRef.current || !catalog.data || sessionPending || sessionError || (signedIn && !summary)) return
    viewTrackedRef.current = true
    trackPricingView({ auth_state: signedIn ? "signed_in" : "guest", current_plan: currentPlan })
  }, [catalog.data, currentPlan, sessionError, sessionPending, signedIn, summary, viewTrackedRef])
  const label = (plan: string) => {
    if (billing.isBusy) return m.common_state_opening()
    if (plan === "free") {
      if (signedIn && summary?.subscription && !summary.isFounder) return m.pricing_action_manage_cancellation()
      return signedIn && !sessionPending
        ? m.common_open_alook()
        : m.common_action_start_free()
    }
    if (summary?.subscription?.scheduledChange?.plan.id === plan) return m.pricing_action_scheduled()
    if (!summary?.isFounder && summary?.plan.id === plan) return m.pricing_action_current_plan()
    const item = offer(plan)
    if (item) return m.pricing_action_choose_plan_named({ planName: item.plan.displayName })
    if (busy) {
      return plan === "studio" ? m.pricing_action_choose_studio() : m.pricing_action_choose_house()
    }
    return m.pricing_action_unavailable()
  }
  const choose = (plan: string) => {
    if (disabled(plan)) return
    const planId = toAnalyticsPlanId(plan)
    if (planId) {
      const action: PricingCtaAction = planId !== "free" ? "choose_plan"
        : !signedIn ? "start_free"
        : summary?.subscription && !summary.isFounder ? "manage_cancellation" : "open_app"
      void trackPricingCtaClick({
        plan_id: planId,
        cta_action: action,
        auth_state: signedIn ? "signed_in" : "guest",
        current_plan: currentPlan,
        entry_point: "pricing_page",
      })
    }
    if (!signedIn) {
      const destination = plan === "free" ? "/c/me/bots" : `/pricing?${new URLSearchParams({ plan })}`
      const signIn = `/sign-in?${new URLSearchParams({ redirect: destination })}`
      trackLandingCtaClicked({ cta_name: "pricing_get_started" }, signIn)
      window.location.assign(signIn)
      return
    }
    if (plan === "free") {
      if (summary?.subscription && !summary.isFounder) void billing.portal()
      else { trackLandingCtaClicked({ cta_name: "pricing_open_app" }); window.location.assign("/c/me/bots") }
      return
    }
    const item = paymentOffer(plan)
    if (!item) return
    if (summary?.isFounder) { setFounderOffer(item); return }
    void (summary?.subscription ? billing.portal(item.priceId) : billing.checkout(item.priceId, false, "pricing_page"))
  }
  const fallbackMessage = summary ? m.pricing_status_current_plan({ planName: summary.plan.displayName }) : ""
  const message = summary?.isFounder
    ? <span>{m.pricing_status_founder_plan({ planName: summary.plan.displayName })}</span>
    : <Suspense fallback={<span>{fallbackMessage}</span>}><SelectedPlanMessage offer={offer} fallback={fallbackMessage} /></Suspense>
  const error = sessionError ? m.pricing_error_session_failed()
    : unavailable ? m.pricing_error_load_failed()
    : billing.actionError
  const retry = () => {
    if (sessionError) { window.location.reload(); return }
    void catalog.refetch()
    if (signedIn) billing.refresh()
  }
  return <>
    <PricingDetails controller={{ catalog: catalog.data, offer, disabled, busy, label, choose, message, error, retry }} />
    {founderOffer ? (
      <Suspense fallback={null}>
        <LazyFounderPlanChangeDialog offer={founderOffer} busy={billing.isBusy} confirmDisabled={disabled(founderOffer.plan.id)} onCancel={() => setFounderOffer(null)} onConfirm={() => {
          if (disabled(founderOffer.plan.id)) return
          const current = paymentOffer(founderOffer.plan.id)
          if (!current || current.priceId !== founderOffer.priceId) { setFounderOffer(null); return }
          setFounderOffer(null)
          void billing.checkout(current.priceId, true, "pricing_page")
        }} />
      </Suspense>
    ) : null}
  </>
}

export type PricingController = {
  catalog: PublicPricing | undefined
  offer: (plan: string) => BillingOffer | undefined
  disabled: (plan: string) => boolean
  busy: boolean
  label: (plan: string) => string
  choose: (plan: string) => void
  message: ReactNode
  error: string | null
  retry: () => void
}

function PricingSession({ signedIn, sessionPending, sessionError, viewTrackedRef }: {
  signedIn: boolean
  sessionPending: boolean
  sessionError: boolean
  viewTrackedRef: RefObject<boolean>
}) {
  return <ApplicationPublicQueryProvider><PricingContent signedIn={signedIn} sessionPending={sessionPending} sessionError={sessionError} viewTrackedRef={viewTrackedRef} /></ApplicationPublicQueryProvider>
}

export default function PricingClient() {
  const session = useSession()
  const viewTrackedRef = useRef(false)
  return <PricingFrame><PricingSession signedIn={Boolean(session.data?.user)} sessionPending={session.isPending} sessionError={Boolean(session.error)} viewTrackedRef={viewTrackedRef} /></PricingFrame>
}
