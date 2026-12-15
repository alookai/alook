import { createLogger, isUniqueConstraintError } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { resolveMode } from "@alook/shared/mode"
import { Hono } from "hono"
import { resolveAppleAuthConfig } from "../services/account-deletion-providers"
import { getAuth, runWithAuthExecutionContext } from "../services/better-auth"
import { getPrimaryDb } from "../services/db"
import {
  copySetCookieHeaders,
  nativeOauthExchangeSchema,
  nativeOauthJson,
  nativeOauthProofSchema,
  nativeOauthRegistrationSchema,
  nativeOauthSecurityHeaders,
  nativeOauthStartUrl,
  nativeOauthStatusRequestSchema,
  parseNativeOauthJson,
  pkceChallenge,
  setWebViewAnalyticsCookie,
  sha256Hex,
} from "../services/native-oauth"
import { checkRateLimit } from "../services/rate-limit"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

const SERVER_ONLY_AUTH_PREFIX = "/api/auth/one-time-token"

const attemptLog = createLogger({ service: "native-oauth/attempt" })
const cancelLog = createLogger({ service: "native-oauth/cancel" })
const exchangeLog = createLogger({ service: "native-oauth/exchange" })
const statusLog = createLogger({ service: "native-oauth/status" })

function isServerOnlyAuthRequest(request: Request): boolean {
  const pathname = new URL(request.url).pathname.replace(/\/+$/, "")
  if (pathname === "/api/auth/email-otp/check-verification-otp") return true
  return (
    pathname === SERVER_ONLY_AUTH_PREFIX
    || pathname.startsWith(`${SERVER_ONLY_AUTH_PREFIX}/`)
  )
}

function serverOnlyNotFound(): Response {
  return new Response(null, {
    status: 404,
    headers: nativeOauthSecurityHeaders,
  })
}

export const authRoutes = new Hono<AppEnv>()
  .post("/native/attempt", async (c) => {
    const baseUrl = c.env.BETTER_AUTH_URL ?? ""
    const parsed = await parseNativeOauthJson(
      c.req.raw,
      baseUrl,
      nativeOauthRegistrationSchema,
    )
    if (!parsed.ok) return parsed.response

    const clientKey = await sha256Hex(
      c.req.raw.headers.get("CF-Connecting-IP") ?? "unknown",
    )
    const rate = await checkRateLimit(c.env, "auth:nativeAttempt", clientKey)
    if (!rate.allowed) {
      const headers = new Headers()
      if (rate.retryAfterSec !== undefined) {
        headers.set("Retry-After", String(rate.retryAfterSec))
      }
      return nativeOauthJson({ error: "rate_limited" }, { status: 429, headers })
    }

    try {
      await queries.nativeOauth.registerAttempt(getPrimaryDb(c.env.DB), {
        id: parsed.data.attemptId,
        instanceKeyHash: parsed.data.instanceKeyHash,
        stateHash: parsed.data.stateHash,
        pkceChallenge: parsed.data.codeChallenge,
        provider: parsed.data.provider,
        platform: parsed.data.platform,
        redirectPath: parsed.data.redirectPath,
      })
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        attemptLog.warn("native OAuth attempt registration conflict")
        return nativeOauthJson({ error: "attempt_conflict" }, { status: 409 })
      }
      attemptLog.error("native OAuth attempt registration failed")
      return nativeOauthJson(
        { error: "temporarily_unavailable" },
        { status: 503 },
      )
    }

    return nativeOauthJson({
      startUrl: nativeOauthStartUrl(baseUrl, parsed.data.attemptId),
    })
  })
  .post("/native/cancel", async (c) => {
    const parsed = await parseNativeOauthJson(
      c.req.raw,
      c.env.BETTER_AUTH_URL ?? "",
      nativeOauthProofSchema,
    )
    if (!parsed.ok) return parsed.response

    let cancelled: boolean
    try {
      cancelled = Boolean(await queries.nativeOauth.cancelAttempt(
        getPrimaryDb(c.env.DB),
        {
          attemptId: parsed.data.attemptId,
          stateHash: await sha256Hex(parsed.data.state),
          pkceChallenge: await pkceChallenge(parsed.data.verifier),
        },
      ))
    } catch {
      cancelLog.error("native OAuth cancellation unavailable")
      return nativeOauthJson(
        { error: "temporarily_unavailable" },
        { status: 503 },
      )
    }
    return nativeOauthJson({ status: cancelled ? "cancelled" : "unchanged" })
  })
  .post("/native/exchange", async (c) => {
    const baseUrl = c.env.BETTER_AUTH_URL ?? ""
    const parsed = await parseNativeOauthJson(
      c.req.raw,
      baseUrl,
      nativeOauthExchangeSchema,
    )
    if (!parsed.ok) return parsed.response

    const proof = {
      attemptId: parsed.data.attemptId,
      stateHash: await sha256Hex(parsed.data.state),
      pkceChallenge: await pkceChallenge(parsed.data.verifier),
      handoffCodeHash: await sha256Hex(parsed.data.code),
    }
    const db = getPrimaryDb(c.env.DB)
    let claimed
    try {
      claimed = await queries.nativeOauth.claimExchange(db, proof)
    } catch {
      exchangeLog.error("native OAuth exchange claim unavailable")
      return nativeOauthJson(
        { error: "temporarily_unavailable" },
        { status: 503 },
      )
    }
    if (!claimed) {
      return nativeOauthJson({ error: "invalid_handoff" }, { status: 400 })
    }

    let verifiedHeaders: Headers
    try {
      const verified = await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
        getAuth(c.env).api.verifyOneTimeToken({
          body: { token: parsed.data.code },
          returnHeaders: true,
        }),
      )
      verifiedHeaders = verified.headers
    } catch {
      try {
        await queries.nativeOauth.failExchange(db, claimed.id)
      } catch {
        exchangeLog.error("native OAuth exchange failure update unavailable")
      }
      exchangeLog.warn("native OAuth handoff verification failed")
      return nativeOauthJson({ error: "invalid_handoff" }, { status: 400 })
    }

    let consumed
    try {
      consumed = await queries.nativeOauth.finishExchange(db, proof)
    } catch {
      exchangeLog.error("native OAuth exchange finalization unavailable")
      return nativeOauthJson(
        { error: "temporarily_unavailable" },
        { status: 503 },
      )
    }
    if (!consumed) {
      return nativeOauthJson({ error: "invalid_handoff" }, { status: 409 })
    }

    const responseHeaders = new Headers()
    copySetCookieHeaders(verifiedHeaders, responseHeaders)
    setWebViewAnalyticsCookie(
      responseHeaders,
      consumed.authKind === "signup" ? "signup" : "signin",
      consumed.provider,
      new URL(baseUrl).protocol === "https:",
    )
    return nativeOauthJson(
      { redirectPath: consumed.redirectPath },
      { headers: responseHeaders },
    )
  })
  .post("/native/status", async (c) => {
    const parsed = await parseNativeOauthJson(
      c.req.raw,
      c.env.BETTER_AUTH_URL ?? "",
      nativeOauthStatusRequestSchema,
    )
    if (!parsed.ok) return parsed.response

    let row
    try {
      const stateHash = "state" in parsed.data
        ? await sha256Hex(parsed.data.state)
        : parsed.data.stateHash
      const challenge = "verifier" in parsed.data
        ? await pkceChallenge(parsed.data.verifier)
        : parsed.data.codeChallenge
      row = await queries.nativeOauth.getAttemptStatus(
        getPrimaryDb(c.env.DB),
        {
          attemptId: parsed.data.attemptId,
          stateHash,
          pkceChallenge: challenge,
        },
      )
    } catch {
      statusLog.error("native OAuth status unavailable")
      return nativeOauthJson(
        { error: "temporarily_unavailable" },
        { status: 503 },
      )
    }
    if (!row) return nativeOauthJson({ status: "unknown" })

    const now = Date.now()
    const isLive = ["pending", "opened", "ready", "exchanging"].includes(row.status)
    const isHandoffLive = row.status === "ready" || row.status === "exchanging"
    const status = isLive && (
      row.attemptExpiresAt <= now
      || (isHandoffLive && (row.handoffExpiresAt ?? 0) <= now)
    )
      ? "expired"
      : row.status
    return nativeOauthJson({
      status,
      ...(status === "failed" && row.failureCode
        ? { failure: row.failureCode }
        : {}),
    })
  })
  .get("/config", (c) => {
    const mode = resolveMode({ nodeEnv: c.env.NODE_ENV ?? process.env.NODE_ENV })
    const isProd = mode === "production" || (mode === "dev" && c.env.DEV_AUTH_OTP === "1")
    const appleEnabled = resolveAppleAuthConfig(c.env).enabled
    return Response.json(
      { isProd, appleEnabled },
      {
        headers: {
          "Cache-Control": mode === "production" ? "public, max-age=300" : "no-store",
        },
      },
    )
  })
  .get("/*", async (c) => {
    if (isServerOnlyAuthRequest(c.req.raw)) return serverOnlyNotFound()
    return await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
      getAuth(c.env).handler(c.req.raw),
    )
  })
  .post("/*", async (c) => {
    if (isServerOnlyAuthRequest(c.req.raw)) return serverOnlyNotFound()
    return await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
      getAuth(c.env).handler(c.req.raw),
    )
  })
