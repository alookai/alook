import type { MouseEvent } from "react"
import { isTauri } from "@alook/shared/mode"
import {
  clearLandingAttribution,
  isEmbeddedAnalyticsContext,
  isPublicAnalyticsPath,
  readAnalyticsConsent,
} from "./analytics-consent"
import { ANALYTICS_ORIGIN, AUTH_ENTRY_SOURCES, LANDING_CTA_NAMES, type AuthEntrySource } from "./product-analytics-contract"

const key = "alook:landing-sign-in-cta"
const lifetimeMs = 60_000
const authEntrySourceKey = "alook:auth-entry-source"
const authEntrySourceTtlMs = 30 * 60_000
const landingAttributionKey = "alook:landing-attribution"

export function handoffLandingSignInCta(ctaName: string, navigation: string | MouseEvent<HTMLAnchorElement>): boolean {
  if (isEmbeddedAnalyticsContext() || window.location.origin !== ANALYTICS_ORIGIN
    || isTauri() || readAnalyticsConsent() === "denied") return false
  let href: string
  if (typeof navigation === "string") {
    href = navigation
  } else {
    const { currentTarget: link } = navigation
    if (navigation.defaultPrevented || navigation.button !== 0 || navigation.metaKey || navigation.ctrlKey
      || navigation.shiftKey || navigation.altKey || link.hasAttribute("download")
      || (link.target && link.target.toLowerCase() !== "_self")) return false
    href = link.href
  }
  try {
    const target = new URL(href, window.location.href)
    if (target.origin !== ANALYTICS_ORIGIN || target.pathname !== "/sign-in") return false
    window.sessionStorage.setItem(key, JSON.stringify([ctaName, window.location.pathname, Date.now() + lifetimeMs]))
    return true
  } catch {
    return false
  }
}

export function takeLandingSignInCta(): { ctaName: string; sourcePath: string } | null {
  if (window.location.origin !== ANALYTICS_ORIGIN || window.location.pathname !== "/sign-in" || isTauri()) return null
  try {
    const pending = window.sessionStorage.getItem(key)
    if (pending === null) return null
    window.sessionStorage.removeItem(key)
    if (readAnalyticsConsent() === "denied") return null
    const data: unknown = JSON.parse(pending)
    if (!Array.isArray(data)) return null
    const [ctaName, sourcePath, expiresAt] = data
    if (typeof ctaName !== "string" || !LANDING_CTA_NAMES.includes(ctaName)
      || typeof sourcePath !== "string" || !isPublicAnalyticsPath(sourcePath)
      || typeof expiresAt !== "number" || expiresAt <= Date.now()) return null
    return { ctaName, sourcePath }
  } catch {
    return null
  }
}

function isInvitePath(path: string): boolean {
  return path.startsWith("/c/invite/")
}

function readStoredAuthEntrySource(consume = false): AuthEntrySource | null {
  try {
    const storage = window.sessionStorage
    const raw = storage?.getItem(authEntrySourceKey)
    if (!raw) return null
    if (consume) storage.removeItem(authEntrySourceKey)
    const parsed: unknown = readAnalyticsConsent() === "denied" ? null : JSON.parse(raw)
    if (Array.isArray(parsed)) {
      const [source, expiresAt] = parsed
      if (typeof source === "string" && AUTH_ENTRY_SOURCES.some(s => s === source)
        && typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > Date.now()) {
        return source as AuthEntrySource
      }
    }
    if (!consume) storage.removeItem(authEntrySourceKey)
  } catch {}
  return null
}

function clearAuthEntrySource(): void {
  try { window.sessionStorage?.removeItem(authEntrySourceKey) } catch {}
}

function hasSameOriginPublicReferrer(): boolean {
  try {
    if (typeof document !== "undefined" && document.referrer) {
      const ref = new URL(document.referrer)
      return ref.origin === window.location.origin && isPublicAnalyticsPath(ref.pathname)
    }
  } catch {}
  return false
}

function hasLandingAttribution(): boolean {
  try {
    const raw = window.sessionStorage?.getItem(landingAttributionKey)
    if (raw) {
      const { pageLocation, expiresAt } = JSON.parse(raw) as { pageLocation?: unknown; expiresAt?: unknown }
      if (typeof pageLocation === "string" && typeof expiresAt === "number" && expiresAt > Date.now()) {
        const url = new URL(pageLocation)
        return url.origin === window.location.origin && isPublicAnalyticsPath(url.pathname)
      }
    }
  } catch {}
  return false
}

export function resolveSignInEntrySource(input: {
  postLoginUrl: string
  hasLandingCta?: boolean
  resetStored?: boolean
}): AuthEntrySource {
  if (typeof window === "undefined") return "web_direct"
  if (isTauri()) { clearAuthEntrySource(); return "desktop" }
  if (input.resetStored) { clearAuthEntrySource(); clearLandingAttribution() }
  const resolved: AuthEntrySource = isInvitePath(input.postLoginUrl)
    ? "invite"
    : input.hasLandingCta || (!input.resetStored && hasSameOriginPublicReferrer())
      ? "web_landing"
      : (!input.resetStored ? readStoredAuthEntrySource(false) : null)
        ?? (!input.resetStored && hasLandingAttribution() ? "web_landing" : "web_direct")
  try {
    if (readAnalyticsConsent() === "denied") clearAuthEntrySource()
    else window.sessionStorage?.setItem(authEntrySourceKey, JSON.stringify([resolved, Date.now() + authEntrySourceTtlMs]))
  } catch {}
  return resolved
}

export function consumeAuthEntrySource(pathname?: string): AuthEntrySource {
  if (typeof window === "undefined") return "web_direct"
  if (isTauri()) { clearAuthEntrySource(); return "desktop" }
  const stored = readStoredAuthEntrySource(true)
  return isInvitePath(pathname ?? window.location.pathname) ? "invite" : (stored ?? "web_direct")
}
