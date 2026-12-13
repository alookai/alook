import { COMMUNITY_BOT_ACTOR_HEADER } from "@alook/shared"
import type { MiddlewareHandler } from "hono"
import { getPrimaryDb } from "../services/db"
import { isCookieHumanSameOrigin } from "../services/request-security"
import {
  API_SESSION_ACCOUNT_MISMATCH_HEADER,
  buildClearAuthCookies,
  resolveHumanSession,
} from "../services/session-auth"
import type { AppEnv } from "../types"
import {
  isCommunityMediaReadRequest,
  rejectUnknownCommunityContract,
  varyPrivateResponseByCredentials,
} from "./community-contract"

function noStoreAuthError(error: string, status: number): Response {
  return Response.json(
    { error },
    {
      status,
      headers: { "Cache-Control": "no-store, max-age=0" },
    },
  )
}

function appendClearCookies(response: Response, includeSecure: boolean): Response {
  const result = new Response(response.body, response)
  for (const cookie of buildClearAuthCookies(includeSecure)) {
    result.headers.append("Set-Cookie", cookie)
  }
  return result
}

export function requireCookieHumanAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const request = c.req.raw
    if (request.headers.has(COMMUNITY_BOT_ACTOR_HEADER)) {
      return Response.json(
        { error: "bot selection is not supported by this endpoint" },
        { status: 403 },
      )
    }

    if (request.method !== "POST" || !isCookieHumanSameOrigin(request)) {
      return noStoreAuthError("FORBIDDEN", 403)
    }

    if (request.headers.has("Authorization")) {
      return noStoreAuthError("UNAUTHORIZED", 401)
    }

    const unsupported = rejectUnknownCommunityContract(request, false)
    if (unsupported) {
      return unsupported
    }

    const session = await resolveHumanSession(request, {
      primaryDb: getPrimaryDb(c.env.DB),
      secret: c.env.BETTER_AUTH_SECRET,
      disableCookieCache: true,
    })

    if (session.kind === "error") {
      return noStoreAuthError("SESSION_VALIDATION_FAILED", 503)
    }
    if (session.kind === "none") {
      return noStoreAuthError("UNAUTHORIZED", 401)
    }
    if (session.kind === "invalid") {
      return appendClearCookies(noStoreAuthError("UNAUTHORIZED", 401), true)
    }
    if (session.kind === "account-mismatch") {
      const response = Response.json(
        { error: "Request account no longer matches session" },
        {
          status: 409,
          headers: { [API_SESSION_ACCOUNT_MISMATCH_HEADER]: "1" },
        },
      )
      return varyPrivateResponseByCredentials(response)
    }

    c.set("humanAuth", {
      userId: session.user.id,
      email: session.user.email,
      user: { isBot: false },
    })
    await next()
  }
}

export function optionalHumanAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const request = c.req.raw
    const unsupported = rejectUnknownCommunityContract(request, false)
    if (unsupported) {
      return unsupported
    }
    if (request.headers.has(COMMUNITY_BOT_ACTOR_HEADER)) {
      return Response.json(
        { error: "bot selection is not supported by this endpoint" },
        { status: 403 },
      )
    }

    const pathname = new URL(request.url).pathname
    const disableCookieCache =
      pathname.startsWith("/api/community/") && !isCommunityMediaReadRequest(request)

    const session = await resolveHumanSession(request, {
      primaryDb: getPrimaryDb(c.env.DB),
      secret: c.env.BETTER_AUTH_SECRET,
      disableCookieCache,
    })

    if (session.kind === "account-mismatch") {
      const response = Response.json(
        { error: "Request account no longer matches session" },
        {
          status: 409,
          headers: { [API_SESSION_ACCOUNT_MISMATCH_HEADER]: "1" },
        },
      )
      return varyPrivateResponseByCredentials(response)
    }

    if (session.kind === "ok") {
      c.set("humanAuth", {
        userId: session.user.id,
        email: session.user.email,
        user: { isBot: session.user.isBot },
      })
    }

    await next()

    if (session.kind === "invalid") {
      const isHttps = new URL(request.url).protocol === "https:"
      const prevRes = c.res
      c.res = undefined
      c.res = appendClearCookies(prevRes, isHttps)
    }
  }
}
