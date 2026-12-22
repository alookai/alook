import { readBoundedJsonRequest } from "@alook/shared"
import {
  CLIENT_ERROR_MAX_REQUEST_BYTES,
  CLIENT_ERROR_NATIVE_CLIENT_HEADER,
  CLIENT_ERROR_NATIVE_CLIENT_VALUE,
} from "@alook/shared/client-errors"
import { Hono } from "hono"
import { ingestApiClientErrors, parseApiClientErrorBatch } from "../services/client-errors"
import { sha256Hex } from "../services/native-oauth"
import { checkRateLimit } from "../services/rate-limit"
import { isProductionMode, resolveRateLimitIpKey } from "../services/request-security"
import { isCookieHumanSameOrigin, resolveCachedHumanSessionUserId } from "../services/session-auth"
import type { AppEnv } from "../types"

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

export const clientErrorsRoutes = new Hono<AppEnv>().post("/", async (c) => {
  const { headers } = c.req.raw
  const hasBrowserHeaders = hasAnyBrowserMetadataHeader(headers)
  let isNativeRequest = false

  if (hasBrowserHeaders) {
    if (
      !isCookieHumanSameOrigin(c.req.raw)
      || headers.get("Sec-Fetch-Site") === "cross-site"
    ) {
      return emptyResponse(403)
    }
  } else if (
    headers.get(CLIENT_ERROR_NATIVE_CLIENT_HEADER) === CLIENT_ERROR_NATIVE_CLIENT_VALUE
    && !headers.has("Cookie")
    && isJsonContentType(headers)
  ) {
    isNativeRequest = true
  } else {
    return emptyResponse(403)
  }

  try {
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const ipLimit = await checkRateLimit(c.env, "clientError:ingestIp", ipKey)
    if (!ipLimit.allowed) {
      return emptyResponse(429, { "Retry-After": String(ipLimit.retryAfterSec) })
    }
  } catch {}

  if (!isNativeRequest) {
    try {
      const authUserId = await resolveCachedHumanSessionUserId(
        c.req.raw,
        c.env.BETTER_AUTH_SECRET,
      )
      if (authUserId) {
        const userRateKey = await sha256Hex(`client-error-user:${authUserId}`)
        const userLimit = await checkRateLimit(c.env, "clientError:ingestUser", userRateKey)
        if (!userLimit.allowed) {
          return emptyResponse(429, { "Retry-After": String(userLimit.retryAfterSec) })
        }
      }
    } catch {}
  }

  const raw = await readBoundedJsonRequest(c.req.raw, CLIENT_ERROR_MAX_REQUEST_BYTES)
  if (!raw.ok) return emptyResponse(raw.reason === "oversized" ? 413 : 400)

  const parsed = parseApiClientErrorBatch(raw.value, headers, { nativeOnly: isNativeRequest })
  if (!parsed.ok) return emptyResponse(400)

  ingestApiClientErrors(c.env, parsed.events)
  return emptyResponse(204)
})
