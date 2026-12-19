export const FIRST_TOUCH_ATTRIBUTION_KEY = "alook:first-touch-v1"
const FIRST_TOUCH_TTL_MS = 90 * 24 * 60 * 60 * 1000
const UTM_RE = /^[\p{L}\p{N} _~.+-]{1,128}$/u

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

const cleanUtm = (params: URLSearchParams | undefined, key: string): string | null => {
  const value = params?.get(key)?.trim()
  return value && UTM_RE.test(value) ? value : null
}

function externalReferrerHost(referrer: string, origin: string): string | null {
  if (!referrer) return null
  try {
    const url = new URL(referrer)
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin === origin) return null
    const host = url.hostname.toLowerCase()
    return host.length > 0 && host.length <= 255 ? host : null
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
    if (p && typeof p.firstLandingPage === "string" && p.firstLandingPage.startsWith("/")
      && p.firstLandingPage.length <= 256 && Number.isFinite(ts) && Date.now() - ts <= FIRST_TOUCH_TTL_MS) {
      const str = (v: unknown) => typeof v === "string" ? v : null
      return {
        firstLandingPage: p.firstLandingPage, firstReferrerHost: str(p.firstReferrerHost),
        utmSource: str(p.utmSource), utmMedium: str(p.utmMedium), utmCampaign: str(p.utmCampaign),
        utmContent: str(p.utmContent), utmTerm: str(p.utmTerm), firstTouchAt: p.firstTouchAt!,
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
  const landing = input.pathname.startsWith("/c/invite/")
    ? "/c/invite"
    : input.isPublicPath ? (input.pathname.length > 1 ? input.pathname.replace(/\/+$/, "") : input.pathname) : null
  if (!landing || landing.length > 256 || landing.includes("?") || landing.includes("#")) return
  try {
    storage.setItem(FIRST_TOUCH_ATTRIBUTION_KEY, JSON.stringify({
      firstLandingPage: landing,
      firstReferrerHost: externalReferrerHost(input.referrer, input.origin),
      utmSource: cleanUtm(input.searchParams, "utm_source"),
      utmMedium: cleanUtm(input.searchParams, "utm_medium"),
      utmCampaign: cleanUtm(input.searchParams, "utm_campaign"),
      utmContent: cleanUtm(input.searchParams, "utm_content"),
      utmTerm: cleanUtm(input.searchParams, "utm_term"),
      firstTouchAt: new Date().toISOString(),
    } satisfies FirstTouchRecord))
  } catch {}
}

export async function syncSignupAttribution(input: {
  entrySource: "web_landing" | "invite" | "desktop" | "web_direct"
  signupMethod?: string; consentDenied?: boolean; isNative?: boolean
}): Promise<void> {
  if (typeof window === "undefined" || typeof fetch !== "function") return
  const firstTouch = input.consentDenied || input.isNative ? (clearFirstTouchAttribution(), null) : readFirstTouchAttribution()
  const raw = input.signupMethod
  const signupMethod = raw === "email" || raw === "email_otp" || raw === "development_password"
    ? "email" : raw === "google" || raw === "github" || raw === "apple" ? raw : "unknown"
  try {
    const res = await fetch("/api/community/analytics/attribution", {
      method: "POST", credentials: "same-origin", keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entrySource: input.isNative ? "desktop" : input.entrySource,
        clientType: input.isNative ? "desktop" : "web",
        signupMethod,
        ...(firstTouch ?? {}),
      }),
    })
    if (res.ok) clearFirstTouchAttribution()
  } catch {}
}
