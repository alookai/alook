import { createLogger } from "@alook/shared/logger"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { getAuth, runWithAuthExecutionContext } from "../services/better-auth"
import { getPrimaryDb } from "../services/db"
import {
  expireBrowserAnalyticsCookies,
  isNativeOauthAttemptId,
  isNativeOauthRequestTarget,
  nativeOauthCallbackUrls,
  nativeOauthErrorPage,
  nativeOauthRedirect,
  nativeOauthReturnUrl,
  sanitizeOauthFailure,
  sha256Hex,
} from "../services/native-oauth"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

const startLog = createLogger({ service: "native-oauth/start" })
const callbackLog = createLogger({ service: "native-oauth/callback" })

type CallbackKind = "signin" | "signup" | "error"

function isCallbackKind(value: string | null): value is CallbackKind {
  return value === "signin" || value === "signup" || value === "error"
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

    try {
      const db = getPrimaryDb(c.env.DB)
      const attempt = await queries.nativeOauth.claimStart(db, attemptId)
      if (!attempt) return nativeOauthErrorPage(410)

      try {
        const result = await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
          getAuth(c.env).api.signInSocial({
            body: {
              provider: attempt.provider,
              disableRedirect: true,
              ...nativeOauthCallbackUrls(baseUrl, attempt.id),
            },
            headers: c.req.raw.headers,
            returnHeaders: true,
          }),
        )
        if (!result.response.url) throw new Error("missing provider URL")
        return nativeOauthRedirect(result.response.url, result.headers)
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
    const baseUrl = new URL(baseUrlRaw)

    try {
      const db = getPrimaryDb(c.env.DB)
      const attempt = await queries.nativeOauth.getOpenedAttempt(db, attemptId)
      if (!attempt) return nativeOauthErrorPage(410)

      if (kind === "error") {
        const failureCode = sanitizeOauthFailure(requestUrl.searchParams.get("error"))
        await queries.nativeOauth.failOpenedAttempt(db, attempt.id, failureCode)
        return nativeOauthRedirect(
          nativeOauthReturnUrl(attempt.platform, attempt.id, { status: failureCode }),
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

        const responseHeaders = new Headers(generated.headers)
        expireBrowserAnalyticsCookies(
          responseHeaders,
          baseUrl.protocol === "https:",
        )
        return nativeOauthRedirect(
          nativeOauthReturnUrl(attempt.platform, attempt.id, { code: handoffCode }),
          responseHeaders,
        )
      } catch {
        await queries.nativeOauth.failOpenedAttempt(
          db,
          attempt.id,
          "oauth_callback_failed",
        )
        callbackLog.warn("native OAuth handoff generation failed")
        return nativeOauthRedirect(
          nativeOauthReturnUrl(attempt.platform, attempt.id, {
            status: "oauth_callback_failed",
          }),
        )
      }
    } catch {
      callbackLog.error("native OAuth callback unavailable")
      return nativeOauthErrorPage(503)
    }
  })
