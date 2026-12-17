import { COMMUNITY_BOT_EMAIL_DOMAIN } from "@alook/shared"
import disposableEmailDomains from "./disposable-email-domains.json"

/**
 * Layer 1 static disposable-email blocklist.
 *
 * Source: https://github.com/disposable-email-domains/disposable-email-domains
 * File: disposable_email_blocklist.conf (11,752 curated domains, sorted ASCII JSON array)
 * Pinned commit: c08bf2d289b45ef756e28f47f25d0b4ebc0dffe4
 * License: CC0 1.0 Universal (Public Domain Dedication)
 */

const MAX_EMAIL_LENGTH = 254
const ASCII_DOMAIN_PATTERN = /^[A-Za-z0-9.-]+$/
const DOMAIN_LABEL_PATTERN = /^[a-z0-9-]+$/
const FORBIDDEN_DOMAIN_CHARS = /[\s/\\?#:@[\]]/u

export const API_AUTH_ERROR_CODES = {
  DISPOSABLE_EMAIL_NOT_ALLOWED: "DISPOSABLE_EMAIL_NOT_ALLOWED",
  INVALID_EMAIL_DOMAIN: "INVALID_EMAIL_DOMAIN",
  ACCOUNT_DELETED: "ACCOUNT_DELETED",
  INVALID_EMAIL: "INVALID_EMAIL",
  RATE_LIMIT_EXCEEDED: "RATE_LIMIT_EXCEEDED",
} as const

export const API_AUTH_ERROR_MESSAGES = {
  DISPOSABLE_EMAIL_NOT_ALLOWED:
    "Disposable email addresses are not allowed. Please use a permanent email address.",
  INVALID_EMAIL_DOMAIN:
    "This email domain cannot receive emails. Please check the address or use another email.",
  ACCOUNT_DELETED: "This account has been deleted and cannot sign in.",
  INVALID_EMAIL: "Invalid email",
} as const

export const ALLOWLISTED_TLDS: ReadonlySet<string> = new Set([
  "test",
  "invalid",
  "example",
  "localhost",
  "local",
])

export const ALLOWLISTED_DOMAINS: ReadonlySet<string> = new Set([
  "example.com",
  "example.net",
  "example.org",
  "alook.ai",
  "privaterelay.appleid.com",
  "duck.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "icloud.com",
  "simplelogin.co",
  "simplelogin.com",
  "anonaddy.com",
  "addy.io",
  "fastmail.com",
  "tuta.com",
  "tutanota.com",
])

const PLUS_TAG_RATE_LIMIT_PROVIDERS: ReadonlySet<string> = new Set([
  "outlook.com",
  "hotmail.com",
  "live.com",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
  "icloud.com",
])

const EXTRA_ALLOWLIST_DOMAINS: ReadonlySet<string> = new Set()
const EXTRA_DENYLIST_DOMAINS: ReadonlySet<string> = new Set()

export interface ApiDisposableEmailOptions {
  allowEmails?: ReadonlySet<string>
}

let cachedBlocklistSet: ReadonlySet<string> | null = null

export function getDisposableDomainSet(): ReadonlySet<string> {
  if (cachedBlocklistSet) return cachedBlocklistSet
  const set = new Set<string>(disposableEmailDomains)
  for (const extra of EXTRA_DENYLIST_DOMAINS) {
    set.add(extra)
  }
  cachedBlocklistSet = set
  return set
}

export function normalizeEmailDomain(rawDomain: string): string | null {
  const trimmed = rawDomain.trim()
  if (!trimmed || FORBIDDEN_DOMAIN_CHARS.test(trimmed)) return null

  let host: string
  if (ASCII_DOMAIN_PATTERN.test(trimmed)) {
    host = trimmed.toLowerCase()
  } else {
    try {
      host = new URL(`http://${trimmed}`).hostname.toLowerCase()
    } catch {
      return null
    }
  }

  const stripped = host.replace(/\.+$/u, "")
  if (!stripped || stripped.startsWith(".") || stripped.includes("..")) return null

  const labels = stripped.split(".")
  if (labels.length < 2) return null
  for (const label of labels) {
    if (!label || !DOMAIN_LABEL_PATTERN.test(label)) return null
  }
  return stripped
}

export function extractNormalizedEmailDomain(rawEmail: string): string | null {
  const trimmed = rawEmail.trim()
  if (!trimmed || trimmed.length > MAX_EMAIL_LENGTH || /\s/u.test(trimmed)) return null

  const atIndex = trimmed.indexOf("@")
  if (atIndex <= 0 || atIndex !== trimmed.lastIndexOf("@") || atIndex === trimmed.length - 1) {
    return null
  }
  return normalizeEmailDomain(trimmed.slice(atIndex + 1))
}

export function matchesDomainSet(
  normalizedDomain: string,
  domainSet: ReadonlySet<string>,
): boolean {
  const labels = normalizedDomain.split(".")
  for (let i = 0; i <= labels.length - 2; i += 1) {
    const suffix = i === 0 ? normalizedDomain : labels.slice(i).join(".")
    if (domainSet.has(suffix)) return true
  }
  return false
}

export function isReservedBotEmailDomain(rawEmail: string): boolean {
  const domain = extractNormalizedEmailDomain(rawEmail)
  if (!domain) return false
  return (
    domain === COMMUNITY_BOT_EMAIL_DOMAIN
    || domain.endsWith(`.${COMMUNITY_BOT_EMAIL_DOMAIN}`)
  )
}

export function isAllowlistedEmailDomain(normalizedDomain: string): boolean {
  const labels = normalizedDomain.split(".")
  const tld = labels[labels.length - 1]
  if (tld && ALLOWLISTED_TLDS.has(tld)) return true
  if (matchesDomainSet(normalizedDomain, ALLOWLISTED_DOMAINS)) return true
  if (EXTRA_ALLOWLIST_DOMAINS.size > 0 && matchesDomainSet(normalizedDomain, EXTRA_ALLOWLIST_DOMAINS)) {
    return true
  }
  return false
}

export function isDisposableEmail(
  rawEmail: string,
  options?: ApiDisposableEmailOptions,
): boolean {
  const normalizedEmail = rawEmail.trim().toLowerCase()
  if (options?.allowEmails?.has(normalizedEmail)) return false

  const domain = extractNormalizedEmailDomain(rawEmail)
  if (!domain) return false
  if (isAllowlistedEmailDomain(domain)) return false
  return matchesDomainSet(domain, getDisposableDomainSet())
}

export function canonicalizeEmailForRateLimit(email: string): string {
  const trimmed = email.trim().toLowerCase()
  const at = trimmed.indexOf("@")
  if (at <= 0 || at !== trimmed.lastIndexOf("@")) return trimmed

  let local = trimmed.slice(0, at)
  let domain = trimmed.slice(at + 1).replace(/\.+$/u, "")
  if (!domain) return trimmed

  if (domain === "gmail.com" || domain === "googlemail.com") {
    domain = "gmail.com"
    const plus = local.indexOf("+")
    if (plus !== -1) local = local.slice(0, plus)
    local = local.replaceAll(".", "")
  } else if (PLUS_TAG_RATE_LIMIT_PROVIDERS.has(domain)) {
    const plus = local.indexOf("+")
    if (plus !== -1) local = local.slice(0, plus)
  }

  return `${local}@${domain}`
}
