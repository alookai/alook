import { DEV_WS_DO_URL } from "@alook/shared"
import { Hono } from "hono"
import { getAuth, runWithAuthExecutionContext } from "../services/better-auth"
import { maybeBuildAnalyticsUidSetCookie } from "../services/session-auth"
import { parseDevWsPort } from "../services/ws-do-client"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

const PRIVATE_NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  Vary: "Cookie",
} as const

export const wsTokenRoutes = new Hono<AppEnv>().get("/token", async (c) => {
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
      return Response.json(
        { error: "session validation failed" },
        {
          status: 503,
          headers: {
            ...PRIVATE_NO_STORE_HEADERS,
            "Retry-After": authResponse.headers.get("Retry-After") ?? "1",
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

  const wsPort = parseDevWsPort(c.env.DEV_WS_DO_URL || DEV_WS_DO_URL)

  const response = Response.json(
    {
      userId: session.user.id,
      token: session.session.token,
      ...(wsPort ? { wsPort } : {}),
    },
    { headers: PRIVATE_NO_STORE_HEADERS },
  )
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
