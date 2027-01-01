"use client";

import type { MouseEvent } from "react"
import { sendGTMEvent } from "@next/third-parties/google";
import { isTauri } from "@alook/shared/mode"
import {
  hasAnalyticsConsent,
  isEmbeddedAnalyticsContext,
  isTrackablePublicPath,
  readAnalyticsConsent,
} from "@/lib/analytics-consent"

import { captureProductAnalytics } from "@/lib/product-analytics"
import { handoffLandingSignInCta } from "@/lib/landing-sign-in-cta"
import {
  LANDING_CTA_NAMES, SOLUTION_SLUGS, BLOG_NEWSLETTER_PLACEMENTS, ANALYTICS_ORIGIN, analyticsPlanIds,
  pricingCtaParams, checkoutParams,
  type BlogNewsletterPlacement, type DesktopDownloadDelivery, type DesktopDownloadPlatform,
  type DesktopDownloadSurface, type ONBOARDING_ANALYTICS_STAGES, type OnboardingAnalyticsContext,
  type PricingCtaFields, type CheckoutFields, type WebDesktopPromptAction, type WebDesktopPromptVariant,
} from "@/lib/product-analytics-contract"
export type { AnalyticsAuthState, AnalyticsPlanId, AnalyticsCurrentPlan, BillingEntryPoint, PricingCtaAction } from "@/lib/product-analytics-contract"
import type { AnalyticsPlanId, AnalyticsAuthState, AnalyticsCurrentPlan } from "@/lib/product-analytics-contract"

const analyticsPlanIdSet = new Set<string>(analyticsPlanIds)
const solutionSlugSet = new Set<string>(SOLUTION_SLUGS)

function trackPublicWaeInteraction(event: { name: string; surface: string; target: string }) {
  if (isEmbeddedAnalyticsContext() || readAnalyticsConsent() === "denied") return
  void import("@/lib/analytics-foundation")
    .then(({ trackAnalyticsEvent }) => trackAnalyticsEvent({ kind: "interaction", ...event }))
    .catch(() => {})
}

function sendConsentAwareGTMEvent(payload: Record<string, unknown>, assertCurrent?: () => void) {
  try {
    if (typeof window === "undefined" || !isTrackablePublicPath(window.location.pathname)
      || readAnalyticsConsent() === "denied") return
    if (isTauri() ? !hasAnalyticsConsent() : window.location.origin !== ANALYTICS_ORIGIN) return
    assertCurrent?.()
    sendGTMEvent(payload)
  } catch {}
}

export function toAnalyticsPlanId(value: string): AnalyticsPlanId | null {
  return analyticsPlanIdSet.has(value) ? value as AnalyticsPlanId : null
}

export function toAnalyticsCurrentPlan(value: string, isFounder = false): AnalyticsCurrentPlan {
  if (isFounder) return "founder"
  return toAnalyticsPlanId(value) ?? "unknown"
}

export function trackPricingView(params: {
  auth_state: AnalyticsAuthState
  current_plan: AnalyticsCurrentPlan
}) {
  const { auth_state, current_plan } = params
  if (!["guest", "signed_in"].includes(auth_state) || !["none", ...analyticsPlanIds, "founder", "unknown"].includes(current_plan)) return
  trackPublicWaeInteraction({ name: "page.view", surface: "pricing", target: auth_state })
  sendConsentAwareGTMEvent({ event: "pricing_view", auth_state, current_plan })
}

export function trackPricingCtaClick(params: PricingCtaFields, assertCurrent?: () => void) {
  const safe = pricingCtaParams(params)
  if (!safe) return
  if (typeof window !== "undefined" && /^\/c(?:\/|$)/u.test(window.location.pathname)) {
    return captureProductAnalytics({ event: "pricing_cta_click", ...params }, assertCurrent)
  }
  try { assertCurrent?.() } catch { return }
  trackPublicWaeInteraction({ name: "cta.click", surface: safe.entry_point, target: safe.cta_id })
  sendConsentAwareGTMEvent({ event: "pricing_cta_click", ...safe }, assertCurrent)
}

export function trackBeginCheckout(params: CheckoutFields, assertCurrent?: () => void) {
  const safe = checkoutParams(params)
  if (!safe) return
  if (typeof window !== "undefined" && /^\/c(?:\/|$)/u.test(window.location.pathname)) {
    return captureProductAnalytics({ event: "begin_checkout", ...params }, assertCurrent)
  }
  sendConsentAwareGTMEvent({ event: "begin_checkout", ...safe }, assertCurrent)
}

export type GithubOutboundSurface = "landing" | "blog" | "public_nav" | "public_footer"

export function trackCommunityRuntimeConnected(assertCurrent?: () => void) {
  return captureProductAnalytics({ event: "runtime_connected" }, assertCurrent)
}

export function trackFirstAgentReplyPersisted(
  conversationType: "dm" | "channel" | "thread",
  assertCurrent?: () => void,
) {
  return captureProductAnalytics({ event: "first_agent_reply_persisted", conversationType }, assertCurrent)
}

export function trackGithubOutboundClicked(surface: GithubOutboundSurface) {
  if (!["landing", "blog", "public_nav", "public_footer"].includes(surface)) return
  sendConsentAwareGTMEvent({
    event: "github_outbound_clicked",
    surface,
    destination: "alook_repo",
  })
}

export function trackSolutionCardClicked(slug: string) {
  if (!solutionSlugSet.has(slug)) return
  trackPublicWaeInteraction({ name: "cta.click", surface: "solutions", target: slug })
  sendConsentAwareGTMEvent({
    event: "solutions_card_clicked",
    surface: "solutions",
    destination: slug,
  })
}

export function trackContactHandleCopied(target: "alook_handle" = "alook_handle") {
  if (target !== "alook_handle") return
  trackPublicWaeInteraction({ name: "contact.copy", surface: "contact", target })
  sendConsentAwareGTMEvent({
    event: "contact_handle_copied",
    surface: "contact",
    target,
  })
}

export type CommunityOnboardingStage = (typeof ONBOARDING_ANALYTICS_STAGES)[number];

export function trackCommunityOnboardingStarted(assertCurrent?: () => void) {
  void captureProductAnalytics({ event: "community_onboarding_started" }, assertCurrent);
}

export function trackCommunityOnboardingStageCompleted(
  stage: CommunityOnboardingStage,
  assertCurrent?: () => void,
  context?: OnboardingAnalyticsContext,
) {
  void captureProductAnalytics({ event: "community_onboarding_stage_completed", stage, ...context }, assertCurrent);
}

export function trackCommunityOnboardingSkipped(
  stage: CommunityOnboardingStage,
  assertCurrent?: () => void,
  context?: OnboardingAnalyticsContext,
) {
  void captureProductAnalytics({ event: "community_onboarding_skipped", stage, ...context }, assertCurrent);
}

export function trackLandingCtaClicked(params: { cta_name: string }, navigation?: string | MouseEvent<HTMLAnchorElement>) {
  if (typeof window === "undefined" || !isTrackablePublicPath(window.location.pathname)
    || !LANDING_CTA_NAMES.includes(params.cta_name)) return
  if (navigation && handoffLandingSignInCta(params.cta_name, navigation)) return
  void captureProductAnalytics({ event: "landing_cta_clicked", ctaName: params.cta_name })
}

export function trackBlogNewsletterSubscribed(params: { placement: BlogNewsletterPlacement; sourcePath?: string }) {
  if (typeof window === "undefined" || !isTrackablePublicPath(window.location.pathname)
    || !BLOG_NEWSLETTER_PLACEMENTS.includes(params.placement)) return
  void captureProductAnalytics({
    event: "blog_newsletter_subscribed",
    placement: params.placement,
    sourcePath: params.sourcePath ?? window.location.pathname,
  })
}

export function trackDesktopDownloadClicked(
  params: {
    surface: DesktopDownloadSurface
    platform: DesktopDownloadPlatform
    delivery: DesktopDownloadDelivery
  },
  assertCurrent?: () => void,
) {
  void captureProductAnalytics({ event: "desktop_download_clicked", ...params }, assertCurrent)
}

export function trackWebDesktopPromptAction(
  params: {
    action: WebDesktopPromptAction
    variant: WebDesktopPromptVariant
    platform?: DesktopDownloadPlatform
  },
  assertCurrent?: () => void,
) {
  void captureProductAnalytics({ event: "web_desktop_prompt_action", ...params }, assertCurrent)
}
