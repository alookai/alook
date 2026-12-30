import {
  createLogger,
  isUniqueConstraintError,
  readBoundedJsonRequest,
  readBoundedTextRequest,
} from "@alook/shared"
import { formatFirstTouchClearSetCookie } from "@alook/shared/attribution-validation"
import { queries } from "@alook/shared/db"
import { isSelfHostedEnv, resolveMode } from "@alook/shared/mode"
import { stripInternalRedirectQueryParams } from "@alook/shared/safe-redirect"
import { Hono } from "hono"
import { resolveAppleAuthConfig } from "../services/account-deletion-providers"
import apiPkg from "../../package.json"
import {
  getAuth,
  isAppReviewEmail,
  OTP_SEND_BETTER_AUTH_PATHS,
  PROD_DISABLED_BETTER_AUTH_PATHS,
  runWithAuthExecutionContext,
  SERVER_ONLY_BETTER_AUTH_PATHS,
  SERVER_ONLY_BETTER_AUTH_PREFIX,
} from "../services/better-auth"
import { getPrimaryDb } from "../services/db"
import { extractNormalizedEmailDomain } from "../services/disposable-email"
import {
  copySetCookieHeaders,
  nativeClientType,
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
import {
  extractRequestSecurityContext,
  isProductionMode,
  resolveRateLimitIpKey,
  resolveTrustedClientIp,
} from "../services/request-security"
import { buildClearAnalyticsUidCookies } from "../services/session-auth"
import type { ApiEnv, AppEnv } from "../types"
import { mobileHandoffRoutes } from "./mobile-handoff"
import { qrSigninRoutes } from "./qr-signin"
import { tryGetExecutionCtx } from "./route-helpers"

const AUTH_BASE_PATH = "/api/auth"
const CANONICAL_AUTH_PATH_RE = /^\/api\/auth(?:\/[a-z0-9-]+)*$/
const MAX_OTP_REQUEST_BODY_BYTES = 4096
const MAX_TURNSTILE_TOKEN_LENGTH = 2048
const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"
const TURNSTILE_VERIFY_TIMEOUT_MS = 5000
const TURNSTILE_TOKEN_HEADER = "X-Turnstile-Token"
const ALLOWED_OTP_SEND_TURNSTILE_ACTIONS = new Set([
  "email-otp-send",
  "email-otp-resend",
])
const OTP_SEND_PRIMARY_SUBPATH = "/email-otp/send-verification-otp"
const OTP_VERIFY_SUBPATHS = new Set([
  "/sign-in/email-otp",
  "/email-otp/sign-in-email",
  "/email-otp/verify-email",
  "/email-otp/reset-password",
])

const attemptLog = createLogger({ service: "native-oauth/attempt" })
const cancelLog = createLogger({ service: "native-oauth/cancel" })
const exchangeLog = createLogger({ service: "native-oauth/exchange" })
const statusLog = createLogger({ service: "native-oauth/status" })
const authAbuseLog = createLogger({ service: "auth/anti-abuse" })

function extractRawPathname(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf("://")
  let pathStart = 0
  if (schemeEnd !== -1) {
    const afterAuthority = rawUrl.indexOf("/", schemeEnd + 3)
    const afterBackslash = rawUrl.indexOf("\\", schemeEnd + 3)
    const qIdx = rawUrl.indexOf("?", schemeEnd + 3)
    const hIdx = rawUrl.indexOf("#", schemeEnd + 3)
    const candidates = [afterAuthority, afterBackslash, qIdx, hIdx].filter((i) => i !== -1)
    if (candidates.length === 0) return ""
    pathStart = Math.min(...candidates)
    if (rawUrl[pathStart] === "?" || rawUrl[pathStart] === "#") return ""
  }
  const rest = rawUrl.slice(pathStart)
  const endCandidates = [rest.indexOf("?"), rest.indexOf("#")].filter((i) => i !== -1)
  return endCandidates.length === 0 ? rest : rest.slice(0, Math.min(...endCandidates))
}

function resolveCanonicalAuthSubpath(request: Request): string | null {
  const rawPathname = extractRawPathname(request.url)
  if (!CANONICAL_AUTH_PATH_RE.test(rawPathname)) return null
  try {
    const pathname = new URL(request.url).pathname
    if (!CANONICAL_AUTH_PATH_RE.test(pathname)) return null
    return pathname.slice(AUTH_BASE_PATH.length)
  } catch {
    return null
  }
}

function isServerOnlyAuthRequest(request: Request, isProd: boolean): boolean {
  const subpath = resolveCanonicalAuthSubpath(request)
  if (subpath === null) return true
  if (SERVER_ONLY_BETTER_AUTH_PATHS.has(subpath)) return true
  if (isProd && PROD_DISABLED_BETTER_AUTH_PATHS.has(subpath)) return true
  return (
    subpath === SERVER_ONLY_BETTER_AUTH_PREFIX
    || subpath.startsWith(`${SERVER_ONLY_BETTER_AUTH_PREFIX}/`)
  )
}

function resolveTurnstileConfig(env: ApiEnv): { siteKey: string; secretKey: string } | null {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim() ?? ""
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim() ?? ""
  return siteKey && secretKey ? { siteKey, secretKey } : null
}

function resolveExpectedTurnstileHostname(env: ApiEnv): string | null {
  const raw = env.BETTER_AUTH_URL?.trim()
  if (!raw) return null
  try {
    return new URL(raw).hostname.toLowerCase().replace(/\.+$/, "") || null
  } catch {
    return null
  }
}

function serverOnlyNotFound(): Response {
  return new Response(null, {
    status: 404,
    headers: nativeOauthSecurityHeaders,
  })
}

async function verifyTurnstileToken(input: {
  secretKey: string
  token: string
  clientIp: string
  isProd: boolean
  expectedHostname: string | null
}): Promise<{ ok: true } | { ok: false; reason: string; errorCodes?: string[] }> {
  const form = new URLSearchParams({
    secret: input.secretKey,
    response: input.token,
  })
  if (input.clientIp && input.clientIp !== "unknown" && input.clientIp !== "local") {
    form.set("remoteip", input.clientIp)
  }
  try {
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(TURNSTILE_VERIFY_TIMEOUT_MS),
    })
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      return { ok: false, reason: `http_${res.status}` }
    }
    const rawPayload: unknown = await res.json().catch(() => null)
    if (rawPayload === null || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
      return { ok: false, reason: "invalid_response" }
    }
    const payload = rawPayload as {
      success?: unknown
      hostname?: unknown
      action?: unknown
      "error-codes"?: unknown
    }
    if (payload.success === true) {
      if (input.isProd) {
        const returnedHost = typeof payload.hostname === "string"
          ? payload.hostname.trim().toLowerCase().replace(/\.+$/, "")
          : ""
        if (!input.expectedHostname || !returnedHost || returnedHost !== input.expectedHostname) {
          return { ok: false, reason: "hostname_mismatch" }
        }
      }
      // Spec: tolerate missing/empty action from older cached Web/Desktop clients during rollout,
      // while rejecting any non-empty or non-string action outside the OTP send allowlist.
      if (payload.action !== undefined && payload.action !== null && payload.action !== "") {
        if (
          typeof payload.action !== "string"
          || !ALLOWED_OTP_SEND_TURNSTILE_ACTIONS.has(payload.action)
        ) {
          return { ok: false, reason: "action_mismatch" }
        }
      }
      return { ok: true }
    }
    const errorCodes = Array.isArray(payload["error-codes"])
      ? payload["error-codes"].filter((code): code is string => typeof code === "string")
      : undefined
    return {
      ok: false,
      reason: "verification_rejected",
      ...(errorCodes && errorCodes.length > 0 ? { errorCodes } : {}),
    }
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError"
      ? "timeout"
      : "network_error"
    return { ok: false, reason }
  }
}

async function readBoundedOtpSendBody(
  request: Pick<Request, "headers" | "body">,
): Promise<
  | { ok: true; email: string; type: string; hasForgetPassword: boolean }
  | { ok: false; reason: "oversized" | "invalid" }
> {
  const mediaType = (request.headers.get("Content-Type") ?? "").split(";", 1)[0]?.trim().toLowerCase()
  if (mediaType === "application/x-www-form-urlencoded") {
    const read = await readBoundedTextRequest(request, MAX_OTP_REQUEST_BODY_BYTES)
    if (!read.ok) return { ok: false, reason: read.reason }
    const params = new URLSearchParams(read.text)
    const types = params.getAll("type").map((value) => value.trim())
    const type = types.length === 1 ? (types[0] ?? "") : ""
    return {
      ok: true,
      email: params.get("email")?.trim() ?? "",
      type,
      hasForgetPassword: types.includes("forget-password"),
    }
  }
  const parsed = await readBoundedJsonRequest(request, MAX_OTP_REQUEST_BODY_BYTES)
  if (!parsed.ok) return { ok: false, reason: parsed.reason === "oversized" ? "oversized" : "invalid" }
  const bodyRecord = parsed.value && typeof parsed.value === "object"
    ? (parsed.value as { email?: unknown; type?: unknown })
    : undefined
  const type = typeof bodyRecord?.type === "string" ? bodyRecord.type : ""
  return {
    ok: true,
    email: typeof bodyRecord?.email === "string" ? bodyRecord.email.trim() : "",
    type,
    hasForgetPassword: type === "forget-password",
  }
}

async function gateAuthPostRequest(
  request: Request,
  env: ApiEnv,
): Promise<Response | null> {
  const subpath = resolveCanonicalAuthSubpath(request)
  if (subpath === null) return serverOnlyNotFound()
  const pathname = `${AUTH_BASE_PATH}${subpath}`
  if (OTP_SEND_BETTER_AUTH_PATHS.has(subpath)) {
    const parsed = await readBoundedOtpSendBody(request.clone())
    if (!parsed.ok && parsed.reason === "oversized") {
      void request.body?.cancel().catch(() => {})
      return nativeOauthJson(
        { code: "PAYLOAD_TOO_LARGE", message: "Request body is too large." },
        { status: 413 },
      )
    }

    const email = parsed.ok ? parsed.email : ""
    const bodyType = parsed.ok ? parsed.type : ""
    const isProd = isProductionMode(env)
    if (isProd && subpath === OTP_SEND_PRIMARY_SUBPATH && parsed.ok && parsed.hasForgetPassword) {
      void request.body?.cancel().catch(() => {})
      return serverOnlyNotFound()
    }

    const turnstile = resolveTurnstileConfig(env)
    if (!turnstile) return null

    if (
      subpath === OTP_SEND_PRIMARY_SUBPATH
      && bodyType === "sign-in"
      && email
      && isAppReviewEmail(env, email)
    ) {
      return null
    }

    const secCtx = await extractRequestSecurityContext(request, isProd)
    const emailDomain = email ? extractNormalizedEmailDomain(email) : null
    const turnstileToken = request.headers.get(TURNSTILE_TOKEN_HEADER)?.trim() ?? ""
    if (!turnstileToken) {
      void request.body?.cancel().catch(() => {})
      authAbuseLog.warn("auth_turnstile_failed", {
        reason: "missing_token",
        path: pathname,
        emailDomain: emailDomain ?? undefined,
        ...secCtx,
      })
      return nativeOauthJson(
        {
          code: "TURNSTILE_REQUIRED",
          message: "Please complete the verification check and try again.",
        },
        { status: 400 },
      )
    }
    if (turnstileToken.length > MAX_TURNSTILE_TOKEN_LENGTH) {
      void request.body?.cancel().catch(() => {})
      authAbuseLog.warn("auth_turnstile_failed", {
        reason: "token_too_long",
        path: pathname,
        emailDomain: emailDomain ?? undefined,
        ...secCtx,
      })
      return nativeOauthJson(
        {
          code: "TURNSTILE_FAILED",
          message: "Verification check failed. Please try again.",
        },
        { status: 403 },
      )
    }

    const verified = await verifyTurnstileToken({
      secretKey: turnstile.secretKey,
      token: turnstileToken,
      clientIp: resolveTrustedClientIp(request, isProd),
      isProd,
      expectedHostname: resolveExpectedTurnstileHostname(env),
    })
    if (!verified.ok) {
      void request.body?.cancel().catch(() => {})
      authAbuseLog.warn("auth_turnstile_failed", {
        reason: verified.reason,
        ...(verified.errorCodes ? { errorCodes: verified.errorCodes } : {}),
        path: pathname,
        emailDomain: emailDomain ?? undefined,
        ...secCtx,
      })
      return nativeOauthJson(
        {
          code: "TURNSTILE_FAILED",
          message: "Verification check failed. Please try again.",
        },
        { status: 403 },
      )
    }
    return null
  }

  if (OTP_VERIFY_SUBPATHS.has(subpath)) {
    const isProd = isProductionMode(env)
    const secCtx = await extractRequestSecurityContext(request, isProd)
    const rate = await checkRateLimit(env, "auth:otpVerifyIp", secCtx.ipHash)
    if (!rate.allowed) {
      void request.body?.cancel().catch(() => {})
      authAbuseLog.warn("auth_rate_limited", {
        reason: "otp_verify_ip",
        path: pathname,
        retryAfterSec: rate.retryAfterSec,
        ...secCtx,
      })
      return nativeOauthJson(
        {
          code: "TOO_MANY_REQUESTS",
          message: "Too many sign-in attempts. Please try again later.",
        },
        {
          status: 429,
          headers: { "Retry-After": String(rate.retryAfterSec) },
        },
      )
    }
  }

  return null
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

    const clientKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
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
    let verifiedUserId: string | undefined
    let verifiedUserCreatedAt: string | Date | undefined
    try {
      const verified = await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
        getAuth(c.env).api.verifyOneTimeToken({
          body: { token: parsed.data.code },
          returnHeaders: true,
        }),
      )
      verifiedHeaders = verified.headers
      const verifiedUser = (verified as {
        response?: { user?: { id?: string; createdAt?: string | Date } }
      }).response?.user
      verifiedUserId = verifiedUser?.id
      verifiedUserCreatedAt = verifiedUser?.createdAt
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

    const MOBILE_SIGNIN_RETRY_ATTRIBUTION_WINDOW_MS = 30 * 60 * 1000
    const nativeClient = nativeClientType(consumed.platform)
    const isMobilePlatform = nativeClient === "mobile"
    if (verifiedUserId && (consumed.authKind === "signup" || isMobilePlatform)) {
      const isSignup = consumed.authKind === "signup"
      const createdAtMs = verifiedUserCreatedAt instanceof Date
        ? verifiedUserCreatedAt.getTime()
        : typeof verifiedUserCreatedAt === "string"
          ? Date.parse(verifiedUserCreatedAt)
          : Number.NaN
      const withinMobileRetryWindow = isSignup
        || !Number.isFinite(createdAtMs)
        || Date.now() - createdAtMs <= MOBILE_SIGNIN_RETRY_ATTRIBUTION_WINDOW_MS
      if (withinMobileRetryWindow) {
        try {
          await queries.productAnalytics.enrichUserAttribution(db, {
            userId: verifiedUserId,
            entrySource: nativeClient,
            clientType: nativeClient,
            signupMethod: consumed.provider,
            appVersion: apiPkg.version,
            ...(!isSignup
              ? { maxAccountAgeMs: MOBILE_SIGNIN_RETRY_ATTRIBUTION_WINDOW_MS }
              : {}),
          })
        } catch {}
      }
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
      { redirectPath: stripInternalRedirectQueryParams(consumed.redirectPath) },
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
  .route("/mobile-handoff", mobileHandoffRoutes)
  .route("/qr-signin", qrSigninRoutes)
  .get("/config", (c) => {
    const mode = resolveMode({ nodeEnv: c.env.NODE_ENV ?? process.env.NODE_ENV })
    const isProd = mode === "production" || (mode === "dev" && c.env.DEV_AUTH_OTP === "1")
    const selfHosted = isSelfHostedEnv(c.env)
    const billingEnabled = !selfHosted
    const localPasswordRequired = !isProd && selfHosted
    const appleEnabled = resolveAppleAuthConfig(c.env).enabled
    const githubEnabled = Boolean(
      c.env.GITHUB_CLIENT_ID?.trim() && c.env.GITHUB_CLIENT_SECRET?.trim(),
    )
    const googleEnabled = Boolean(
      c.env.GOOGLE_CLIENT_ID?.trim() && c.env.GOOGLE_CLIENT_SECRET?.trim(),
    )
    const turnstileSiteKey = resolveTurnstileConfig(c.env)?.siteKey ?? null
    return Response.json(
      {
        isProd,
        appleEnabled,
        githubEnabled,
        googleEnabled,
        turnstileSiteKey,
        localPasswordRequired,
        selfHosted,
        billingEnabled,
      },
      {
        headers: {
          "Cache-Control": mode === "production" ? "public, max-age=300" : "no-store",
        },
      },
    )
  })
  .get("/*", async (c) => {
    if (isServerOnlyAuthRequest(c.req.raw, isProductionMode(c.env))) return serverOnlyNotFound()
    return await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
      getAuth(c.env).handler(c.req.raw),
    )
  })
  .post("/*", async (c) => {
    if (isServerOnlyAuthRequest(c.req.raw, isProductionMode(c.env))) return serverOnlyNotFound()
    const gated = await gateAuthPostRequest(c.req.raw, c.env)
    if (gated) return gated
    const res = await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
      getAuth(c.env).handler(c.req.raw),
    )
    if (resolveCanonicalAuthSubpath(c.req.raw) === "/sign-out") {
      const next = new Response(res.body, res)
      const isHttps = new URL(c.req.raw.url).protocol === "https:" || isProductionMode(c.env)
      for (const cookie of buildClearAnalyticsUidCookies(isHttps)) {
        next.headers.append("Set-Cookie", cookie)
      }
      next.headers.append("Set-Cookie", formatFirstTouchClearSetCookie(isHttps))
      return next
    }
    return res
  })
