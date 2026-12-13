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
  resolveHumanSession,
} from "../services/session-auth"
import type { ApiHumanAuthContext, AppEnv } from "../types"
import {
  isCommunityMediaReadRequest,
  rejectUnknownCommunityContract,
  varyPrivateResponseByCredentials,
} from "./community-contract"

function isMachineKeyBearer(authHeader: string | null): boolean {
  return Boolean(
    authHeader?.startsWith("Bearer ") && authHeader.slice(7).trim().startsWith("cmk_"),
  )
}

function isRunnerKeyBearer(authHeader: string | null): boolean {
  return Boolean(
    authHeader?.startsWith("Bearer ") && authHeader.slice(7).trim().startsWith("crk_"),
  )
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
    await next()
    const varied = varyPrivateResponseByCredentials(c.res)
    if (varied !== c.res) {
      c.res = undefined
      c.res = varied
    }
  }
}

export function requireCommunityActor(
  options: { allowInactiveBot?: boolean; allowWorkThreadMachine?: boolean } = {},
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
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
      const rawToken = authHeader!.slice(7).trim()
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

    await next()
    const varied = varyPrivateResponseByCredentials(c.res)
    if (varied !== c.res) {
      c.res = undefined
      c.res = varied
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
