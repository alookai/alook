"use client"

import { isTauri } from "@alook/shared/mode"
import { GOOGLE_ADS_SIGNUP_FRAME_ID, clearLandingAttribution, googleCommand, isPublicAnalyticsPath, readAnalyticsConsent } from "@/lib/analytics-consent"
import { syncFirstHumanMessage } from "@/lib/first-touch-attribution"
import {
  LANDING_CTA_NAMES, BLOG_NEWSLETTER_PLACEMENTS, ONBOARDING_ANALYTICS_STAGES, ONBOARDING_SETUP_MODES, ONBOARDING_HARNESS_IDS,
  AUTH_ENTRY_SOURCES, DESKTOP_DOWNLOAD_SURFACES, DESKTOP_DOWNLOAD_PLATFORMS, DESKTOP_DOWNLOAD_DELIVERIES,
  WEB_DESKTOP_PROMPT_ACTIONS, WEB_DESKTOP_PROMPT_VARIANTS, FIRST_HUMAN_MESSAGE_CONVERSATION_TYPES,
  PRODUCT_ANALYTICS_EVENTS, ANALYTICS_ORIGIN, GOOGLE_ADS_SIGNUP_DESTINATION, GOOGLE_ADS_TRACKING_ENABLED,
  pricingCtaParams, checkoutParams,
  type AuthEntrySource, type BlogNewsletterPlacement, type DesktopDownloadDelivery, type DesktopDownloadPlatform,
  type DesktopDownloadSurface, type FirstHumanMessageConversationType, type OnboardingAnalyticsContext,
  type PricingCtaFields, type CheckoutFields,
  type WebDesktopPromptAction, type WebDesktopPromptVariant,
} from "@/lib/product-analytics-contract"
import { authFailureParams } from "@/lib/auth-failure"

export type ProductAnalyticsInput =
  | { event: "landing_cta_clicked"; ctaName: string; sourcePath?: string }
  | { event: "desktop_download_clicked"; surface: DesktopDownloadSurface; platform: DesktopDownloadPlatform; delivery: DesktopDownloadDelivery }
  | { event: "web_desktop_prompt_action"; action: WebDesktopPromptAction; variant: WebDesktopPromptVariant; platform?: DesktopDownloadPlatform }
  | { event: "blog_newsletter_subscribed"; placement: BlogNewsletterPlacement; sourcePath?: string }
  | { event: "login_page_view"; entrySource?: AuthEntrySource }
  | { event: "sign_up" | "sign_in_success"; method: string; entrySource?: AuthEntrySource; durationMs?: number }
  | { event: "sign_in_failed"; method: string; failureStage: "send_code" | "verify_code" | "social_start" | "provider_callback"; error: unknown; entrySource?: AuthEntrySource; durationMs?: number }
  | ({ event: "onboarding_enter_clicked"; serverId: string } & OnboardingAnalyticsContext)
  | ({ event: "onboarding_first_message" } & OnboardingAnalyticsContext)
  | { event: "first_human_message"; conversationType: FirstHumanMessageConversationType; entrySource?: AuthEntrySource }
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
const firstHumanMessageKey = "alook:first-human-message-pending"
const firstHumanMessageTtlMs = 30 * 24 * 60 * 60 * 1000
const authSignInStartKey = "alook:wae-auth-start"

export function markAuthSignInStart(): void {
  try { if (typeof window !== "undefined") window.sessionStorage.setItem(authSignInStartKey, String(Date.now())) } catch {}
}

function consumeAuthSignInDurationMs(explicit?: number): number | undefined {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) return explicit
  try {
    const raw = typeof window !== "undefined" ? window.sessionStorage.getItem(authSignInStartKey) : null
    if (raw) window.sessionStorage.removeItem(authSignInStartKey)
    const elapsed = raw ? Date.now() - Number(raw) : -1
    return Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 600_000 ? elapsed : undefined
  } catch { return undefined }
}

function isAllowed<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value)
}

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

function waePathSurface(path?: string): string {
  const raw = (path ?? window.location.pathname).replace(/^\/+|\/+$/g, "")
  if (!raw) return "home"
  const seg = raw.split("/")[0]!.toLowerCase().replace(/[^a-z0-9_.-]/g, "_").slice(0, 48)
  return !seg || /^\d+$/.test(seg) ? "page" : seg
}

function emitWae(event: Parameters<typeof import("@/lib/analytics-foundation").trackAnalyticsEvent>[0]): void {
  if (event.kind !== "operation" && readAnalyticsConsent() === "denied") return
  void import("@/lib/analytics-foundation").then(({ trackAnalyticsEvent }) => trackAnalyticsEvent(event)).catch(() => {})
}

function mirrorProductEventToWae(input: ProductAnalyticsInput): void {
  switch (input.event) {
    case "landing_cta_clicked":
      emitWae({ kind: "interaction", name: "cta.click", surface: waePathSurface(input.sourcePath), target: input.ctaName }); return
    case "desktop_download_clicked":
      emitWae({ kind: "interaction", name: "download.click", surface: input.surface, target: `${input.platform}_${input.delivery}` }); return
    case "web_desktop_prompt_action":
      emitWae({ kind: "interaction", name: "prompt.action", surface: input.variant, target: input.action }); return
    case "pricing_cta_click": {
      const safe = pricingCtaParams(input)
      if (safe) emitWae({ kind: "interaction", name: "cta.click", surface: safe.entry_point, target: safe.cta_id })
      return
    }
    case "invitation_link_visit":
      emitWae({ kind: "interaction", name: "invite.visit", surface: "invite" }); return
    case "sign_up":
    case "sign_in_success":
      emitWae({ kind: "operation", name: "auth.sign_in", surface: input.method.toLowerCase(), target: input.event, outcome: "ok", entrySource: input.entrySource, durationMs: consumeAuthSignInDurationMs(input.durationMs) }); return
    case "sign_in_failed":
      emitWae({ kind: "operation", name: "auth.sign_in", surface: input.method.toLowerCase(), target: input.failureStage, outcome: "error", errorCode: authFailureParams(input.error).error_code.toLowerCase(), entrySource: input.entrySource, durationMs: consumeAuthSignInDurationMs(input.durationMs) }); return
  }
}

export async function captureProductAnalytics(
  input: ProductAnalyticsInput,
  assertCurrent?: () => void,
  options?: { googleAdsEnabled?: boolean },
): Promise<void> {
  try {
    if (typeof window === "undefined") return
    assertCurrent?.()
    mirrorProductEventToWae(input)
    if (window.location.origin !== ANALYTICS_ORIGIN || !allowsProductAnalyticsPlatform() || readAnalyticsConsent() === "denied") return
    if (!isAllowed(PRODUCT_ANALYTICS_EVENTS, input.event)) return
    const params: Record<string, unknown> = { client_type: isTauri() ? "desktop" : "web" }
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
      if (!isAllowed(ONBOARDING_ANALYTICS_STAGES, input.stage)) return
      params.stage = input.stage
    }
    if (
      input.event === "community_onboarding_stage_completed"
      || input.event === "community_onboarding_skipped"
      || input.event === "community_onboarding_completed"
      || input.event === "onboarding_enter_clicked"
      || input.event === "onboarding_first_message"
    ) {
      if (isAllowed(ONBOARDING_SETUP_MODES, input.setupMode)) params.setup_mode = input.setupMode
      if (isAllowed(ONBOARDING_HARNESS_IDS, input.harness)) params.harness = input.harness
    }
    if (input.event === "landing_cta_clicked") {
      if (!isAllowed(LANDING_CTA_NAMES, input.ctaName)) return
      params.cta_name = input.ctaName
      if (input.sourcePath && isPublicAnalyticsPath(input.sourcePath)) params.source_path = input.sourcePath
    }
    if (input.event === "desktop_download_clicked") {
      if (
        !isAllowed(DESKTOP_DOWNLOAD_SURFACES, input.surface)
        || !isAllowed(DESKTOP_DOWNLOAD_PLATFORMS, input.platform)
        || !isAllowed(DESKTOP_DOWNLOAD_DELIVERIES, input.delivery)
      ) return
      Object.assign(params, { surface: input.surface, platform: input.platform, delivery: input.delivery })
    }
    if (input.event === "web_desktop_prompt_action") {
      if (!isAllowed(WEB_DESKTOP_PROMPT_ACTIONS, input.action) || !isAllowed(WEB_DESKTOP_PROMPT_VARIANTS, input.variant)) return
      params.action = input.action
      params.variant = input.variant
      if (isAllowed(DESKTOP_DOWNLOAD_PLATFORMS, input.platform)) params.platform = input.platform
    }
    if (input.event === "first_human_message") {
      if (!isAllowed(FIRST_HUMAN_MESSAGE_CONVERSATION_TYPES, input.conversationType)) return
      params.conversation_type = input.conversationType
    }
    if (input.event === "blog_newsletter_subscribed") {
      if (!isAllowed(BLOG_NEWSLETTER_PLACEMENTS, input.placement)) return
      params.placement = input.placement
      if (input.sourcePath && isPublicAnalyticsPath(input.sourcePath)) params.source_path = input.sourcePath
    }
    if (
      (input.event === "login_page_view" || input.event === "sign_up" || input.event === "sign_in_success"
        || input.event === "sign_in_failed" || input.event === "first_human_message")
      && isAllowed(AUTH_ENTRY_SOURCES, input.entrySource)
    ) {
      params.entry_source = input.entrySource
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

type PendingFirstHumanMessage = { accountId: string | null; entrySource?: AuthEntrySource; armedAt: number }

function firstHumanMessageStorage(): Storage | null {
  if (typeof window === "undefined") return null
  try { return window.localStorage } catch { try { return window.sessionStorage } catch { return null } }
}

function readPendingFirstHumanMessage(storage: Storage): PendingFirstHumanMessage | null {
  try {
    const raw = storage.getItem(firstHumanMessageKey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { accountId?: unknown; entrySource?: unknown; armedAt?: unknown } | null
    const accountId = parsed?.accountId
    const armedAt = parsed?.armedAt
    if (
      !parsed || typeof parsed !== "object"
      || (accountId !== null && (typeof accountId !== "string" || !accountId))
      || typeof armedAt !== "number" || !Number.isFinite(armedAt) || Date.now() - armedAt > firstHumanMessageTtlMs
    ) {
      storage.removeItem(firstHumanMessageKey)
      return null
    }
    const entrySource = isAllowed(AUTH_ENTRY_SOURCES, parsed.entrySource) ? parsed.entrySource : undefined
    return { accountId: typeof accountId === "string" ? accountId : null, ...(entrySource ? { entrySource } : {}), armedAt }
  } catch {
    try { storage.removeItem(firstHumanMessageKey) } catch {}
    return null
  }
}

export function armFirstHumanMessageActivation(input: { accountId?: string | null; entrySource?: AuthEntrySource }): void {
  const storage = firstHumanMessageStorage()
  if (!storage) return
  const entrySource = isAllowed(AUTH_ENTRY_SOURCES, input.entrySource) ? input.entrySource : undefined
  const record: PendingFirstHumanMessage = {
    accountId: typeof input.accountId === "string" && input.accountId ? input.accountId : null,
    ...(entrySource ? { entrySource } : {}),
    armedAt: Date.now(),
  }
  try { storage.setItem(firstHumanMessageKey, JSON.stringify(record)) } catch {}
}

export function hydratePendingFirstHumanMessageActivation(input: { accountId: string; entrySource?: string }): void {
  if (!input.accountId) return
  const storage = firstHumanMessageStorage()
  if (!storage) return
  const existing = readPendingFirstHumanMessage(storage)
  if (existing && (existing.accountId === null || existing.accountId === input.accountId)) return
  armFirstHumanMessageActivation({
    accountId: input.accountId,
    ...(isAllowed(AUTH_ENTRY_SOURCES, input.entrySource) ? { entrySource: input.entrySource } : {}),
  })
}

export function bindPendingFirstHumanMessageAccount(accountId: string): void {
  const storage = accountId ? firstHumanMessageStorage() : null
  const pending = storage ? readPendingFirstHumanMessage(storage) : null
  if (!storage || !pending || pending.accountId !== null) return
  try { storage.setItem(firstHumanMessageKey, JSON.stringify({ ...pending, accountId })) } catch {}
}

export function clearUnboundFirstHumanMessageActivation(): void {
  const storage = firstHumanMessageStorage()
  const pending = storage ? readPendingFirstHumanMessage(storage) : null
  if (!storage || !pending || pending.accountId !== null) return
  try { storage.removeItem(firstHumanMessageKey) } catch {}
}

export function captureFirstHumanMessage(
  userId: string | null | undefined,
  conversationType: FirstHumanMessageConversationType,
  assertCurrent?: () => void,
): void {
  if (!userId || !isAllowed(FIRST_HUMAN_MESSAGE_CONVERSATION_TYPES, conversationType)) return
  try {
    assertCurrent?.()
    const storage = firstHumanMessageStorage()
    const pending = storage ? readPendingFirstHumanMessage(storage) : null
    if (!storage || !pending || (pending.accountId !== null && pending.accountId !== userId)) return
    storage.removeItem(firstHumanMessageKey)
    void syncFirstHumanMessage(conversationType)
    void captureProductAnalytics({
      event: "first_human_message",
      conversationType,
      ...(pending.entrySource ? { entrySource: pending.entrySource } : {}),
    }, assertCurrent)
  } catch {}
}
