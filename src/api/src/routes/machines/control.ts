import {
  formatHandle,
  isKnownRuntimeId,
  MACHINE_ACCOUNTS_REQUEST_MAX_BYTES,
  MachineAccountsRequestSchema,
  makeRuntimeConfig,
  readBoundedJsonRequest,
  releaseVersionGte,
  resolveModelConfig,
  SELF_UPDATE_MIN_DAEMON_VERSION,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { OwnerAuthEnvelopeSchema } from "@alook/shared/owner-auth"
import { Hono, type Context } from "hono"
import { z } from "zod"
import { apiError } from "../../middleware/api-error"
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
import { parseOptionalValidatedJsonBody } from "../route-helpers"
import { buildMachinePairPayload } from "./core"

const OptionalOwnerAuthFieldSchema = z.preprocess(
  (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {}),
  z.object({ ownerAuth: OwnerAuthEnvelopeSchema.optional() }),
)

type OwnedMachine = NonNullable<
  Awaited<ReturnType<typeof queries.communityMachine.getMachineByIdForUser>>
>
type ErrorSpec = { code: string; message: string }

async function resolveOnlineMachine(
  c: Context<AppEnv>,
  offlineError: ErrorSpec = { code: "machine_offline", message: "This machine is offline." },
  primary = false,
): Promise<{ machine: OwnedMachine; machineId: string } | { response: Response }> {
  const human = c.get("humanAuth")!
  const machineId = c.req.param("id")
  if (!machineId) return { response: apiError(c, 400, "machine_id_required", "machine id is required") }
  const machine = await queries.communityMachine.getMachineByIdForUser(
    primary ? getPrimaryDb(c.env.DB) : getDb(c.env.DB),
    human.userId,
    machineId,
  )
  if (!machine) return { response: apiError(c, 404, "machine_not_found", "machine not found") }
  if (machine.status !== "online") {
    return { response: apiError(c, 409, offlineError.code, offlineError.message) }
  }
  return { machine, machineId }
}

function lifecycleCommandResponse(
  c: Context<AppEnv>,
  result: ApiMachineLifecyclePushResult,
  messages: {
    deliveryError: ErrorSpec
    unsupported: ErrorSpec
    offline: ErrorSpec
    ok?: { body: Record<string, unknown>; status?: 200 | 202 }
  },
): Response {
  if (result.deliveryError) {
    return apiError(c, 503, messages.deliveryError.code, messages.deliveryError.message)
  }
  if (result.sent === 0) {
    return result.unsupported > 0
      ? apiError(c, 409, messages.unsupported.code, messages.unsupported.message)
      : apiError(c, 409, messages.offline.code, messages.offline.message)
  }
  return c.json(messages.ok?.body ?? { dispatched: true }, messages.ok?.status ?? 200)
}

export const machineControlRoutes = new Hono<AppEnv>()
  .post("/:id/reconnect", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const id = c.req.param("id")
    if (!id) return apiError(c, 400, "machine_id_required", "machine id is required")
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
        recordAnalyticsEvent(c.env, {
          kind: "operation",
          name: "machine.enroll",
          actorId: human.userId,
          surface: "paywall",
          target: err.capacity.plan.id,
          outcome: "error",
          errorCode: "machine_limit_reached",
          durationMs: Date.now() - startedAt,
        })
        return c.json(
          { error: "Machine limit reached.", code: "machine_limit_reached", machineCapacity: err.capacity },
          409,
        )
      }
      if (err instanceof queries.productPlan.ProductEntitlementUnavailableError) {
        return apiError(c, 503, "machine_limit_unavailable", "Machine limit service unavailable.")
      }
      if (err instanceof Error && /not owned by user/.test(err.message)) {
        return apiError(c, 404, "machine_not_found", "machine not found")
      }
      throw err
    }
  })
  .post("/:id/refresh", requireHumanAuth(), async (c) => {
    const resolved = await resolveOnlineMachine(c)
    if ("response" in resolved) return resolved.response
    const result = await pushMachineRefresh(c.env, resolved.machineId)
    return lifecycleCommandResponse(c, result, {
      deliveryError: {
        code: "machine_restart_failed",
        message: "Couldn't restart Alook on this machine. Try again.",
      },
      unsupported: {
        code: "daemon_upgrade_required",
        message: "Update Alook on this machine before using remote restart.",
      },
      offline: { code: "machine_offline", message: "This machine is offline." },
    })
  })
  .post("/:id/reset-agents", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const machineId = c.req.param("id")
    if (!machineId) return apiError(c, 400, "machine_id_required", "machine id is required")
    const db = getDb(c.env.DB)

    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      human.userId,
      machineId,
    )
    if (!machine) return apiError(c, 404, "machine_not_found", "machine not found")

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
      return apiError(
        c,
        409,
        "machine_offline",
        "This machine is offline — reconnect it before resetting bots.",
      )
    }
    return c.json({ dispatched: resets.length }, 200)
  })
  .post("/:id/stop", requireHumanAuth(), async (c) => {
    const resolved = await resolveOnlineMachine(c)
    if ("response" in resolved) return resolved.response
    const result = await pushMachineStop(c.env, resolved.machineId)
    return lifecycleCommandResponse(c, result, {
      deliveryError: {
        code: "machine_disconnect_failed",
        message: "Couldn't disconnect this machine. Try again.",
      },
      unsupported: {
        code: "daemon_upgrade_required",
        message: "Update Alook on this machine before disconnecting remotely.",
      },
      offline: { code: "machine_offline", message: "This machine is offline." },
    })
  })
  .post("/:id/update", requireHumanAuth(), async (c) => {
    const offlineError: ErrorSpec = {
      code: "machine_offline",
      message: "This machine is offline — reconnect it before updating.",
    }
    const resolved = await resolveOnlineMachine(c, offlineError)
    if ("response" in resolved) return resolved.response
    if (!releaseVersionGte(resolved.machine.daemonVersion, SELF_UPDATE_MIN_DAEMON_VERSION)) {
      return apiError(
        c,
        409,
        "daemon_upgrade_required",
        "Update Alook on this machine manually before using remote updates.",
      )
    }
    const [parsedBody, bodyErr] = await parseOptionalValidatedJsonBody(
      c.req.raw,
      OptionalOwnerAuthFieldSchema,
      "invalid ownerAuth",
      { invalidJsonError: "invalid json" },
    )
    if (bodyErr) return bodyErr
    const result = await pushMachineUpdate(c.env, resolved.machineId, parsedBody?.ownerAuth)
    if (result.deliveryError) {
      return apiError(
        c,
        503,
        "machine_update_failed",
        "Couldn't start the update on this machine. Try again.",
      )
    }
    if (result.sent === 0) return apiError(c, 409, offlineError.code, offlineError.message)
    return c.json({ dispatched: true }, 200)
  })
  .post(
    "/:id/runtimes/:runtimeId/update",
    async (c, next) => {
      const token = /^\s*Bearer\s+(\S+)/i.exec(c.req.raw.headers.get("Authorization") ?? "")?.[1]
      if (token && (token.startsWith("cmk_") || token.startsWith("crk_"))) {
        return apiError(c, 403, "human_session_required", "forbidden: owner human session required")
      }
      await next()
    },
    requireHumanAuth(),
    async (c) => {
      const human = c.get("humanAuth")!
      if (human.user.isBot) {
        return apiError(c, 403, "bots_cannot_update_runtimes", "Bots can't update AI agents.")
      }
      const runtimeId = c.req.param("runtimeId")
      if (!c.req.param("id")) return apiError(c, 400, "machine_id_required", "machine id is required")
      if (!runtimeId || !isKnownRuntimeId(runtimeId)) {
        return apiError(c, 400, "unsupported_runtime", "Unsupported AI agent.")
      }

      const offlineError: ErrorSpec = {
        code: "machine_offline",
        message: "This machine is offline — reconnect it before updating.",
      }
      const resolved = await resolveOnlineMachine(c, offlineError)
      if ("response" in resolved) return resolved.response
      const runtime = resolved.machine.availableRuntimes.find((entry) => entry.id === runtimeId)
      if (!runtime) {
        return apiError(c, 404, "runtime_not_found", "This AI agent isn't installed on this machine.")
      }
      if (runtime.updateCapability && runtime.updateCapability !== "supported") {
        return apiError(
          c,
          409,
          "runtime_update_unsupported",
          "This AI agent can't be updated automatically.",
        )
      }

      const [parsedBody, bodyErr] = await parseOptionalValidatedJsonBody(
        c.req.raw,
        OptionalOwnerAuthFieldSchema,
        "invalid ownerAuth",
        { invalidJsonError: "invalid json" },
      )
      if (bodyErr) return bodyErr

      const result = await pushMachineRuntimeUpdate(c.env, resolved.machineId, runtimeId, parsedBody?.ownerAuth)
      return lifecycleCommandResponse(c, result, {
        deliveryError: {
          code: "runtime_update_failed",
          message: "Couldn't start the AI agent update. Try again.",
        },
        unsupported: {
          code: "daemon_upgrade_required",
          message: "Update Alook on this machine before updating AI agents remotely.",
        },
        offline: offlineError,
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
        return apiError(c, 429, "rate_limited", "Too many requests. Try again shortly.", undefined, {
          "Retry-After": String(rate.retryAfterSec),
        })
      }
      const input = await readBoundedJsonRequest(c.req.raw, MACHINE_ACCOUNTS_REQUEST_MAX_BYTES)
      const payload = MachineAccountsRequestSchema.safeParse(input.ok ? input.value : null)
      if (!payload.success) return apiError(c, 400, "invalid_request", "invalid machine accounts request")
      const resolved = await resolveOnlineMachine(
        c,
        { code: "machine_offline", message: "This machine is offline." },
        true,
      )
      if ("response" in resolved) return resolved.response
      const result = await pushMachineManageCommand(
        c.env,
        resolved.machineId,
        "accounts",
        "accounts:manage",
        { type: "accounts:manage", ...payload.data },
      )
      return lifecycleCommandResponse(c, result, {
        deliveryError: { code: "accounts_unavailable", message: "Accounts service unavailable." },
        unsupported: {
          code: "daemon_update_required",
          message: "Update Alook on this machine to manage accounts.",
        },
        offline: { code: "machine_offline", message: "This machine is offline." },
        ok: { body: { dispatched: true, requestId: payload.data.requestId }, status: 202 },
      })
    },
  )
