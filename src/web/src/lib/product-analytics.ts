"use client"

import { isTauri } from "@alook/shared/mode"
import { GOOGLE_ADS_SIGNUP_FRAME_ID, clearLandingAttribution, googleCommand, isPublicAnalyticsPath, readAnalyticsConsent } from "@/lib/analytics-consent"
import { LANDING_CTA_NAMES, BLOG_NEWSLETTER_PLACEMENTS, ONBOARDING_ANALYTICS_STAGES, ONBOARDING_SETUP_MODES, ONBOARDING_HARNESS_IDS, PRODUCT_ANALYTICS_EVENTS, ANALYTICS_ORIGIN, GOOGLE_ADS_SIGNUP_DESTINATION, GOOGLE_ADS_TRACKING_ENABLED, pricingCtaParams, checkoutParams, type BlogNewsletterPlacement, type OnboardingAnalyticsContext, type OnboardingSetupMode, type PricingCtaFields, type CheckoutFields } from "@/lib/product-analytics-contract"
import { authFailureParams } from "@/lib/auth-failure"

export type ProductAnalyticsInput =
  | { event: "landing_cta_clicked"; ctaName: string; sourcePath?: string }
  | { event: "blog_newsletter_subscribed"; placement: BlogNewsletterPlacement; sourcePath?: string }
  | { event: "login_page_view" }
  | { event: "sign_up" | "sign_in_success"; method: string }
  | { event: "sign_in_failed"; method: string; failureStage: "send_code" | "verify_code" | "social_start" | "provider_callback"; error: unknown }
  | ({ event: "onboarding_enter_clicked"; serverId: string } & OnboardingAnalyticsContext)
  | ({ event: "onboarding_first_message" } & OnboardingAnalyticsContext)
  | { event: "community_onboarding_started" }
  | ({ event: "community_onboarding_stage_completed" | "community_onboarding_skipped"; stage: string } & OnboardingAnalyticsContext)
  | { event: "invitation_link_visit"; token: string }
  | ({ event: "community_onboarding_completed" } & OnboardingAnalyticsContext)
  | { event: "human_invitation_sent" | "human_invitation_copied" | "invited_human_joined" }
  | ({ event: "pricing_cta_click" } & PricingCtaFields)
  | ({ event: "begin_checkout" } & CheckoutFields)
  | { event: "runtime_connected" }
  | { event: "first_agent_reply_persisted"; conversationType: "dm" | "channel" | "thread" }

type EventPayload = { event: ProductAnalyticsInput["event"]; params: Record<string, unknown> }
type EventFrameWindow = Window & {
  sendProductEvent?: (input: EventPayload) => void
  sendSignupConversion?: (destination: string) => void
}
const onboardingKey = "alook:onboarding-event"

export function allowsProductAnalyticsPlatform(signupConversion = false): boolean {
  if (typeof window === "undefined") return false
  if (!isTauri()) return !("__ALOOK_NATIVE_RUNTIME__" in window) && !("__TAURI_INTERNALS__" in window)
  if (signupConversion) return false
  const runtime = (window as Window & { __ALOOK_NATIVE_RUNTIME__?: { formFactor?: unknown; platform?: unknown } }).__ALOOK_NATIVE_RUNTIME__
  return runtime?.formFactor === "desktop"
    && (runtime.platform === "macos" || runtime.platform === "windows" || runtime.platform === "linux")
}

function prepareProductAnalytics(signupConversion: boolean): HTMLIFrameElement | null {
  const allowed = allowsProductAnalyticsPlatform(signupConversion) && readAnalyticsConsent() !== "denied"
  if (!allowed || isTauri()) clearLandingAttribution()
  if (!allowed) return null
  try {
    const id = signupConversion ? GOOGLE_ADS_SIGNUP_FRAME_ID : "alook-product-events"
    let frame = document.getElementById(id) as HTMLIFrameElement | null
    if (signupConversion && frame) {
      frame.remove()
      frame = null
    }
    if (!frame) {
      frame = document.createElement("iframe")
      frame.id = id
      frame.hidden = true
      frame.title = "Alook event analytics"
      frame.setAttribute("sandbox", "allow-scripts allow-same-origin")
      frame.referrerPolicy = "no-referrer"
      frame.src = signupConversion ? "/analytics-events.html#signup" : "/analytics-events.html"
      const created = frame
      frame.addEventListener("load", () => { created.dataset.ready = "true" }, { once: true })
      document.body.appendChild(frame)
    }
    return frame
  } catch { return null }
}

function sendFromAnalyticsFrame(
  signupConversion: boolean,
  dispatch: (target: EventFrameWindow | null) => void,
  assertCurrent?: () => void,
): void {
  const frame = prepareProductAnalytics(signupConversion)
  if (!frame) return
  const send = () => {
    if (readAnalyticsConsent() === "denied") { clearLandingAttribution(); frame.remove(); return }
    try {
      assertCurrent?.()
      if (!frame.isConnected || !allowsProductAnalyticsPlatform(signupConversion)) return
      dispatch(frame.contentWindow as EventFrameWindow | null)
    } catch {}
  }
  if (frame.dataset.ready === "true") send()
  else frame.addEventListener("load", send, { once: true })
}

export async function captureProductAnalytics(
  input: ProductAnalyticsInput,
  assertCurrent?: () => void,
  options?: { googleAdsEnabled?: boolean },
): Promise<void> {
  try {
    if (typeof window === "undefined" || window.location.origin !== ANALYTICS_ORIGIN || !allowsProductAnalyticsPlatform() || readAnalyticsConsent() === "denied") return
    assertCurrent?.()
    if (!PRODUCT_ANALYTICS_EVENTS.some(event => event === input.event)) return
    const params: Record<string, unknown> = {}
    if (input.event === "pricing_cta_click" || input.event === "begin_checkout") {
      const safe = input.event === "pricing_cta_click" ? pricingCtaParams(input) : checkoutParams(input)
      if (!safe) return
      Object.assign(params, safe)
    }
    if (input.event === "runtime_connected") Object.assign(params, { surface: "community", connection_type: "local_daemon" })
    if (input.event === "first_agent_reply_persisted") {
      if (!["dm", "channel", "thread"].includes(input.conversationType)) return
      Object.assign(params, { surface: "community", conversation_type: input.conversationType })
    }
    if (input.event === "community_onboarding_stage_completed" || input.event === "community_onboarding_skipped") {
      if (!ONBOARDING_ANALYTICS_STAGES.some(stage => stage === input.stage)) return
      params.stage = input.stage
    }
    if (
      input.event === "community_onboarding_stage_completed"
      || input.event === "community_onboarding_skipped"
      || input.event === "community_onboarding_completed"
      || input.event === "onboarding_enter_clicked"
      || input.event === "onboarding_first_message"
    ) {
      if (input.setupMode && ONBOARDING_SETUP_MODES.some(mode => mode === input.setupMode)) params.setup_mode = input.setupMode
      if (input.harness && ONBOARDING_HARNESS_IDS.some(id => id === input.harness)) params.harness = input.harness
    }
    if (input.event === "landing_cta_clicked") {
      if (!LANDING_CTA_NAMES.some(name => name === input.ctaName)) return
      params.cta_name = input.ctaName
      if (input.sourcePath && isPublicAnalyticsPath(input.sourcePath)) params.source_path = input.sourcePath
    }
    if (input.event === "blog_newsletter_subscribed") {
      if (!BLOG_NEWSLETTER_PLACEMENTS.some(placement => placement === input.placement)) return
      params.placement = input.placement
      if (input.sourcePath && isPublicAnalyticsPath(input.sourcePath)) params.source_path = input.sourcePath
    }
    if ((input.event === "sign_up" || input.event === "sign_in_success" || input.event === "sign_in_failed") && ["email", "email_otp", "github", "google", "apple", "development_password"].includes(input.method)) params.method = input.method
    if (input.event === "sign_in_failed" && ["send_code", "verify_code", "social_start", "provider_callback"].includes(input.failureStage)) params.failure_stage = input.failureStage
    if (input.event === "sign_in_failed") Object.assign(params, authFailureParams(input.error))
    if (input.event === "sign_up" && (options?.googleAdsEnabled ?? GOOGLE_ADS_TRACKING_ENABLED)) {
      sendFromAnalyticsFrame(true, frame => frame?.sendSignupConversion?.(GOOGLE_ADS_SIGNUP_DESTINATION), assertCurrent)
    }
    if (isPublicAnalyticsPath(window.location.pathname)) {
      googleCommand("event", input.event, { ...params, send_to: "G-STBCL8F4ZY" })
      return
    }
    sendFromAnalyticsFrame(false, frame => frame?.sendProductEvent?.({ event: input.event, params }), assertCurrent)
  } catch {}
}

function normalizeOnboardingContext(context?: OnboardingAnalyticsContext): OnboardingAnalyticsContext {
  const setupMode = context?.setupMode && ONBOARDING_SETUP_MODES.some(mode => mode === context.setupMode)
    ? context.setupMode as OnboardingSetupMode
    : undefined
  const harness = context?.harness && ONBOARDING_HARNESS_IDS.some(id => id === context.harness)
    ? context.harness
    : undefined
  return {
    ...(setupMode ? { setupMode } : {}),
    ...(harness ? { harness } : {}),
  }
}

export function beginOnboardingAnalytics(
  userId: string,
  scopeId: string,
  assertCurrent?: () => void,
  context?: OnboardingAnalyticsContext,
) {
  const safeContext = normalizeOnboardingContext(context)
  try {
    assertCurrent?.()
    sessionStorage.setItem(onboardingKey, JSON.stringify({ userId, scopeId, ...safeContext }))
  } catch {}
  void captureProductAnalytics({ event: "onboarding_enter_clicked", serverId: scopeId, ...safeContext }, assertCurrent)
}

export function captureOnboardingFirstMessage(userId: string, scopeId: string, assertCurrent?: () => void) {
  try {
    assertCurrent?.()
    const raw = sessionStorage.getItem(onboardingKey)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    const matched = Array.isArray(parsed)
      ? parsed.length === 2 && parsed[0] === userId && parsed[1] === scopeId ? {} : null
      : typeof parsed === "object" && parsed !== null
        && (parsed as { userId?: unknown }).userId === userId
        && (parsed as { scopeId?: unknown }).scopeId === scopeId
        ? normalizeOnboardingContext(parsed as OnboardingAnalyticsContext)
        : null
    if (!matched) return
    sessionStorage.removeItem(onboardingKey)
    void captureProductAnalytics({ event: "onboarding_first_message", ...matched }, assertCurrent)
  } catch {}
}
