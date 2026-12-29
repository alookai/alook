import type { NativeOauthPlatform, NativeOauthProvider } from "@alook/shared"
import {
  FIRST_TOUCH_COOKIE,
  extractRawCookieValue,
  parseFirstTouchCookie,
} from "@alook/shared/attribution-validation"
import { createLogger } from "@alook/shared/logger"
import { queries, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { getCookie } from "hono/cookie"
import apiPkg from "../../package.json"
import { getAuth, runWithAuthExecutionContext } from "../services/better-auth"
import { bytesToHex, constantTimeStringEqual } from "../services/bot-webhook-crypto"
import { getPrimaryDb } from "../services/db"
import { readAnalyticsConsent } from "../services/misc-domain"
import {
  expireBrowserAnalyticsCookies,
  isNativeOauthAttemptId,
  isNativeOauthRequestTarget,
  nativeClientType,
  nativeOauthCallbackUrls,
  nativeOauthErrorPage,
  nativeOauthRedirect,
  nativeOauthReturnUrl,
  sanitizeOauthFailure,
  sha256Hex,
  type NativeOauthCallbackKind,
} from "../services/native-oauth"
import { resolveHumanSession } from "../services/session-auth"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

const startLog = createLogger({ service: "native-oauth/start" })
const callbackLog = createLogger({ service: "native-oauth/callback" })

const NATIVE_OAUTH_BIND_COOKIE = "alook_native_oauth_bind"
const NATIVE_OAUTH_BIND_PATH = "/auth/native/callback"
const NATIVE_OAUTH_BIND_MAX_AGE = 600

function isCallbackKind(value: string | null): value is NativeOauthCallbackKind {
  return value === "signin" || value === "signup" || value === "error"
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message))
  return bytesToHex(new Uint8Array(mac))
}

function formatBindCookie(value: string, secure: boolean, maxAge: number): string {
  return `${NATIVE_OAUTH_BIND_COOKIE}=${value}; Max-Age=${maxAge}; Path=${NATIVE_OAUTH_BIND_PATH}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`
}

async function createBindCookieHeader(
  secret: string,
  attemptId: string,
  nonce: string,
  secure: boolean,
): Promise<string> {
  const mac = await hmacSha256Hex(secret, `${attemptId}:${nonce}`)
  return formatBindCookie(`${nonce}.${mac}`, secure, NATIVE_OAUTH_BIND_MAX_AGE)
}

async function verifyBindCookie(
  raw: string | undefined,
  secret: string,
  attemptId: string,
): Promise<string | null> {
  if (!raw) return null
  const dot = raw.indexOf(".")
  if (dot <= 0 || dot !== raw.lastIndexOf(".")) return null
  const nonce = raw.slice(0, dot)
  const mac = raw.slice(dot + 1)
  if (!/^[0-9a-f]{32}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(mac)) return null
  return constantTimeStringEqual(mac, await hmacSha256Hex(secret, `${attemptId}:${nonce}`))
    ? nonce
    : null
}

function redirectClearingBindCookie(
  location: string,
  clearBindCookie: string,
  baseHeaders?: Headers,
  expireAnalyticsSecure?: boolean,
): Response {
  const headers = new Headers(baseHeaders)
  headers.append("Set-Cookie", clearBindCookie)
  if (expireAnalyticsSecure !== undefined) {
    expireBrowserAnalyticsCookies(headers, expireAnalyticsSecure)
  }
  return nativeOauthRedirect(location, headers)
}

async function maybeEnrichNativeSignupFirstTouch(
  request: Request,
  db: Database,
  secret: string,
  attempt: { platform: NativeOauthPlatform; provider: NativeOauthProvider },
): Promise<void> {
  try {
    const cookieHeader = request.headers.get("cookie") ?? ""
    if (readAnalyticsConsent(cookieHeader) === "denied") return
    const firstTouch = parseFirstTouchCookie(extractRawCookieValue(cookieHeader, FIRST_TOUCH_COOKIE))
    if (!firstTouch) return

    const session = await resolveHumanSession(request, {
      primaryDb: db,
      secret,
      disableCookieCache: false,
    })
    if (session.kind !== "ok") return

    const nativeClient = nativeClientType(attempt.platform)
    await queries.productAnalytics.enrichUserAttribution(db, {
      userId: session.user.id,
      entrySource: nativeClient,
      clientType: nativeClient,
      signupMethod: attempt.provider,
      appVersion: apiPkg.version,
      firstLandingPage: firstTouch.firstLandingPage,
      firstReferrerHost: firstTouch.firstReferrerHost,
      utmSource: firstTouch.utmSource,
      utmMedium: firstTouch.utmMedium,
      utmCampaign: firstTouch.utmCampaign,
      utmContent: firstTouch.utmContent,
      utmTerm: firstTouch.utmTerm,
      firstTouchAt: firstTouch.firstTouchAt,
    })
  } catch {
    callbackLog.warn("native OAuth first-touch attribution enrichment skipped")
  }
}

export const nativeOauthWebRoutes = new Hono<AppEnv>()
  .get("/start", async (c) => {
    const baseUrl = c.env.BETTER_AUTH_URL ?? ""
    const requestUrl = new URL(c.req.url)
    const attemptId = requestUrl.searchParams.get("attempt")
    if (
      !isNativeOauthRequestTarget(c.req.raw, baseUrl)
      || !isNativeOauthAttemptId(attemptId)
    ) {
      return nativeOauthErrorPage(400)
    }
    const secret = c.env.BETTER_AUTH_SECRET
    if (!secret) return nativeOauthErrorPage(503)
    const secure = new URL(baseUrl).protocol === "https:"

    try {
      const db = getPrimaryDb(c.env.DB)
      const attempt = await queries.nativeOauth.claimStart(db, attemptId)
      if (!attempt) return nativeOauthErrorPage(410)

      try {
        const bindNonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)))
        const [signinCb, signupCb, errorCb] = await Promise.all([
          hmacSha256Hex(secret, `native-oauth-cb:${attempt.id}:${bindNonce}:signin`),
          hmacSha256Hex(secret, `native-oauth-cb:${attempt.id}:${bindNonce}:signup`),
          hmacSha256Hex(secret, `native-oauth-cb:${attempt.id}:${bindNonce}:error`),
        ])
        const result = await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
          getAuth(c.env).api.signInSocial({
            body: {
              provider: attempt.provider,
              disableRedirect: true,
              ...nativeOauthCallbackUrls(baseUrl, attempt.id, {
                signin: signinCb,
                signup: signupCb,
                error: errorCb,
              }),
            },
            headers: c.req.raw.headers,
            returnHeaders: true,
          }),
        )
        if (!result.response.url) throw new Error("missing provider URL")
        const responseHeaders = new Headers(result.headers)
        responseHeaders.append("Set-Cookie", await createBindCookieHeader(secret, attempt.id, bindNonce, secure))
        return nativeOauthRedirect(result.response.url, responseHeaders)
      } catch {
        await queries.nativeOauth.failOpenedAttempt(db, attempt.id, "start_failed")
        startLog.warn("native OAuth provider start failed")
        return nativeOauthErrorPage(502)
      }
    } catch {
      startLog.error("native OAuth start unavailable")
      return nativeOauthErrorPage(503)
    }
  })
  .get("/callback", async (c) => {
    const baseUrlRaw = c.env.BETTER_AUTH_URL ?? ""
    const requestUrl = new URL(c.req.url)
    const attemptId = requestUrl.searchParams.get("attempt")
    const kind = requestUrl.searchParams.get("kind")
    if (
      !isNativeOauthRequestTarget(c.req.raw, baseUrlRaw)
      || !isNativeOauthAttemptId(attemptId)
      || !isCallbackKind(kind)
    ) {
      return nativeOauthErrorPage(400)
    }
    const secret = c.env.BETTER_AUTH_SECRET
    if (!secret) return nativeOauthErrorPage(503)
    const baseUrl = new URL(baseUrlRaw)
    const secure = baseUrl.protocol === "https:"
    const clearBindCookie = formatBindCookie("", secure, 0)

    try {
      const db = getPrimaryDb(c.env.DB)
      const attempt = await queries.nativeOauth.getOpenedAttempt(db, attemptId)
      if (!attempt) return nativeOauthErrorPage(410)

      const bindNonce = await verifyBindCookie(getCookie(c, NATIVE_OAUTH_BIND_COOKIE), secret, attempt.id)
      const cb = requestUrl.searchParams.get("cb")
      if (
        bindNonce === null
        || cb === null
        || !/^[0-9a-f]{64}$/.test(cb)
        || !constantTimeStringEqual(cb, await hmacSha256Hex(secret, `native-oauth-cb:${attempt.id}:${bindNonce}:${kind}`))
      ) {
        return nativeOauthErrorPage(403)
      }

      if (kind === "error") {
        const failureCode = sanitizeOauthFailure(requestUrl.searchParams.get("error"))
        await queries.nativeOauth.failOpenedAttempt(db, attempt.id, failureCode)
        return redirectClearingBindCookie(
          nativeOauthReturnUrl(attempt.platform, attempt.id, { status: failureCode }),
          clearBindCookie,
        )
      }

      try {
        const generated = await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
          getAuth(c.env).api.generateOneTimeToken({
            headers: c.req.raw.headers,
            returnHeaders: true,
          }),
        )
        const handoffCode = generated.response.token
        const attached = await queries.nativeOauth.attachHandoff(db, {
          attemptId: attempt.id,
          handoffCodeHash: await sha256Hex(handoffCode),
          authKind: kind,
        })
        if (!attached) return nativeOauthErrorPage(410)

        if (kind === "signup") {
          await maybeEnrichNativeSignupFirstTouch(c.req.raw, db, secret, attempt)
        }

        return redirectClearingBindCookie(
          nativeOauthReturnUrl(attempt.platform, attempt.id, { code: handoffCode }),
          clearBindCookie,
          generated.headers,
          secure,
        )
      } catch {
        await queries.nativeOauth.failOpenedAttempt(
          db,
          attempt.id,
          "oauth_callback_failed",
        )
        callbackLog.warn("native OAuth handoff generation failed")
        return redirectClearingBindCookie(
          nativeOauthReturnUrl(attempt.platform, attempt.id, {
            status: "oauth_callback_failed",
          }),
          clearBindCookie,
        )
      }
    } catch {
      callbackLog.error("native OAuth callback unavailable")
      return nativeOauthErrorPage(503)
    }
  })
