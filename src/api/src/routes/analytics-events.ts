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
import { Hono } from "hono"
import { writeNormalizedAnalyticsEvent } from "../services/analytics"
import { readAnalyticsConsent } from "../services/misc-domain"
import { checkRateLimit } from "../services/rate-limit"
import {
  classifyTelemetryIngestRequest,
  emptyNoStoreResponse,
  isProductionMode,
  resolveRateLimitIpKey,
} from "../services/request-security"
import { resolveCachedHumanSessionUserId } from "../services/session-auth"
import type { AppEnv } from "../types"

const PUBLIC_CLIENT_TYPE_SET = new Set<string>(ANALYTICS_PUBLIC_CLIENT_TYPES)
const NATIVE_CLIENT_TYPE_SET = new Set<string>(["desktop", "mobile", "daemon"])
const NATIVE_PLATFORM_SET = new Set<string>(["macos", "windows", "linux", "ios", "android"])

export const analyticsEventsRoutes = new Hono<AppEnv>().post("/events", async (c) => {
  const originKind = classifyTelemetryIngestRequest(c.req.raw)
  if (originKind === "rejected") return emptyNoStoreResponse(403)
  const isNativeRequest = originKind === "native"

  try {
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const limit = await checkRateLimit(c.env, "analytics:ingestIp", ipKey)
    if (!limit.allowed) {
      return emptyNoStoreResponse(429, { "Retry-After": String(limit.retryAfterSec) })
    }
  } catch {}

  const raw = await readBoundedJsonRequest(c.req.raw, ANALYTICS_MAX_BATCH_BYTES)
  if (!raw.ok) return emptyNoStoreResponse(raw.reason === "oversized" ? 413 : 400)
  const events =
    raw.value
    && typeof raw.value === "object"
    && !Array.isArray(raw.value)
    && Array.isArray((raw.value as { events?: unknown }).events)
      ? (raw.value as { events: unknown[] }).events
      : null
  if (!events) return emptyNoStoreResponse(400)

  const authUserId = isNativeRequest
    ? null
    : await resolveCachedHumanSessionUserId(
        c.req.raw,
        c.env.BETTER_AUTH_SECRET,
      ).catch(() => null)
  const consentDenied = !isNativeRequest
    && readAnalyticsConsent(c.req.raw.headers.get("cookie") ?? "") === "denied"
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

  return emptyNoStoreResponse(204)
})
