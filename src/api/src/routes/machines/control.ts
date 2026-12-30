import {
  formatHandle,
  isKnownRuntimeId,
  MACHINE_ACCOUNTS_REQUEST_MAX_BYTES,
  MachineAccountsRequestSchema,
  type MachineAccountsErrorCode,
  makeRuntimeConfig,
  readBoundedJsonRequest,
  releaseVersionGte,
  resolveModelConfig,
  SELF_UPDATE_MIN_DAEMON_VERSION,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { OwnerAuthEnvelopeSchema, type OwnerAuthEnvelope } from "@alook/shared/owner-auth"
import { Hono, type Context } from "hono"
import { requireCookieHumanAuth, requireHumanAuth } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
import {
  pushBatchResetToMachine,
  pushMachineManageCommand,
  pushMachineRefresh,
  pushMachineRuntimeUpdate,
  pushMachineStop,
  pushMachineUpdate,
  type ApiMachineLifecyclePushResult,
} from "../../services/bot-push"
import { getDb, getPrimaryDb } from "../../services/db"
import { generateApiId } from "../../services/member-dto"
import { checkRateLimit } from "../../services/rate-limit"
import type { AppEnv } from "../../types"
import { buildMachinePairPayload } from "./core"

type OwnedMachine = NonNullable<
  Awaited<ReturnType<typeof queries.communityMachine.getMachineByIdForUser>>
>
type ErrorBody = string | { error: string; code?: string }
const toErrorBody = (body: ErrorBody) => (typeof body === "string" ? { error: body } : body)
const accountsErr = (code: MachineAccountsErrorCode) => ({ error: code, code })

async function resolveOnlineMachine(
  c: Context<AppEnv>,
  offlineBody: ErrorBody = "This machine is offline.",
  primary = false,
): Promise<{ machine: OwnedMachine; machineId: string } | { response: Response }> {
  const human = c.get("humanAuth")!
  const machineId = c.req.param("id")
  if (!machineId) return { response: c.json({ error: "machine id is required" }, 400) }
  const machine = await queries.communityMachine.getMachineByIdForUser(
    primary ? getPrimaryDb(c.env.DB) : getDb(c.env.DB),
    human.userId,
    machineId,
  )
  if (!machine) return { response: c.json({ error: "machine not found" }, 404) }
  if (machine.status !== "online") return { response: c.json(toErrorBody(offlineBody), 409) }
  return { machine, machineId }
}

function lifecycleCommandResponse(
  c: Context<AppEnv>,
  result: ApiMachineLifecyclePushResult,
  messages: {
    deliveryError: ErrorBody
    unsupported: { error: string; code?: string }
    offline: ErrorBody
    ok?: { body: Record<string, unknown>; status?: 200 | 202 }
  },
): Response {
  if (result.deliveryError) return c.json(toErrorBody(messages.deliveryError), 503)
  if (result.sent === 0) {
    return result.unsupported > 0
      ? c.json(messages.unsupported, 409)
      : c.json(toErrorBody(messages.offline), 409)
  }
  return c.json(messages.ok?.body ?? { dispatched: true }, messages.ok?.status ?? 200)
}

export const machineControlRoutes = new Hono<AppEnv>()
  .post("/:id/reconnect", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const id = c.req.param("id")
    if (!id) return c.json({ error: "machine id is required" }, 400)
    const db = getPrimaryDb(c.env.DB)
    const startedAt = Date.now()

    try {
      const token = await queries.communityMachine.createReconnectPairingToken(db, human.userId, id)
      recordAnalyticsEvent(c.env, {
        kind: "operation",
        name: "machine.enroll",
        actorId: human.userId,
        surface: "reconnect",
        outcome: "ok",
        durationMs: Date.now() - startedAt,
      })
      return c.json(buildMachinePairPayload(token, c.env), 200)
    } catch (err) {
      if (err instanceof queries.productPlan.MachineLimitReachedError) {
        recordAnalyticsEvent(c.env, { kind: "operation", name: "machine.enroll", actorId: human.userId, surface: "paywall", target: err.capacity.plan.id, outcome: "error", errorCode: "machine_limit_reached", durationMs: Date.now() - startedAt })
        return c.json({ error: "MACHINE_LIMIT_REACHED", machineCapacity: err.capacity }, 409)
      }
      if (err instanceof queries.productPlan.ProductEntitlementUnavailableError) {
        return c.json({ error: "MACHINE_LIMIT_UNAVAILABLE" }, 503)
      }
      if (err instanceof Error && /not owned by user/.test(err.message)) {
        return c.json({ error: "machine not found" }, 404)
      }
      throw err
    }
  })
  .post("/:id/refresh", requireHumanAuth(), async (c) => {
    const resolved = await resolveOnlineMachine(c)
    if ("response" in resolved) return resolved.response
    const result = await pushMachineRefresh(c.env, resolved.machineId)
    return lifecycleCommandResponse(c, result, {
      deliveryError: "Couldn't restart Alook on this machine. Try again.",
      unsupported: { error: "Update Alook on this machine before using remote restart." },
      offline: "This machine is offline.",
    })
  })
  .post("/:id/reset-agents", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const machineId = c.req.param("id")
    if (!machineId) return c.json({ error: "machine id is required" }, 400)
    const db = getDb(c.env.DB)

    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      human.userId,
      machineId,
    )
    if (!machine) return c.json({ error: "machine not found" }, 404)

    const bots = await queries.communityBot.listBotsForMachine(db, machineId)
    if (bots.length === 0) return c.json({ dispatched: 0 }, 200)

    const resets = bots.map((bot) => ({
      agentId: bot.id,
      config: makeRuntimeConfig({
        runtime: bot.runtime,
        model: resolveModelConfig(bot.modelName),
        reasoningEffort: bot.reasoningEffort ?? undefined,
        runtimeConfigRevision: bot.runtimeConfigRevision,
        agentName: bot.name,
        agentHandle: `@${formatHandle(bot.name, bot.discriminator)}`,
      }),
      launchId: generateApiId(),
    }))

    const { sent } = await pushBatchResetToMachine(c.env, machineId, resets)
    if (sent === 0) {
      return c.json(
        { error: "This machine is offline — reconnect it before resetting bots." },
        409,
      )
    }
    return c.json({ dispatched: resets.length }, 200)
  })
  .post("/:id/stop", requireHumanAuth(), async (c) => {
    const resolved = await resolveOnlineMachine(c)
    if ("response" in resolved) return resolved.response
    const result = await pushMachineStop(c.env, resolved.machineId)
    return lifecycleCommandResponse(c, result, {
      deliveryError: "Couldn't disconnect this machine. Try again.",
      unsupported: { error: "Update Alook on this machine before disconnecting remotely." },
      offline: "This machine is offline.",
    })
  })
  .post("/:id/update", requireHumanAuth(), async (c) => {
    const offlineMessage = "This machine is offline — reconnect it before updating."
    const resolved = await resolveOnlineMachine(c, offlineMessage)
    if ("response" in resolved) return resolved.response
    if (!releaseVersionGte(resolved.machine.daemonVersion, SELF_UPDATE_MIN_DAEMON_VERSION)) {
      return c.json(
        { error: "Update Alook on this machine manually before using remote updates." },
        409,
      )
    }
    let ownerAuth: OwnerAuthEnvelope | undefined
    const rawBodyText = await c.req.text().catch(() => "")
    if (rawBodyText.trim().length > 0) {
      let rawBody: unknown
      try { rawBody = JSON.parse(rawBodyText) } catch {
        return c.json({ error: "invalid json" }, 400)
      }
      const rawAuth = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>).ownerAuth
        : undefined
      if (rawAuth !== undefined) {
        const parsedAuth = OwnerAuthEnvelopeSchema.safeParse(rawAuth)
        if (!parsedAuth.success) return c.json({ error: "invalid ownerAuth" }, 400)
        ownerAuth = parsedAuth.data
      }
    }
    const result = await pushMachineUpdate(c.env, resolved.machineId, ownerAuth)
    if (result.deliveryError) return c.json({ error: "Couldn't start the update on this machine. Try again." }, 503)
    if (result.sent === 0) return c.json({ error: offlineMessage }, 409)
    return c.json({ dispatched: true }, 200)
  })
  .post(
    "/:id/runtimes/:runtimeId/update",
    async (c, next) => {
      const token = /^\s*Bearer\s+(\S+)/i.exec(c.req.raw.headers.get("Authorization") ?? "")?.[1]
      if (token && (token.startsWith("cmk_") || token.startsWith("crk_"))) {
        return c.json({ error: "forbidden: owner human session required" }, 403)
      }
      await next()
    },
    requireHumanAuth(),
    async (c) => {
      const human = c.get("humanAuth")!
      if (human.user.isBot) {
        return c.json({ error: "Bots can't update AI agents." }, 403)
      }
      const runtimeId = c.req.param("runtimeId")
      if (!c.req.param("id")) return c.json({ error: "machine id is required" }, 400)
      if (!runtimeId || !isKnownRuntimeId(runtimeId)) {
        return c.json({ error: "Unsupported AI agent.", code: "UNSUPPORTED_RUNTIME" }, 400)
      }

      const offlineMessage = "This machine is offline — reconnect it before updating."
      const resolved = await resolveOnlineMachine(c, offlineMessage)
      if ("response" in resolved) return resolved.response
      const runtime = resolved.machine.availableRuntimes.find((entry) => entry.id === runtimeId)
      if (!runtime) {
        return c.json({ error: "This AI agent isn't installed on this machine.", code: "RUNTIME_NOT_FOUND" }, 404)
      }
      if (runtime.updateCapability && runtime.updateCapability !== "supported") {
        return c.json(
          { error: "This AI agent can't be updated automatically.", code: "RUNTIME_UPDATE_UNSUPPORTED" },
          409,
        )
      }

      let ownerAuth: OwnerAuthEnvelope | undefined
      const rawBodyText = await c.req.text().catch(() => "")
      if (rawBodyText.trim().length > 0) {
        let rawBody: unknown
        try { rawBody = JSON.parse(rawBodyText) } catch {
          return c.json({ error: "invalid json" }, 400)
        }
        const rawAuth = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>).ownerAuth
          : undefined
        if (rawAuth !== undefined) {
          const parsedAuth = OwnerAuthEnvelopeSchema.safeParse(rawAuth)
          if (!parsedAuth.success) return c.json({ error: "invalid ownerAuth" }, 400)
          ownerAuth = parsedAuth.data
        }
      }

      const result = await pushMachineRuntimeUpdate(c.env, resolved.machineId, runtimeId, ownerAuth)
      return lifecycleCommandResponse(c, result, {
        deliveryError: "Couldn't start the AI agent update. Try again.",
        unsupported: {
          error: "Update Alook on this machine before updating AI agents remotely.",
          code: "DAEMON_UPDATE_REQUIRED",
        },
        offline: offlineMessage,
      })
    },
  )
  .post(
    "/:id/accounts",
    async (c, next) => {
      await next()
      if (!c.res.headers.get("Cache-Control")?.includes("no-store")) {
        const headers = new Headers(c.res.headers)
        headers.set("Cache-Control", "no-store")
        c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers })
      }
    },
    requireCookieHumanAuth(),
    async (c) => {
      const rate = await checkRateLimit(c.env, "community:machine_accounts", c.get("humanAuth")!.userId)
      if (!rate.allowed) {
        return c.json(accountsErr("RATE_LIMITED"), 429, { "Retry-After": String(rate.retryAfterSec) })
      }
      const input = await readBoundedJsonRequest(c.req.raw, MACHINE_ACCOUNTS_REQUEST_MAX_BYTES)
      const payload = MachineAccountsRequestSchema.safeParse(input.ok ? input.value : null)
      if (!payload.success) return c.json(accountsErr("INVALID_REQUEST"), 400)
      const resolved = await resolveOnlineMachine(c, accountsErr("MACHINE_OFFLINE"), true)
      if ("response" in resolved) return resolved.response
      const result = await pushMachineManageCommand(
        c.env,
        resolved.machineId,
        "accounts",
        "accounts:manage",
        { type: "accounts:manage", ...payload.data },
      )
      return lifecycleCommandResponse(c, result, {
        deliveryError: accountsErr("ACCOUNTS_UNAVAILABLE"),
        unsupported: accountsErr("DAEMON_UPDATE_REQUIRED"),
        offline: accountsErr("MACHINE_OFFLINE"),
        ok: { body: { dispatched: true, requestId: payload.data.requestId }, status: 202 },
      })
    },
  )
