import {
  extractExternalReferrerHost,
  normalizeExternalReferrerHost,
  normalizePublicLandingPage,
  sanitizeUtmValue,
} from "@alook/shared/attribution-validation"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { COMMUNITY_CONTRACT_HEADER } from "@alook/shared/community-contract"

export const FIRST_TOUCH_ATTRIBUTION_KEY = "alook:first-touch-v1"
const FIRST_TOUCH_TTL_MS = 90 * 24 * 60 * 60 * 1000

export type FirstTouchRecord = {
  firstLandingPage: string
  firstReferrerHost: string | null
  utmSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  utmContent: string | null
  utmTerm: string | null
  firstTouchAt: string
}

function safeStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage } catch { return null }
}

async function postFunnelJson(path: string, payload: Record<string, unknown>): Promise<Response | null> {
  if (typeof window === "undefined" || typeof fetch !== "function") return null
  try {
    return await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { "Content-Type": "application/json", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      body: JSON.stringify(payload),
    })
  } catch { return null }
}

export function clearFirstTouchAttribution(): void {
  try { safeStorage()?.removeItem(FIRST_TOUCH_ATTRIBUTION_KEY) } catch {}
}

export function readFirstTouchAttribution(): FirstTouchRecord | null {
  const raw = safeStorage()?.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)
  if (!raw) return null
  try {
    const p = JSON.parse(raw) as Partial<FirstTouchRecord> | null
    const ts = typeof p?.firstTouchAt === "string" ? Date.parse(p.firstTouchAt) : Number.NaN
    const landing = typeof p?.firstLandingPage === "string" ? normalizePublicLandingPage(p.firstLandingPage) : null
    if (p && landing && Number.isFinite(ts) && Date.now() - ts <= FIRST_TOUCH_TTL_MS) {
      const str = (v: unknown) => (typeof v === "string" ? v : null)
      return {
        firstLandingPage: landing,
        firstReferrerHost: normalizeExternalReferrerHost(str(p.firstReferrerHost)),
        utmSource: sanitizeUtmValue(str(p.utmSource)), utmMedium: sanitizeUtmValue(str(p.utmMedium)),
        utmCampaign: sanitizeUtmValue(str(p.utmCampaign)), utmContent: sanitizeUtmValue(str(p.utmContent)),
        utmTerm: sanitizeUtmValue(str(p.utmTerm)), firstTouchAt: p.firstTouchAt!,
      }
    }
  } catch {}
  clearFirstTouchAttribution()
  return null
}

export function recordFirstTouchAttribution(input: {
  pathname: string; isPublicPath: boolean; searchParams?: URLSearchParams
  referrer: string; origin: string; consentDenied?: boolean; isNative?: boolean
}): void {
  if (input.consentDenied || input.isNative) { clearFirstTouchAttribution(); return }
  const storage = safeStorage()
  if (!storage || readFirstTouchAttribution()) return
  const landing = input.pathname === "/c/invite" || input.pathname.startsWith("/c/invite/")
    ? "/c/invite"
    : input.isPublicPath ? normalizePublicLandingPage(input.pathname) : null
  if (!landing) return
  try {
    storage.setItem(FIRST_TOUCH_ATTRIBUTION_KEY, JSON.stringify({
      firstLandingPage: landing,
      firstReferrerHost: extractExternalReferrerHost(input.referrer, input.origin),
      utmSource: sanitizeUtmValue(input.searchParams?.get("utm_source")),
      utmMedium: sanitizeUtmValue(input.searchParams?.get("utm_medium")),
      utmCampaign: sanitizeUtmValue(input.searchParams?.get("utm_campaign")),
      utmContent: sanitizeUtmValue(input.searchParams?.get("utm_content")),
      utmTerm: sanitizeUtmValue(input.searchParams?.get("utm_term")),
      firstTouchAt: new Date().toISOString(),
    } satisfies FirstTouchRecord))
  } catch {}
}

export async function syncSignupAttribution(input: {
  entrySource: "web_landing" | "invite" | "desktop" | "mobile" | "web_direct"
  signupMethod?: string; consentDenied?: boolean; nativeClient?: "desktop" | "mobile" | null
}): Promise<void> {
  const firstTouch = input.consentDenied || input.nativeClient
    ? (clearFirstTouchAttribution(), null)
    : readFirstTouchAttribution()
  const raw = input.signupMethod
  const signupMethod = raw === "email" || raw === "email_otp" || raw === "development_password"
    ? "email" : raw === "google" || raw === "github" || raw === "apple" ? raw : "unknown"
  const res = await postFunnelJson("/api/community/analytics/attribution", {
    entrySource: input.nativeClient ?? input.entrySource,
    clientType: input.nativeClient ?? "web",
    signupMethod,
    ...(firstTouch ?? {}),
  })
  if (res && (res.ok || (res.status >= 400 && res.status < 500))) clearFirstTouchAttribution()
}

export async function syncFirstHumanMessage(conversationType: "dm" | "channel" | "thread" | "workbench"): Promise<void> {
  await postFunnelJson("/api/community/analytics/first-human-message", { conversationType })
}
