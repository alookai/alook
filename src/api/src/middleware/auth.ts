import { COMMUNITY_BOT_ACTOR_HEADER, WORK_THREAD_HEADER } from "@alook/shared"
import type { MiddlewareHandler } from "hono"
import {
  resolveBotActor,
  resolveOwnedBotActor,
  resolveWorkThreadMachineActor,
} from "../services/bot-auth"
import { getPrimaryDb } from "../services/db"
import {
  API_SESSION_ACCOUNT_MISMATCH_HEADER,
  buildClearAuthCookies,
  isCookieHumanSameOrigin,
  resolveHumanSession,
} from "../services/session-auth"
import type { ApiCommunityActor, ApiHumanAuthContext, AppEnv } from "../types"
import {
  isCommunityMediaReadRequest,
  rejectUnknownCommunityContract,
  varyPrivateResponseByCredentials,
} from "./community-contract"
import { beginAuthTiming } from "./server-timing"

const BEARER_TOKEN_RE = /^\s*Bearer\s+(\S+)/i

function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) return null
  return BEARER_TOKEN_RE.exec(authHeader)?.[1] ?? null
}

function isMachineKeyBearer(authHeader: string | null): boolean {
  return Boolean(extractBearerToken(authHeader)?.startsWith("cmk_"))
}

function isRunnerKeyBearer(authHeader: string | null): boolean {
  return Boolean(extractBearerToken(authHeader)?.startsWith("crk_"))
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

function appendCookiesToResponse(response: Response, cookies: readonly string[]): Response {
  if (cookies.length === 0) return response
  const next = new Response(response.body, response)
  for (const cookie of cookies) {
    next.headers.append("Set-Cookie", cookie)
  }
  return next
}

async function authenticateHumanRequest(
  request: Request,
  env: { DB: D1Database; BETTER_AUTH_SECRET?: string },
): Promise<
  | { ok: true; auth: ApiHumanAuthContext }
  | { ok: false; response: Response }
> {
  if (request.headers.get("Authorization")?.startsWith("Bearer al_")) {
    return {
      ok: false,
      response: Response.json({ error: "invalid token" }, { status: 401 }),
    }
  }

  const unsupported = rejectUnknownCommunityContract(request, false)
  if (unsupported) {
    return { ok: false, response: unsupported }
  }

  const pathname = new URL(request.url).pathname
  const disableCookieCache =
    pathname.startsWith("/api/community/") && !isCommunityMediaReadRequest(request)

  const session = await resolveHumanSession(request, {
    primaryDb: getPrimaryDb(env.DB),
    secret: env.BETTER_AUTH_SECRET,
    disableCookieCache,
  })

  if (session.kind === "error") {
    return {
      ok: false,
      response: Response.json({ error: "session validation failed" }, { status: 503 }),
    }
  }
  if (session.kind === "none") {
    return {
      ok: false,
      response: Response.json({ error: "unauthorized" }, { status: 401 }),
    }
  }
  if (session.kind === "invalid") {
    const response = Response.json({ error: "session no longer valid" }, { status: 401 })
    const isHttps = new URL(request.url).protocol === "https:"
    for (const cookie of buildClearAuthCookies(isHttps)) {
      response.headers.append("Set-Cookie", cookie)
    }
    return { ok: false, response }
  }
  if (session.kind === "account-mismatch") {
    const response = Response.json(
      { error: "Request account no longer matches session" },
      {
        status: 409,
        headers: { [API_SESSION_ACCOUNT_MISMATCH_HEADER]: "1" },
      },
    )
    return { ok: false, response: varyPrivateResponseByCredentials(response) }
  }

  return {
    ok: true,
    auth: {
      userId: session.user.id,
      email: session.user.email,
      user: { isBot: session.user.isBot },
    },
  }
}

export function requireHumanAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
      if (isMachineKeyBearer(c.req.raw.headers.get("Authorization"))) {
        return Response.json(
          { error: "forbidden: not available to work threads" },
          { status: 403 },
        )
      }
      if (c.req.raw.headers.has(COMMUNITY_BOT_ACTOR_HEADER)) {
        return Response.json(
          { error: "bot selection is not supported by this endpoint" },
          { status: 403 },
        )
      }

      const result = await authenticateHumanRequest(c.req.raw, c.env)
      if (!result.ok) {
        return result.response
      }

      c.set("humanAuth", result.auth)
      endAuthTiming?.()
      await next()
      const varied = varyPrivateResponseByCredentials(c.res)
      if (varied !== c.res) {
        c.res = undefined
        c.res = varied
      }
    } finally {
      endAuthTiming?.()
    }
  }
}

export function isAgentActor(actor: Pick<ApiCommunityActor, "kind">): boolean {
  return actor.kind === "bot" || actor.kind === "work_thread_machine"
}

export function requireCommunityActor(
  options: { allowInactiveBot?: boolean; allowWorkThreadMachine?: boolean } = {},
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
      const request = c.req.raw
      const authHeader = request.headers.get("Authorization")

      if (isMachineKeyBearer(authHeader)) {
        if (!options.allowWorkThreadMachine) {
          return Response.json(
            { error: "forbidden: not available to work threads" },
            { status: 403 },
          )
        }
        if (request.headers.has(COMMUNITY_BOT_ACTOR_HEADER)) {
          return Response.json(
            { error: "machine keys cannot select a bot" },
            { status: 403 },
          )
        }
        const workThreadId = request.headers.get(WORK_THREAD_HEADER)?.trim() ?? ""
        if (!workThreadId) {
          return Response.json(
            { error: "missing X-Work-Thread-Id header" },
            { status: 400 },
          )
        }
        const rawToken = extractBearerToken(authHeader)!
        const resolved = await resolveWorkThreadMachineActor(
          getPrimaryDb(c.env.DB),
          rawToken,
          workThreadId,
        )
        if (resolved.kind === "error") {
          return resolved.response
        }

        const unsupported = rejectUnknownCommunityContract(request, true)
        if (unsupported) {
          return unsupported
        }

        c.set("actor", {
          kind: "work_thread_machine",
          userId: resolved.actor.userId,
          ownerUserId: resolved.actor.ownerUserId,
          machineId: resolved.actor.machineId,
          workThreadId: resolved.actor.workThreadId,
        })
        endAuthTiming?.()
        await next()
        const varied = varyPrivateResponseByCredentials(c.res)
        if (varied !== c.res) {
          c.res = undefined
          c.res = varied
        }
        return
      }

      if (isRunnerKeyBearer(authHeader)) {
        if (request.headers.has(COMMUNITY_BOT_ACTOR_HEADER)) {
          return Response.json(
            { error: "runner keys cannot select another bot" },
            { status: 403 },
          )
        }

        const resolved = await resolveBotActor(getPrimaryDb(c.env.DB), authHeader, {
          allowInactive: options.allowInactiveBot,
        })
        if (resolved.kind === "error") {
          return resolved.response
        }
        if (resolved.kind === "not_bot") {
          return Response.json({ error: "invalid runner key" }, { status: 401 })
        }

        const unsupported = rejectUnknownCommunityContract(request, true)
        if (unsupported) {
          return unsupported
        }

        c.set("actor", {
          kind: "bot",
          userId: resolved.actor.botUserId,
          ownerUserId: resolved.actor.ownerUserId,
          machineId: resolved.actor.machineId,
          isActive: resolved.actor.isActive,
        })
        endAuthTiming?.()
        await next()
        const varied = varyPrivateResponseByCredentials(c.res)
        if (varied !== c.res) {
          c.res = undefined
          c.res = varied
        }
        return
      }

      const human = await authenticateHumanRequest(request, c.env)
      if (!human.ok) {
        return human.response
      }

      const selectedBotId = request.headers.get(COMMUNITY_BOT_ACTOR_HEADER)
      if (selectedBotId !== null) {
        const resolved = await resolveOwnedBotActor(
          getPrimaryDb(c.env.DB),
          selectedBotId,
          human.auth.userId,
          { allowInactive: options.allowInactiveBot },
        )
        if (resolved.kind === "error") {
          return varyPrivateResponseByCredentials(resolved.response)
        }
        c.set("actor", {
          kind: "bot",
          userId: resolved.actor.botUserId,
          ownerUserId: resolved.actor.ownerUserId,
          machineId: resolved.actor.machineId,
          isActive: resolved.actor.isActive,
          delegatedByUserId: human.auth.userId,
        })
      } else {
        c.set("actor", {
          kind: "human",
          userId: human.auth.userId,
          email: human.auth.email,
          isBot: human.auth.user.isBot,
        })
      }

      endAuthTiming?.()
      await next()
      const varied = varyPrivateResponseByCredentials(c.res)
      if (varied !== c.res) {
        c.res = undefined
        c.res = varied
      }
    } finally {
      endAuthTiming?.()
    }
  }
}

export function requireCookieHumanAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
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
        return appendCookiesToResponse(
          cookieHumanAuthError("UNAUTHORIZED", 401),
          buildClearAuthCookies(true),
        )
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
      endAuthTiming?.()
      await next()
      const varied = varyPrivateResponseByCredentials(c.res)
      if (varied !== c.res) {
        c.res = undefined
        c.res = varied
      }
    } finally {
      endAuthTiming?.()
    }
  }
}

export function optionalHumanAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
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

      endAuthTiming?.()
      await next()

      if (session.kind === "invalid") {
        const isHttps = new URL(request.url).protocol === "https:"
        const nextRes = appendCookiesToResponse(c.res, buildClearAuthCookies(isHttps))
        c.res = undefined
        c.res = nextRes
      }
    } finally {
      endAuthTiming?.()
    }
  }
}

export function requireAutomationManagementAuth(): MiddlewareHandler<AppEnv> {
  const humanMiddleware = requireHumanAuth()
  return async (c, next) => {
    if (c.req.raw.headers.has("Authorization")) {
      return Response.json({ error: "Sign in to manage access codes" }, { status: 401 })
    }
    return humanMiddleware(c, next)
  }
}

export {
  requireAutomationAuth,
  requireAutomationExpiryAuth,
  requireAutomationSetupAuth,
  requireDaemonAuth,
  requirePairingToken,
} from "./daemon-automation-auth"
