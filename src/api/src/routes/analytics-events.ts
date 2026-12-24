import { readBoundedJsonRequest } from "@alook/shared"
import {
  ANALYTICS_MAX_BATCH_BYTES,
  ANALYTICS_MAX_BATCH_EVENTS,
  ANALYTICS_PUBLIC_CLIENT_TYPES,
  ANALYTICS_PUBLIC_MAX_VALUE,
  isPrivacyOptOutExempt,
  isValidAnonymousActorId,
  parseAnalyticsEvent,
} from "@alook/shared/analytics"
import {
  CLIENT_ERROR_NATIVE_CLIENT_HEADER,
  CLIENT_ERROR_NATIVE_CLIENT_VALUE,
} from "@alook/shared/client-errors"
import { Hono } from "hono"
import { writeNormalizedAnalyticsEvent } from "../services/analytics"
import { readAnalyticsConsent } from "../services/misc-domain"
import { checkRateLimit } from "../services/rate-limit"
import { isProductionMode, resolveRateLimitIpKey } from "../services/request-security"
import { isCookieHumanSameOrigin, resolveCachedHumanSessionUserId } from "../services/session-auth"
import type { AppEnv } from "../types"

const PUBLIC_CLIENT_TYPE_SET = new Set<string>(ANALYTICS_PUBLIC_CLIENT_TYPES)
const NATIVE_CLIENT_TYPE_SET = new Set<string>(["desktop", "mobile"])
const NATIVE_PLATFORM_SET = new Set<string>(["macos", "windows", "linux", "ios", "android"])
const BROWSER_METADATA_HEADERS = [
  "Origin",
  "Sec-Fetch-Site",
  "Sec-Fetch-Mode",
  "Sec-Fetch-Dest",
  "Referer",
] as const

function emptyResponse(status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(null, {
    status,
    headers: { "Cache-Control": "no-store, max-age=0", ...extraHeaders },
  })
}

function hasAnyBrowserMetadataHeader(headers: Headers): boolean {
  for (const name of BROWSER_METADATA_HEADERS) {
    if (headers.has(name)) return true
  }
  return false
}

function isJsonContentType(headers: Headers): boolean {
  const raw = headers.get("Content-Type")
  if (!raw) return false
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase()
  return mediaType === "application/json"
}

export const analyticsEventsRoutes = new Hono<AppEnv>().post("/events", async (c) => {
  const { headers } = c.req.raw
  const isNativeClaim =
    headers.get(CLIENT_ERROR_NATIVE_CLIENT_HEADER) === CLIENT_ERROR_NATIVE_CLIENT_VALUE
  let isNativeRequest = false

  if (isNativeClaim) {
    if (
      hasAnyBrowserMetadataHeader(headers)
      || headers.has("Cookie")
      || !isJsonContentType(headers)
    ) {
      return emptyResponse(403)
    }
    isNativeRequest = true
  } else if (
    !isCookieHumanSameOrigin(c.req.raw)
    || headers.get("Sec-Fetch-Site") === "cross-site"
  ) {
    return emptyResponse(403)
  }

  try {
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const limit = await checkRateLimit(c.env, "analytics:ingestIp", ipKey)
    if (!limit.allowed) {
      return emptyResponse(429, { "Retry-After": String(limit.retryAfterSec) })
    }
  } catch {}

  const raw = await readBoundedJsonRequest(c.req.raw, ANALYTICS_MAX_BATCH_BYTES)
  if (!raw.ok) return emptyResponse(raw.reason === "oversized" ? 413 : 400)
  const events =
    raw.value
    && typeof raw.value === "object"
    && !Array.isArray(raw.value)
    && Array.isArray((raw.value as { events?: unknown }).events)
      ? (raw.value as { events: unknown[] }).events
      : null
  if (!events) return emptyResponse(400)

  const authUserId = isNativeRequest
    ? null
    : await resolveCachedHumanSessionUserId(
        c.req.raw,
        c.env.BETTER_AUTH_SECRET,
      ).catch(() => null)
  const consentDenied = !isNativeRequest
    && readAnalyticsConsent(headers.get("cookie") ?? "") === "denied"
  const count = Math.min(events.length, ANALYTICS_MAX_BATCH_EVENTS)

  for (let i = 0; i < count; i += 1) {
    const item = events[i]
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rawItem = item as Record<string, unknown>
    const safeActorId = isNativeRequest
      ? ""
      : authUserId
        ?? (typeof rawItem.actorId === "string" && isValidAnonymousActorId(rawItem.actorId)
          ? rawItem.actorId
          : "")
    const normalized = parseAnalyticsEvent({ ...rawItem, actorId: safeActorId })
    if (!normalized) continue
    if (isNativeRequest) {
      if (
        !isPrivacyOptOutExempt(normalized.kind)
        || !NATIVE_CLIENT_TYPE_SET.has(normalized.clientType)
        || !NATIVE_PLATFORM_SET.has(normalized.platform)
      ) {
        continue
      }
    } else if (!PUBLIC_CLIENT_TYPE_SET.has(normalized.clientType) || normalized.platform === "server") {
      continue
    }
    if (!Number.isInteger(normalized.value) || normalized.value > ANALYTICS_PUBLIC_MAX_VALUE) {
      continue
    }
    if (consentDenied && !isPrivacyOptOutExempt(normalized.kind)) continue
    writeNormalizedAnalyticsEvent(c.env, normalized)
  }

  return emptyResponse(204)
})
