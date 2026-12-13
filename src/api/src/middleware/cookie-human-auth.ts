import { COMMUNITY_BOT_ACTOR_HEADER } from "@alook/shared"
import type { MiddlewareHandler } from "hono"
import { getPrimaryDb } from "../services/db"
import {
  API_SESSION_ACCOUNT_MISMATCH_HEADER,
  buildClearAuthCookies,
  resolveHumanSession,
} from "../services/session-auth"
import type { AppEnv } from "../types"
import {
  rejectUnknownCommunityContract,
  varyPrivateResponseByCredentials,
} from "./community-contract"

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
}

export function isCookieHumanSameOrigin(req: Pick<Request, "headers" | "url">): boolean {
  const originHeader = req.headers.get("Origin")
  if (!originHeader) return false

  let originUrl: URL
  try {
    originUrl = new URL(originHeader)
  } catch {
    return false
  }

  if (originHeader !== originUrl.origin) return false

  const requestUrl = new URL(req.url)
  if (originUrl.origin === requestUrl.origin) return true

  return (
    isLoopbackHostname(originUrl.hostname)
    && isLoopbackHostname(requestUrl.hostname)
    && req.headers.get("Host") === originUrl.host
  )
}

function cookieHumanAuthError(error: string, status: number): Response {
  return Response.json(
    { error },
    {
      status,
      headers: { "Cache-Control": "no-store, max-age=0" },
    },
  )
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
      return cookieHumanAuthError("FORBIDDEN", 403)
    }

    if (request.headers.has("Authorization")) {
      return cookieHumanAuthError("UNAUTHORIZED", 401)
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
      return cookieHumanAuthError("SESSION_VALIDATION_FAILED", 503)
    }
    if (session.kind === "none") {
      return cookieHumanAuthError("UNAUTHORIZED", 401)
    }
    if (session.kind === "invalid") {
      const response = cookieHumanAuthError("UNAUTHORIZED", 401)
      for (const cookie of buildClearAuthCookies(true)) {
        response.headers.append("Set-Cookie", cookie)
      }
      return response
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
    const varied = varyPrivateResponseByCredentials(c.res)
    if (varied !== c.res) {
      c.res = undefined
      c.res = varied
    }
  }
}
