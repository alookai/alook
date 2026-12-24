import { readBoundedJsonRequest } from "@alook/shared"
import { CLIENT_ERROR_MAX_REQUEST_BYTES } from "@alook/shared/client-errors"
import { Hono } from "hono"
import { ingestApiClientErrors, parseApiClientErrorBatch } from "../services/client-errors"
import { sha256Hex } from "../services/native-oauth"
import { checkRateLimit } from "../services/rate-limit"
import {
  classifyTelemetryIngestRequest,
  emptyNoStoreResponse,
  isProductionMode,
  resolveRateLimitIpKey,
} from "../services/request-security"
import { resolveCachedHumanSessionUserId } from "../services/session-auth"
import type { AppEnv } from "../types"

export const clientErrorsRoutes = new Hono<AppEnv>().post("/", async (c) => {
  const originKind = classifyTelemetryIngestRequest(c.req.raw)
  if (originKind === "rejected") return emptyNoStoreResponse(403)
  const isNativeRequest = originKind === "native"

  try {
    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const ipLimit = await checkRateLimit(c.env, "clientError:ingestIp", ipKey)
    if (!ipLimit.allowed) {
      return emptyNoStoreResponse(429, { "Retry-After": String(ipLimit.retryAfterSec) })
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
          return emptyNoStoreResponse(429, { "Retry-After": String(userLimit.retryAfterSec) })
        }
      }
    } catch {}
  }

  const raw = await readBoundedJsonRequest(c.req.raw, CLIENT_ERROR_MAX_REQUEST_BYTES)
  if (!raw.ok) return emptyNoStoreResponse(raw.reason === "oversized" ? 413 : 400)

  const parsed = parseApiClientErrorBatch(raw.value, c.req.raw.headers, { nativeOnly: isNativeRequest })
  if (!parsed.ok) return emptyNoStoreResponse(400)

  ingestApiClientErrors(c.env, parsed.events)
  return emptyNoStoreResponse(204)
})
