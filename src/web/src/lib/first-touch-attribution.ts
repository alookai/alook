import {
  FIRST_TOUCH_COOKIE,
  extractExternalReferrerHost,
  extractRawCookieValue,
  formatFirstTouchClearSetCookie,
  formatFirstTouchSetCookie,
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

function writeFirstTouchCookie(setCookieValue: string): void {
  try {
    if (typeof document !== "undefined") document.cookie = setCookieValue
  } catch {}
}

export function clearFirstTouchAttribution(): void {
  try { safeStorage()?.removeItem(FIRST_TOUCH_ATTRIBUTION_KEY) } catch {}
  try {
    if (typeof document === "undefined") return
    if (extractRawCookieValue(document.cookie ?? "", FIRST_TOUCH_COOKIE) === null) return
    document.cookie = formatFirstTouchClearSetCookie(isSecureCookieContext())
  } catch {}
}

export function readFirstTouchAttribution(): FirstTouchRecord | null {
  const raw = safeStorage()?.getItem(FIRST_TOUCH_ATTRIBUTION_KEY)
  if (!raw) return null
  const parsed = parseFirstTouchRecord(raw)
  if (parsed) return parsed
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
  try { storage.setItem(FIRST_TOUCH_ATTRIBUTION_KEY, JSON.stringify(record)) } catch {}
  const cookie = formatFirstTouchSetCookie(record, isSecureCookieContext(input.origin))
  if (cookie) writeFirstTouchCookie(cookie)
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
