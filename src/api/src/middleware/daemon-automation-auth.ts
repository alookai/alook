import { AUTOMATION_SETUP_PERMISSIONS, AutomationPermissionPolicySchema, type AutomationPermission } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import type { MiddlewareHandler } from "hono"
import { hashAutomationSecret } from "../services/automation-crypto"
import { getPrimaryDb } from "../services/db"
import { wsDoFetch, type ApiWsDoEnv } from "../services/ws-do-client"
import type { ApiAutomationAuthContext, ApiAutomationSetupPermission, AppEnv } from "../types"
import { beginAuthTiming } from "./server-timing"

const AUTOMATION_BEARER_RE = /^Bearer (aac_[a-f0-9]{64})$/

function readAutomationSecret(request: Request): string | undefined {
  return AUTOMATION_BEARER_RE.exec(request.headers.get("Authorization") ?? "")?.[1]
}

export function requirePairingToken(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
      const authHeader = c.req.raw.headers.get("Authorization")
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return Response.json({ error: "missing Authorization header" }, { status: 401 })
      }
      const rawTokenId = authHeader.slice(7).trim()
      if (!rawTokenId.startsWith("cmt_")) {
        return Response.json({ error: "invalid pairing token" }, { status: 401 })
      }
      c.set("pairingToken", { rawTokenId })
      endAuthTiming?.()
      await next()
    } finally {
      endAuthTiming?.()
    }
  }
}

export function requireDaemonAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
      const authHeader = c.req.raw.headers.get("Authorization")
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        return Response.json(
          { error: "missing or malformed Authorization header" },
          { status: 401 },
        )
      }
      const raw = authHeader.slice(7).trim()
      if (!raw.startsWith("cmk_")) {
        return Response.json({ error: "invalid credential prefix" }, { status: 401 })
      }

      const db = getPrimaryDb(c.env.DB)
      const active = await withD1Retry(
        () => queries.communityMachine.findActiveCredentialByBearer(db, raw),
        { route: "community/daemon-auth:credential" },
      )
      if (!active) {
        return Response.json({ error: "credential revoked or unrecognized" }, { status: 401 })
      }

      c.set("daemonAuth", {
        userId: active.userId,
        machineId: active.machineId,
        credentialId: active.credentialId,
      })
      endAuthTiming?.()
      await next()
    } finally {
      endAuthTiming?.()
    }
  }
}

async function resolveAutomationPermissionContext(
  request: Request,
  env: ApiWsDoEnv & { DB: D1Database },
  permission: AutomationPermission,
): Promise<{ ok: true; context: ApiAutomationAuthContext } | { ok: false; response: Response }> {
  const secret = readAutomationSecret(request)
  if (!secret) {
    return {
      ok: false,
      response: Response.json({ error: "Invalid or unauthorized access code" }, { status: 401 }),
    }
  }

  let access: Awaited<ReturnType<typeof queries.automation.authenticateAccessCode>>
  try {
    access = await queries.automation.authenticateAccessCode(
      getPrimaryDb(env.DB),
      await hashAutomationSecret(secret),
      permission,
    )
  } catch {
    return {
      ok: false,
      response: Response.json(
        { error: "Automation authentication unavailable" },
        { status: 503, headers: { "Retry-After": "1" } },
      ),
    }
  }
  if (!access) {
    return {
      ok: false,
      response: Response.json({ error: "Invalid or unauthorized access code" }, { status: 401 }),
    }
  }

  const policy = AutomationPermissionPolicySchema.safeParse({
    permission,
    limit: access.limit,
    period: access.period,
  })
  if (!policy.success) {
    return {
      ok: false,
      response: Response.json({ error: "Automation policy unavailable" }, { status: 503 }),
    }
  }

  const beforeCreate = async (): Promise<Response | null> => {
    try {
      const res = await wsDoFetch(
        env,
        "/rate-limit/automation",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: permission,
            key: access.codeId,
            max: policy.data.limit,
            period: policy.data.period,
          }),
        },
        { type: "automation-limit" },
      )
      if (!res.ok) {
        void res.body?.cancel()
        return Response.json({ error: "Automation rate limiter unavailable" }, { status: 503 })
      }
      const result: unknown = await res.json()
      if (typeof result !== "object" || result === null || !("allowed" in result)) {
        return Response.json({ error: "Automation rate limiter unavailable" }, { status: 503 })
      }
      if (result.allowed === true) return null
      if (
        result.allowed === false
        && "retryAfterSec" in result
        && typeof result.retryAfterSec === "number"
        && Number.isFinite(result.retryAfterSec)
        && result.retryAfterSec > 0
      ) {
        return Response.json(
          { error: "Automation rate limit exceeded" },
          {
            status: 429,
            headers: { "Retry-After": String(Math.ceil(result.retryAfterSec)) },
          },
        )
      }
    } catch {
      // Fall through to fail-closed 503.
    }
    return Response.json({ error: "Automation rate limiter unavailable" }, { status: 503 })
  }

  return {
    ok: true,
    context: {
      userId: access.ownerId,
      beforeCreate,
    },
  }
}

function withNoStoreHeader(response: Response): Response {
  const nextRes = new Response(response.body, response)
  nextRes.headers.set("Cache-Control", "no-store")
  return nextRes
}

export function requireAutomationAuth(permission: AutomationPermission): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
      const resolved = await resolveAutomationPermissionContext(c.req.raw, c.env, permission)
      if (!resolved.ok) return resolved.response
      c.set("automationAuth", resolved.context)
      endAuthTiming?.()
      await next()
      const nextRes = withNoStoreHeader(c.res)
      c.res = undefined
      c.res = nextRes
    } finally {
      endAuthTiming?.()
    }
  }
}

export function requireAutomationSetupAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
      const contexts = new Map<ApiAutomationSetupPermission, ApiAutomationAuthContext>()
      for (const permission of AUTOMATION_SETUP_PERMISSIONS) {
        const resolved = await resolveAutomationPermissionContext(c.req.raw, c.env, permission)
        if (!resolved.ok) return resolved.response
        contexts.set(permission, resolved.context)
      }
      const first = contexts.get("server.create")!
      if ([...contexts.values()].some((context) => context.userId !== first.userId)) {
        return Response.json(
          { error: "Automation authorization changed; try again" },
          { status: 401 },
        )
      }
      c.set("automationSetupAuth", {
        userId: first.userId,
        beforeAction: (permission) => contexts.get(permission)!.beforeCreate(),
      })
      endAuthTiming?.()
      await next()
      const nextRes = withNoStoreHeader(c.res)
      c.res = undefined
      c.res = nextRes
    } finally {
      endAuthTiming?.()
    }
  }
}

export function requireAutomationExpiryAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const endAuthTiming = beginAuthTiming()
    try {
      const secret = readAutomationSecret(c.req.raw)
      if (!secret) {
        return Response.json({ error: "Invalid or unauthorized access code" }, { status: 401 })
      }
      try {
        c.set("automationExpiryAuth", {
          secretHash: await hashAutomationSecret(secret),
        })
      } catch {
        return Response.json({ error: "Automation expiration unavailable" }, { status: 503 })
      }
      endAuthTiming?.()
      await next()
    } finally {
      endAuthTiming?.()
    }
  }
}
