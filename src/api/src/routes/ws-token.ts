import { DEV_WS_DO_URL, signSdkWsTicket } from "@alook/shared"
import { createLogger } from "@alook/shared/logger"
import { Hono } from "hono"
import { authenticateSdkBearerRequest } from "../middleware/auth"
import { getAuth, runWithAuthExecutionContext } from "../services/better-auth"
import { maybeBuildAnalyticsUidSetCookie } from "../services/session-auth"
import { parseDevWsPort } from "../services/ws-do-client"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

const log = createLogger({ service: "api-ws-token" })

const PRIVATE_NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  Vary: "Cookie, Authorization",
} as const

function wsTokenJsonResponse(env: AppEnv["Bindings"], userId: string, token: string): Response {
  const wsPort = parseDevWsPort(env.DEV_WS_DO_URL || DEV_WS_DO_URL)
  return Response.json(
    { userId, token, ...(wsPort ? { wsPort } : {}) },
    { headers: PRIVATE_NO_STORE_HEADERS },
  )
}

export const wsTokenRoutes = new Hono<AppEnv>().get("/token", async (c) => {
  const authHeader = c.req.raw.headers.get("Authorization")
  if (authHeader !== null) {
    const sdk = await authenticateSdkBearerRequest(c.req.raw, c.env, "sdk.read")
    if (!sdk.ok) return sdk.response
    const ticket = await signSdkWsTicket(
      { userId: sdk.auth.userId, codeId: sdk.codeId, canWrite: sdk.canWrite },
      c.env.ALOOK_INTERNAL_TOKEN,
    )
    if (!ticket) {
      return Response.json(
        { error: "ws ticket signing unavailable" },
        { status: 503, headers: { ...PRIVATE_NO_STORE_HEADERS, "Retry-After": "1" } },
      )
    }
    return wsTokenJsonResponse(c.env, sdk.auth.userId, ticket)
  }
  const auth = getAuth(c.env)
  const authResponse = await runWithAuthExecutionContext(tryGetExecutionCtx(c), () =>
    auth.api.getSession({
      headers: c.req.raw.headers,
      asResponse: true,
      query: { disableCookieCache: true },
    }),
  )
  if (!authResponse.ok) {
    if (authResponse.status >= 500) {
      void authResponse.body?.cancel?.().catch(() => undefined)
      log.warn("ws_token_session_upstream_5xx", { status: authResponse.status })
      const retryAfter = authResponse.headers.get("Retry-After")?.trim() || "1"
      return Response.json(
        { error: "session validation failed" },
        {
          status: 503,
          headers: {
            ...PRIVATE_NO_STORE_HEADERS,
            "Retry-After": retryAfter,
          },
        },
      )
    }
    const failed = new Response(authResponse.body, authResponse)
    failed.headers.set("Cache-Control", PRIVATE_NO_STORE_HEADERS["Cache-Control"])
    failed.headers.set("Vary", PRIVATE_NO_STORE_HEADERS.Vary)
    return failed
  }

  const session = (await authResponse.json()) as typeof auth.$Infer.Session | null
  const sessionUser = session?.user as { id: string; isBot?: boolean | null; deletedAt?: unknown } | undefined
  if (!session || !sessionUser || sessionUser.isBot === true || (sessionUser.deletedAt !== null && sessionUser.deletedAt !== undefined)) {
    const response = new Response("Unauthorized", {
      status: 401,
      headers: PRIVATE_NO_STORE_HEADERS,
    })
    for (const cookie of authResponse.headers.getSetCookie()) {
      response.headers.append("Set-Cookie", cookie)
    }
    return response
  }

  const response = wsTokenJsonResponse(c.env, session.user.id, session.session.token)
  for (const cookie of authResponse.headers.getSetCookie()) {
    response.headers.append("Set-Cookie", cookie)
  }
  try {
    const expiresAtRaw = (session.session as { expiresAt?: unknown }).expiresAt
    const expiresAtMs =
      typeof expiresAtRaw === "number"
        ? expiresAtRaw
        : typeof expiresAtRaw === "string"
          ? Date.parse(expiresAtRaw)
          : expiresAtRaw instanceof Date
            ? expiresAtRaw.getTime()
            : undefined
    const analyticsCookie = await maybeBuildAnalyticsUidSetCookie(c.req.raw, {
      userId: session.user.id,
      secret: c.env.BETTER_AUTH_SECRET,
      expiresAtMs,
    })
    if (analyticsCookie) {
      response.headers.append("Set-Cookie", analyticsCookie)
    }
  } catch {}
  return response
})
