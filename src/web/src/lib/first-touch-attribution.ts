import {
  extractExternalReferrerHost,
  firstTouchCookieName,
  formatFirstTouchClearSetCookie,
  formatFirstTouchSetCookie,
  hasCookieName,
  normalizePublicLandingPage,
  parseFirstTouchRecord,
  sanitizeUtmValue,
  type FirstTouchRecord,
} from "@alook/shared/attribution-validation"
import { postFirstHumanMessage, postSignupAttribution } from "./alook-sdk-keepalive"

export const FIRST_TOUCH_ATTRIBUTION_KEY = "alook:first-touch-v1"
export type { FirstTouchRecord }

function safeStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage } catch { return null }
}

function isSecureCookieContext(origin?: string): boolean {
  try {
    const protocol = typeof window !== "undefined" ? window.location?.protocol : undefined
    if (protocol) return protocol === "https:"
  } catch {}
  return typeof origin === "string" && origin.startsWith("https://")
}

export function clearFirstTouchAttribution(): void {
  try { safeStorage()?.removeItem(FIRST_TOUCH_ATTRIBUTION_KEY) } catch {}
  try {
    if (typeof document === "undefined") return
    const secure = isSecureCookieContext()
    if (!hasCookieName(document.cookie ?? "", firstTouchCookieName(secure))) return
    document.cookie = formatFirstTouchClearSetCookie(secure)
  } catch {}
}

function readStoredFirstTouch(): { record: FirstTouchRecord; cookieMirrored: boolean } | null {
  const raw = safeStorage()?.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)
  if (!raw) return null
  const record = parseFirstTouchRecord(raw)
  if (!record) {
    clearFirstTouchAttribution()
    return null
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>
  return {
    record,
    cookieMirrored: Object.hasOwn(parsed, "cookieMirrored") && parsed.cookieMirrored === true,
  }
}

export function readFirstTouchAttribution(): FirstTouchRecord | null {
  return readStoredFirstTouch()?.record ?? null
}

export function recordFirstTouchAttribution(input: {
  pathname: string; isPublicPath: boolean; searchParams?: URLSearchParams
  referrer: string; origin: string; consentDenied?: boolean; isNative?: boolean
}): void {
  if (input.consentDenied || input.isNative) { clearFirstTouchAttribution(); return }
  const storage = safeStorage()
  if (!storage) return
  const isInvite = input.pathname === "/c/invite" || input.pathname.startsWith("/c/invite/")
  const existing = readStoredFirstTouch()
  if (existing) {
    if (
      existing.cookieMirrored
      || (!input.isPublicPath && !isInvite && input.pathname !== "/sign-in")
    ) {
      return
    }
    if (typeof document === "undefined") return
    const secure = isSecureCookieContext(input.origin)
    try {
      storage.setItem(
        FIRST_TOUCH_ATTRIBUTION_KEY,
        JSON.stringify({ ...existing.record, cookieMirrored: true }),
      )
      if (hasCookieName(document.cookie ?? "", firstTouchCookieName(secure))) return
      const cookie = formatFirstTouchSetCookie(existing.record, secure)
      if (cookie) document.cookie = cookie
    } catch {}
    return
  }
  const landing = isInvite
    ? "/c/invite"
    : input.isPublicPath ? normalizePublicLandingPage(input.pathname) : null
  if (!landing) return
  const record: FirstTouchRecord = {
    firstLandingPage: landing,
    firstReferrerHost: extractExternalReferrerHost(input.referrer, input.origin),
    utmSource: sanitizeUtmValue(input.searchParams?.get("utm_source")),
    utmMedium: sanitizeUtmValue(input.searchParams?.get("utm_medium")),
    utmCampaign: sanitizeUtmValue(input.searchParams?.get("utm_campaign")),
    utmContent: sanitizeUtmValue(input.searchParams?.get("utm_content")),
    utmTerm: sanitizeUtmValue(input.searchParams?.get("utm_term")),
    firstTouchAt: new Date().toISOString(),
  }
  let mirrored = false
  try {
    const cookie = formatFirstTouchSetCookie(record, isSecureCookieContext(input.origin))
    if (cookie && typeof document !== "undefined") {
      document.cookie = cookie
      mirrored = true
    }
  } catch {}
  try {
    storage.setItem(
      FIRST_TOUCH_ATTRIBUTION_KEY,
      JSON.stringify(mirrored ? { ...record, cookieMirrored: true } : record),
    )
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
  const res = await postSignupAttribution({
    entrySource: input.nativeClient ?? input.entrySource,
    clientType: input.nativeClient ?? "web",
    signupMethod,
    ...(firstTouch ?? {}),
  })
  if (res && (res.ok || (res.status >= 400 && res.status < 500))) clearFirstTouchAttribution()
}

export async function syncFirstHumanMessage(conversationType: "dm" | "channel" | "thread"): Promise<void> {
  await postFirstHumanMessage({ conversationType })
}
