import { isPublicAnalyticsPath } from "@alook/shared/attribution-validation"
import { isTauri } from "@alook/shared/mode"
import { clearFirstTouchAttribution, recordFirstTouchAttribution } from "./first-touch-attribution"
import { ANALYTICS_ORIGIN, GOOGLE_ADS_TAG_ID, GOOGLE_ADS_TRACKING_ENABLED } from "./product-analytics-contract"

export { isPublicAnalyticsPath }
export const ANALYTICS_CONSENT_COOKIE = "alook_analytics_consent"
const ANALYTICS_CONSENT_VERSION = "v1"
export const ANALYTICS_CONSENT_CHANGE_EVENT = "alook:analytics-consent-change"
export const ANALYTICS_EMBED_CONTEXT_EVENT = "alook:analytics-embed-context-change"
export const GOOGLE_ADS_SIGNUP_FRAME_ID = "alook-ads-signup"
const LANDING_ATTRIBUTION_KEY = "alook:landing-attribution"
const LANDING_ATTRIBUTION_TTL_MS = 30 * 60 * 1000

export type AnalyticsConsentDecision = "granted" | "denied"

const adsScriptId = "alook-google-ads"
const clickKeys = ["gclid", "gbraid", "wbraid", "gad_source"]
const campaignKeys = ["utm_id", "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_source_platform", "utm_creative_format", "utm_marketing_tactic"]

export function isEmbeddedAnalyticsContext(search?: string): boolean {
  if (typeof window === "undefined") return false
  try {
    if (window.self !== window.top) return true
  } catch {
    return true
  }
  const query = search ?? window.location.search
  return query.length > 0 && new URLSearchParams(query).get("embed") === "1"
}

export function isTrackablePublicPath(
  pathname: string | null | undefined,
  search?: string,
): boolean {
  return !!pathname && !isEmbeddedAnalyticsContext(search) && isPublicAnalyticsPath(pathname)
}

export function googleCommand(..._args: unknown[]): void {
  window.dataLayer ??= []
  // eslint-disable-next-line prefer-rest-params -- Google commands use dataLayer.push(arguments).
  window.dataLayer.push(arguments)
}

export function publicAnalyticsReferrer(referrer: string, origin: string): string {
  if (!referrer) return ""
  try {
    const url = new URL(referrer)
    return url.origin !== origin || isPublicAnalyticsPath(url.pathname) ? `${url.origin}${url.pathname}` : ""
  } catch { return "" }
}

export function clearLandingAttribution(): void {
  if (typeof window === "undefined") return
  clearFirstTouchAttribution()
  try {
    window.sessionStorage?.removeItem(LANDING_ATTRIBUTION_KEY)
  } catch {}
}

function hasValidLandingAttribution(storage: Storage): boolean {
  const raw = storage.getItem(LANDING_ATTRIBUTION_KEY)
  if (!raw) return false
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === "object" && parsed !== null) {
      const { pageLocation, pageReferrer, expiresAt } = parsed as {
        pageLocation?: unknown
        pageReferrer?: unknown
        expiresAt?: unknown
      }
      if (typeof pageLocation === "string" && typeof pageReferrer === "string"
        && typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > Date.now()) {
        return true
      }
    }
  } catch {}
  storage.removeItem(LANDING_ATTRIBUTION_KEY)
  return false
}

function recordLandingAttribution(pageLocation: string, pageReferrer: string): void {
  if (typeof window === "undefined" || isTauri() || readAnalyticsConsent() === "denied") {
    clearLandingAttribution()
    return
  }
  try {
    const storage = window.sessionStorage
    if (!storage || hasValidLandingAttribution(storage)) return
    storage.setItem(LANDING_ATTRIBUTION_KEY, JSON.stringify({
      pageLocation,
      pageReferrer,
      expiresAt: Date.now() + LANDING_ATTRIBUTION_TTL_MS,
    }))
  } catch {}
}

export function updateGooglePageFields(href: string): void {
  if (typeof window === "undefined" || typeof document === "undefined") return
  if (isTauri() || readAnalyticsConsent() === "denied") clearLandingAttribution()
  try {
    const location = new URL(href, window.location.origin)
    if (location.origin !== window.location.origin) return
    const embedded = isEmbeddedAnalyticsContext(location.search)
    if (typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event(ANALYTICS_EMBED_CONTEXT_EVENT))
    }
    if (embedded) return
    const isPublicPath = isPublicAnalyticsPath(location.pathname)
    recordFirstTouchAttribution({
      pathname: location.pathname,
      isPublicPath,
      searchParams: location.searchParams,
      referrer: document.referrer,
      origin: window.location.origin,
      consentDenied: readAnalyticsConsent() === "denied",
      isNative: isTauri(),
    })
    if (!isPublicPath) {
      if (document.getElementById(adsScriptId)) applyGoogleConsent("denied")
      return
    }
    const safeReferrer = publicAnalyticsReferrer(document.referrer, window.location.origin)
    const pageLocation = new URL(location.pathname, location.origin)
    if (location.origin === ANALYTICS_ORIGIN && readAnalyticsConsent() !== "denied") {
      for (const key of clickKeys) {
        const value = location.searchParams.get(key)
        if (value && /^[a-zA-Z0-9_-]{1,512}$/.test(value)) pageLocation.searchParams.set(key, value)
      }
      for (const key of campaignKeys) {
        const value = location.searchParams.get(key)
        if (value && /^[\p{L}\p{N} _~.+-]{1,128}$/u.test(value)) pageLocation.searchParams.set(key, value)
      }
      recordLandingAttribution(pageLocation.href, safeReferrer)
    }
    googleCommand("set", {
      page_location: pageLocation.href,
      page_referrer: safeReferrer,
    })
  } catch {}
}

export function startGoogleAds(enabled: boolean = GOOGLE_ADS_TRACKING_ENABLED): void {
  if (!enabled || window.location.origin !== ANALYTICS_ORIGIN || !isTrackablePublicPath(window.location.pathname)
    || readAnalyticsConsent() === "denied" || document.getElementById(adsScriptId)) return
  googleCommand("set", "ads_data_redaction", true)
  googleCommand("js", new Date())
  googleCommand("config", GOOGLE_ADS_TAG_ID, {
    groups: "alookAds",
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
  })
  const script = document.createElement("script")
  script.id = adsScriptId
  script.async = true
  script.referrerPolicy = "no-referrer"
  script.src = `https://www.googletagmanager.com/gtag/js?id=${GOOGLE_ADS_TAG_ID}`
  document.head.appendChild(script)
}

export function bootstrapGoogleAnalytics(): void {
  if (typeof window === "undefined") return
  if (isTauri() || readAnalyticsConsent() === "denied") clearLandingAttribution()
  Object.defineProperty(window, "ga-disable-G-STBCL8F4ZY", {
    configurable: true,
    get: () => window.location.origin !== ANALYTICS_ORIGIN || !isTrackablePublicPath(window.location.pathname),
  })
  const embedded = isEmbeddedAnalyticsContext()
  const decision = !embedded && window.location.origin === ANALYTICS_ORIGIN
    && isPublicAnalyticsPath(window.location.pathname)
    ? readAnalyticsConsent() ?? "granted"
    : "denied"
  applyGoogleConsent(decision, "default", decision)
  if (!embedded) updateGooglePageFields(window.location.href)
}

export function analyticsConsentCookieValue(decision: AnalyticsConsentDecision): string {
  return `${ANALYTICS_CONSENT_VERSION}.${decision}`
}

export function parseAnalyticsConsentCookie(value: string | null | undefined): AnalyticsConsentDecision | null {
  if (value === analyticsConsentCookieValue("granted")) return "granted"
  if (value === analyticsConsentCookieValue("denied")) return "denied"
  return null
}

export function readAnalyticsConsent(cookieHeader?: string): AnalyticsConsentDecision | null {
  const source = cookieHeader ?? (typeof document === "undefined" ? "" : document.cookie ?? "")
  let value: string | null = null
  for (const part of source.split(";")) {
    const separator = part.indexOf("=")
    if (separator < 0) continue
    const name = part.slice(0, separator).trim()
    if (name !== ANALYTICS_CONSENT_COOKIE) continue
    try {
      value = decodeURIComponent(part.slice(separator + 1).trim())
    } catch {
      return null
    }
  }
  return parseAnalyticsConsentCookie(value)
}

export function hasAnalyticsConsent(cookieHeader?: string): boolean {
  return readAnalyticsConsent(cookieHeader) === "granted"
}

export function applyGoogleConsent(
  decision: AnalyticsConsentDecision,
  mode: "default" | "update" = "update",
  adsDecision: AnalyticsConsentDecision = "denied",
): void {
  if (typeof window === "undefined") return
  googleCommand("consent", mode, {
    analytics_storage: decision,
    ad_storage: adsDecision,
    ad_user_data: adsDecision,
    ad_personalization: "denied",
  })
}

let pendingConsentSave = Promise.resolve()

export function persistAnalyticsConsent(decision: AnalyticsConsentDecision): Promise<void> {
  const save = pendingConsentSave.then(async () => {
    const response = await fetch("/api/privacy/analytics-consent", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision }),
    })
    const body = await response.json().catch(() => null) as { decision?: unknown } | null
    if (!response.ok || body?.decision !== decision) throw new Error("analytics consent was not saved")
  })
  pendingConsentSave = save.catch(() => {})
  return save
}

export function announceAnalyticsConsent(decision: AnalyticsConsentDecision): void {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent<AnalyticsConsentDecision>(
    ANALYTICS_CONSENT_CHANGE_EVENT,
    { detail: decision },
  ))
}
