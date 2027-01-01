import { COMMUNITY_BOT_ACTOR_HEADER } from "@alook/shared"
import { queries } from "@alook/shared/db"
import type { Context, MiddlewareHandler, Next } from "hono"
import { apiErrorResponse } from "../services/api-error"
import { hashAutomationSecret } from "../services/automation-crypto"
import {
  resolveBotActor,
  resolveOwnedBotActor,
} from "../services/bot-auth"
import { getPrimaryDb } from "../services/db"
import { runWithRequestMediaEdge } from "../services/member-dto"
import { checkRateLimit, type ApiRateLimitEnv } from "../services/rate-limit"
import {
  API_SESSION_ACCOUNT_HEADER,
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

const BEARER_TOKEN_RE = /^\s*Bearer\s+(\S+)\s*$/i
const SDK_ACCESS_CODE_RE = /^aac_[a-f0-9]{64}$/
const COMMUNITY_API_PREFIX = "/api/community/"
const SDK_WRITE_DOMAINS = new Set(["users", "channels", "messages", "friends", "pages", "memes"])
const SDK_READ_ONLY_DOMAINS = new Set([
  "servers", "schedule", "machines", "bots", "runtimes", "channel-ref", "share-image",
])
const SDK_READ_ONLY_POST_PATHS = new Set(["messages/batch", "messages/tags/batch", "channels/participants/batch"])
const SDK_FORBIDDEN_REL_RE = new RegExp(
  "^(?:"
    + "users/me/account-deletion(?:$|/)"
    + "|servers/[^/]+/invites(?:$|/)"
    + "|friends/[^/]+/owner-decision(?:$|/)"
    + "|bots/[^/]+/(?:audit-log|webhooks/[^/]+/(?:im-qr|deliveries))(?:$|/)"
    + "|channels/[^/]+/attachments/[^/]+/preview-token(?:$|/)"
    + "|pages/[^/]+/(?:share|viewer-token|send)(?:$|/)"
    + ")",
  "i",
)

export function resolveSdkRouteAccess(
  method: string,
  rawPathname: string,
): "sdk.read" | "sdk.write" | null {
  if (rawPathname.includes("//") || rawPathname.includes("\\") || /%(?:2f|5c|2e)/i.test(rawPathname)) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return null
  }
  if (!decoded.startsWith(COMMUNITY_API_PREFIX)) return null
  const rel = decoded.slice(COMMUNITY_API_PREFIX.length).replace(/\/+$/, "")
  if (!rel || /(?:^|\/)\.\.?(?:\/|$)/.test(rel) || SDK_FORBIDDEN_REL_RE.test(rel)) return null
  const domain = rel.split("/", 1)[0]!
  const upper = method.toUpperCase()
  if (upper === "GET" || upper === "HEAD" || (upper === "POST" && SDK_READ_ONLY_POST_PATHS.has(rel))) {
    return SDK_WRITE_DOMAINS.has(domain) || SDK_READ_ONLY_DOMAINS.has(domain) ? "sdk.read" : null
  }
  if (
    ((upper === "DELETE" || upper === "PATCH") && /^channels\/[^/]+$/i.test(rel))
    || /^channels\/[^/]+\/(?:permissions|posters|members|participants)(?:$|\/)/i.test(rel)
  ) {
    return null
  }
  return SDK_WRITE_DOMAINS.has(domain) ? "sdk.write" : null
}

function sdkAuthErrorResponse(
  error: string,
  status: number,
  code: string,
  extraHeaders?: Record<string, string>,
): Response {
  return apiErrorResponse(status, code, error, undefined, {
    "Cache-Control": "private, no-store, max-age=0",
    Vary: "Cookie, Authorization",
    ...extraHeaders,
  })
}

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

export async function authenticateSdkBearerRequest(
  request: Request,
  env: ApiRateLimitEnv & { DB: D1Database },
  requiredScope: "sdk.read" | "sdk.write" | null,
): Promise<
  | { ok: true; auth: ApiHumanAuthContext; codeId: string; canWrite: boolean }
  | { ok: false; response: Response }
> {
  const token = extractBearerToken(request.headers.get("Authorization"))
  if (!token || !SDK_ACCESS_CODE_RE.test(token)) {
    return { ok: false, response: sdkAuthErrorResponse("invalid access code", 401, "invalid_access_code") }
  }
  if (!requiredScope) {
    return {
      ok: false,
      response: sdkAuthErrorResponse("forbidden: endpoint requires sign-in session", 403, "session_required"),
    }
  }
  let access: Awaited<ReturnType<typeof queries.automation.authenticateSdkAccessCode>>
  try {
    access = await queries.automation.authenticateSdkAccessCode(
      getPrimaryDb(env.DB),
      await hashAutomationSecret(token),
    )
  } catch {
    return {
      ok: false,
      response: sdkAuthErrorResponse("session validation failed", 503, "service_unavailable", { "Retry-After": "1" }),
    }
  }
  if (!access) {
    return { ok: false, response: sdkAuthErrorResponse("invalid access code", 401, "invalid_access_code") }
  }
  const allowed = requiredScope === "sdk.read" ? access.canRead : access.canWrite
  if (!allowed) {
    return {
      ok: false,
      response: sdkAuthErrorResponse(`forbidden: ${requiredScope} required`, 403, "insufficient_scope"),
    }
  }
  const requestedAccountId = request.headers.get(API_SESSION_ACCOUNT_HEADER)?.trim()
  if (requestedAccountId && requestedAccountId !== access.userId) {
    return {
      ok: false,
      response: sdkAuthErrorResponse("Request account no longer matches session", 409, "account_mismatch", {
        [API_SESSION_ACCOUNT_MISMATCH_HEADER]: "1",
      }),
    }
  }
  const rate = requiredScope === "sdk.read"
    ? await checkRateLimit(env, "sdk:read", access.codeId)
    : await checkRateLimit(env, "sdk:write", access.codeId)
  if (!rate.allowed) {
    return {
      ok: false,
      response: sdkAuthErrorResponse("SDK rate limit exceeded", 429, "rate_limited", {
        "Retry-After": String(rate.retryAfterSec),
      }),
    }
  }
  return {
    ok: true,
    auth: { userId: access.userId, email: access.email, user: { isBot: false } },
    codeId: access.codeId,
    canWrite: access.canWrite,
  }
}

function cookieHumanAuthError(error: string, status: number, code: string): Response {
  return apiErrorResponse(status, code, error, undefined, {
    "Cache-Control": "no-store, max-age=0",
    ...(status === 503 ? { "Retry-After": "1" } : {}),
  })
}

export function appendCookiesToResponse(response: Response, cookies: readonly string[]): Response {
  if (cookies.length === 0) return response
  const next = new Response(response.body, response)
  for (const cookie of cookies) {
    next.headers.append("Set-Cookie", cookie)
  }
  return next
}

function accountMismatchResponse(): Response {
  const response = apiErrorResponse(
    409,
    "account_mismatch",
    "Request account no longer matches session",
    undefined,
    { [API_SESSION_ACCOUNT_MISMATCH_HEADER]: "1" },
  )
  return varyPrivateResponseByCredentials(response)
}

async function runNextWithVary(c: Context<AppEnv>, next: Next, endAuthTiming?: (() => void) | null) {
  endAuthTiming?.()
  const human = c.get("humanAuth")
  const actor = c.get("actor")
  const isRealHuman = Boolean((human && !human.user.isBot) || (actor?.kind === "human" && !actor.isBot))
  if (isRealHuman) {
    await runWithRequestMediaEdge(c.env.MEDIA_SIGNING_SECRET, () => next())
  } else {
    await next()
  }
  const varied = varyPrivateResponseByCredentials(c.res)
  if (varied !== c.res) {
    c.res = undefined
    c.res = varied
  }
}

export async function authenticateHumanRequest(
  request: Request,
  env: ApiRateLimitEnv & { DB: D1Database; BETTER_AUTH_SECRET?: string },
): Promise<
  | { ok: true; auth: ApiHumanAuthContext; isSdk: boolean }
  | { ok: false; response: Response }
> {
  const authHeader = request.headers.get("Authorization")
  if (authHeader?.startsWith("Bearer al_") || authHeader?.startsWith("Bearer adr_")) {
    return { ok: false, response: sdkAuthErrorResponse("invalid token", 401, "invalid_token") }
  }

  const unsupported = rejectUnknownCommunityContract(request, false)
  if (unsupported) {
    return { ok: false, response: unsupported }
  }

  if (authHeader !== null) {
    const sdk = await authenticateSdkBearerRequest(
      request,
      env,
      resolveSdkRouteAccess(request.method, new URL(request.url).pathname),
    )
    return sdk.ok ? { ok: true, auth: sdk.auth, isSdk: true } : sdk
  }

  const disableCookieCache = !isCommunityMediaReadRequest(request)

  const session = await resolveHumanSession(request, {
    primaryDb: getPrimaryDb(env.DB),
    secret: env.BETTER_AUTH_SECRET,
    disableCookieCache,
  })

  if (session.kind === "error") {
    return {
      ok: false,
      response: Response.json(
        { error: "session validation failed" },
        { status: 503, headers: { "Retry-After": "1" } },
      ),
    }
  }
  if (session.kind === "none") {
    return {
      ok: false,
      response: apiErrorResponse(401, "unauthorized", "unauthorized"),
    }
  }
  if (session.kind === "invalid") {
    const response = apiErrorResponse(401, "session_invalid", "session no longer valid")
    const isHttps = new URL(request.url).protocol === "https:"
    for (const cookie of buildClearAuthCookies(isHttps)) {
      response.headers.append("Set-Cookie", cookie)
    }
    return { ok: false, response }
  }
  if (session.kind === "account-mismatch") {
    return { ok: false, response: accountMismatchResponse() }
  }

  return {
    ok: true,
    isSdk: false,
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
        return apiErrorResponse(403, "machine_key_forbidden", "forbidden: not available to work threads")
      }
      if (c.req.raw.headers.has(COMMUNITY_BOT_ACTOR_HEADER)) {
        return apiErrorResponse(403, "bot_selection_unsupported", "bot selection is not supported by this endpoint")
      }

      const result = await authenticateHumanRequest(c.req.raw, c.env)
      if (!result.ok) {
        return result.response
      }

      c.set("humanAuth", result.auth)
      await runNextWithVary(c, next, endAuthTiming)
    } finally {
      endAuthTiming?.()
    }
  }
}

export function isAgentActor(actor: Pick<ApiCommunityActor, "kind">): boolean {
  return actor.kind === "bot"
}

export function delegatedBotForbiddenResponse(): Response {
  return varyPrivateResponseByCredentials(
    Response.json(
      {
        error: "delegated bot actor is not allowed on this route",
        code: "DELEGATED_BOT_FORBIDDEN",
      },
      { status: 403 },
    ),
  )
}

export function requireCommunityActor(
  options: { allowInactiveBot?: boolean; allowDelegatedHuman?: boolean } = {},
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
      const request = c.req.raw
      const authHeader = request.headers.get("Authorization")

      if (isMachineKeyBearer(authHeader)) {
        return apiErrorResponse(
          403,
          "machine_key_forbidden",
          "forbidden: machine keys are not accepted by this endpoint",
        )
      }

      if (isRunnerKeyBearer(authHeader)) {
        if (request.headers.has(COMMUNITY_BOT_ACTOR_HEADER)) {
          return apiErrorResponse(
            403,
            "runner_key_bot_selection_forbidden",
            "runner keys cannot select another bot",
          )
        }

        const resolved = await resolveBotActor(getPrimaryDb(c.env.DB), authHeader, {
          allowInactive: options.allowInactiveBot,
        })
        if (resolved.kind === "error") {
          return resolved.response
        }
        if (resolved.kind === "not_bot") {
          return apiErrorResponse(401, "runner_key_invalid", "invalid runner key")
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
        await runNextWithVary(c, next, endAuthTiming)
        return
      }

      if (request.headers.has(COMMUNITY_BOT_ACTOR_HEADER) && !options.allowDelegatedHuman) {
        return delegatedBotForbiddenResponse()
      }

      const human = await authenticateHumanRequest(request, c.env)
      if (!human.ok) {
        return human.response
      }

      const selectedBotId = request.headers.get(COMMUNITY_BOT_ACTOR_HEADER)
      if (selectedBotId !== null) {
        if (human.isSdk) {
          return delegatedBotForbiddenResponse()
        }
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
          ...(human.isSdk ? { isSdk: true } : {}),
        })
      }

      await runNextWithVary(c, next, endAuthTiming)
    } finally {
      endAuthTiming?.()
    }
  }
}

export function requireCookieHumanAuth(
  options: { methods?: readonly string[] } = {},
): MiddlewareHandler<AppEnv> {
  const allowedMethods = new Set(
    (options.methods ?? ["POST"]).map((method) => method.toUpperCase()),
  )
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
      const request = c.req.raw
      if (request.headers.has(COMMUNITY_BOT_ACTOR_HEADER)) {
        return apiErrorResponse(403, "bot_selection_unsupported", "bot selection is not supported by this endpoint")
      }

      if (!allowedMethods.has(request.method.toUpperCase()) || !isCookieHumanSameOrigin(request)) {
        return cookieHumanAuthError("FORBIDDEN", 403, "forbidden")
      }
      if (request.headers.has("Authorization")) {
        return cookieHumanAuthError("UNAUTHORIZED", 401, "unauthorized")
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
        return cookieHumanAuthError("SESSION_VALIDATION_FAILED", 503, "service_unavailable")
      }
      if (session.kind === "none") {
        return cookieHumanAuthError("UNAUTHORIZED", 401, "unauthorized")
      }
      if (session.kind === "invalid") {
        return appendCookiesToResponse(
          cookieHumanAuthError("UNAUTHORIZED", 401, "unauthorized"),
          buildClearAuthCookies(true),
        )
      }
      if (session.kind === "account-mismatch") {
        return accountMismatchResponse()
      }

      c.set("humanAuth", {
        userId: session.user.id,
        email: session.user.email,
        user: { isBot: false },
      })
      await runNextWithVary(c, next, endAuthTiming)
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
        return apiErrorResponse(403, "bot_selection_unsupported", "bot selection is not supported by this endpoint")
      }

      const disableCookieCache = !isCommunityMediaReadRequest(request)
      const session = await resolveHumanSession(request, {
        primaryDb: getPrimaryDb(c.env.DB),
        secret: c.env.BETTER_AUTH_SECRET,
        disableCookieCache,
      })

      if (session.kind === "account-mismatch") {
        return accountMismatchResponse()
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
      return apiErrorResponse(401, "session_required", "Sign in to manage access codes")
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
