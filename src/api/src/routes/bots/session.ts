import {
  assertNever,
  CommunityAgentNapRequestSchema,
  DiagnosticReportCreateRequestSchema,
  formatHandle,
  LOCAL_TRIGGERS_REQUEST_MAX_BYTES,
  LocalTriggerRequestSchema,
  makeRuntimeConfig,
  PII_REQUEST_MAX_BYTES,
  PiiRequestSchema,
  readBoundedJsonRequest,
  resolveModelConfig,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { flattenError } from "zod"
import {
  requireCommunityActor,
  requireCookieHumanAuth,
  requireHumanAuth,
} from "../../middleware/auth"
import { validateJson } from "../../middleware/validation"
import { pushMachineManageCommand, waitForLocalTriggersOnMachine } from "../../services/bot-push"
import {
  pushAgentNapToMachine,
  pushAgentResetToMachine,
  diagOwnerAuthKvKey,
  pushDiagnosticReportToMachine,
} from "../../services/bot-push-commands"
import { getDb, getPrimaryDb } from "../../services/db"
import { checkRateLimit } from "../../services/rate-limit"
import { generateApiId } from "../../services/member-dto"
import {
  projectOwnerDiagnosticReport,
  type ApiOwnerDiagnosticReportSource,
} from "../../services/misc-domain"
import type { AppEnv } from "../../types"
import { requireBotActor } from "../route-helpers"

function diagnosticEnvelope(
  delivery: "accepted" | "unknown",
  report: ApiOwnerDiagnosticReportSource,
  nowMs: number,
  status: 200 | 202,
): Response {
  return Response.json(
    {
      delivery,
      report: projectOwnerDiagnosticReport(report, nowMs),
    },
    { status },
  )
}

export const botsSessionRoutes = new Hono<AppEnv>()
  .post("/me/nap", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const { userId: botUserId, machineId } = gate.bot

    const db = getDb(c.env.DB)

    let raw: unknown
    try {
      raw = await c.req.raw.json()
    } catch {
      return c.json({ error: "invalid JSON body" }, 400)
    }
    const parsed = CommunityAgentNapRequestSchema.safeParse(raw)
    if (!parsed.success) {
      return c.json(
        { error: "invalid nap request", details: flattenError(parsed.error) },
        400,
      )
    }

    const wakeCtx = await withD1Retry(
      () => queries.communityBot.getBotWakeContext(db, botUserId),
      { route: "community/bots/me/nap:wake-context" },
    )
    if (wakeCtx.state !== "ready") {
      return c.json({ error: wakeCtx.state }, 409)
    }

    const config = makeRuntimeConfig({
      runtime: wakeCtx.runtime,
      model: resolveModelConfig(wakeCtx.modelName),
      reasoningEffort: wakeCtx.reasoningEffort ?? undefined,
      runtimeConfigRevision: wakeCtx.runtimeConfigRevision,
      agentName: wakeCtx.name,
      agentHandle: `@${formatHandle(wakeCtx.name, wakeCtx.discriminator)}`,
    })
    const { sent } = await pushAgentNapToMachine(c.env, machineId, {
      agentId: botUserId,
      config,
      launchId: generateApiId(),
      handoff: parsed.data.handoff,
    })
    if (sent === 0) {
      return c.json({ error: "This machine is offline — reconnect it to restart this bot." }, 409)
    }

    return c.json({ napped: true }, 200)
  })
  .post("/:id/reset-session", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const id = c.req.param("id")
    const db = getDb(c.env.DB)

    const bot = await withD1Retry(
      () => queries.communityBot.getBotOwnedBy(db, id, authUser.userId),
      { route: "community/bots/reset-session:bot" },
    )
    if (!bot) return c.json({ error: "bot not found" }, 404)
    if (!bot.machineId) return c.json({ error: "bot has no active binding" }, 409)

    const wakeCtx = await withD1Retry(
      () => queries.communityBot.getBotWakeContext(db, id),
      { route: "community/bots/reset-session:wake-context" },
    )
    if (wakeCtx.state !== "ready") return c.json({ error: wakeCtx.state }, 409)

    const config = makeRuntimeConfig({
      runtime: wakeCtx.runtime,
      model: resolveModelConfig(wakeCtx.modelName),
      reasoningEffort: wakeCtx.reasoningEffort ?? undefined,
      runtimeConfigRevision: wakeCtx.runtimeConfigRevision,
      agentName: wakeCtx.name,
      agentHandle: `@${formatHandle(wakeCtx.name, wakeCtx.discriminator)}`,
    })

    const { sent } = await pushAgentResetToMachine(c.env, bot.machineId, {
      agentId: id,
      config,
      launchId: generateApiId(),
    })
    if (sent === 0) {
      return c.json({ error: "bot is offline — bring it online before resetting" }, 409)
    }

    return c.json({ ok: true }, 200)
  })
  .post("/:id/pii", requireCookieHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const input = await readBoundedJsonRequest(c.req.raw, PII_REQUEST_MAX_BYTES)
    const payload = PiiRequestSchema.safeParse(input.ok ? input.value : null)
    if (!payload.success) return c.json({ error: "INVALID_PII_REQUEST" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const botId = c.req.param("id") ?? ""
    const bot = await queries.communityBot.getBotOwnedBy(db, botId, authUser.userId)
    if (!bot?.machineId) return c.json({ error: "BOT_NOT_FOUND" }, 404)

    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      authUser.userId,
      bot.machineId,
    )
    if (!machine || machine.status !== "online") {
      return c.json({ error: "MACHINE_OFFLINE" }, 409)
    }

    const result = await pushMachineManageCommand(
      c.env,
      machine.id,
      "pii",
      "pii:manage",
      { type: "pii:manage", botId, ...payload.data },
    )
    if (result.deliveryError) return c.json({ error: "PII_UNAVAILABLE" }, 503)
    if (result.sent === 0) {
      return c.json({ error: result.unsupported > 0 ? "UPGRADE_REQUIRED" : "MACHINE_OFFLINE" }, 409)
    }
    return Response.json(
      { dispatched: true, requestId: payload.data.requestId },
      { status: 202, headers: { "Cache-Control": "no-store" } },
    )
  })
  .post("/:id/local-triggers", requireCookieHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "community:local_triggers", authUser.userId)
    if (!rate.allowed) {
      return c.json({ error: "RATE_LIMITED" }, 429, { "Retry-After": String(rate.retryAfterSec) })
    }
    const input = await readBoundedJsonRequest(c.req.raw, LOCAL_TRIGGERS_REQUEST_MAX_BYTES)
    const payload = LocalTriggerRequestSchema.safeParse(input.ok ? input.value : null)
    if (!payload.success) return c.json({ error: "INVALID_LOCAL_TRIGGERS_REQUEST" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const botId = c.req.param("id") ?? ""
    const bot = await queries.communityBot.getBotOwnedBy(db, botId, authUser.userId)
    if (!bot?.machineId) return c.json({ error: "BOT_NOT_FOUND" }, 404)

    const op = payload.data.operation
    if (!bot.isActive && (op.action === "runNow" || (op.action === "setEnabled" && op.enabled))) {
      return c.json({ error: "BOT_INACTIVE" }, 409)
    }

    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      authUser.userId,
      bot.machineId,
    )
    if (!machine || machine.status !== "online") {
      return c.json({ error: "MACHINE_OFFLINE" }, 409)
    }

    const waited = await waitForLocalTriggersOnMachine(c.env, machine.id, {
      type: "local_triggers:manage",
      requestId: `lt_${generateApiId(12)}`,
      botId,
      operation: payload.data.operation,
      ...(payload.data.ownerAuth ? { ownerAuth: payload.data.ownerAuth } : {}),
    })
    if (!waited.ok) {
      switch (waited.code) {
        case "machine_offline":
          return c.json({ error: "MACHINE_OFFLINE" }, 409)
        case "unsupported":
          return c.json({ error: "UPGRADE_REQUIRED" }, 409)
        case "timeout":
          return c.json({ error: "LOCAL_TRIGGERS_TIMEOUT" }, 504)
        case "unavailable":
          return c.json({ error: "LOCAL_TRIGGERS_UNAVAILABLE" }, 503)
        default:
          return assertNever(waited.code)
      }
    }

    const result = waited.frame.result
    if (result.status === "error") {
      const status =
        result.code === "BOT_NOT_FOUND" || result.code === "TRIGGER_NOT_FOUND"
          ? 404
          : result.code === "BOT_INACTIVE"
            ? 409
            : result.code === "INVALID_REQUEST"
              ? 400
              : 503
      return Response.json(
        {
          error: result.code,
          ...(result.triggers ? { triggers: result.triggers } : {}),
        },
        { status, headers: { "Cache-Control": "no-store" } },
      )
    }

    return Response.json(
      { triggers: result.triggers },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    )
  })
  .post(
    "/:id/diagnostics",
    requireHumanAuth(),
    validateJson(DiagnosticReportCreateRequestSchema),
    async (c) => {
      const authUser = c.get("humanAuth")!
      const body = c.req.valid("json")
      const agentId = c.req.param("id")
      const nowMs = Date.now()
      const db = getPrimaryDb(c.env.DB)

      let result: Awaited<
        ReturnType<typeof queries.communityDiagnosticReport.createOrGetPendingDiagnosticReport>
      >
      try {
        result = await queries.communityDiagnosticReport.createOrGetPendingDiagnosticReport(db, {
          ownerUserId: authUser.userId,
          agentId,
          clientNonce: body.clientNonce,
          nowMs,
        })
      } catch (error) {
        if (
          error
          instanceof queries.communityDiagnosticReport.DiagnosticReportTargetUnavailableError
        ) {
          return c.json({ error: "diagnostic target unavailable" }, 404)
        }
        throw error
      }

      const report = result.report
      if (result.kind === "rate_limited") {
        return c.json({ error: "diagnostic report rate limited" }, 429)
      }
      if (result.kind === "same_nonce" && report.agentId !== agentId) {
        return c.json({ error: "diagnostic nonce belongs to another bot" }, 409)
      }
      if (report.status !== "pending") {
        return diagnosticEnvelope("accepted", report, nowMs, 200)
      }
      if (result.kind === "existing_pending") {
        return diagnosticEnvelope("accepted", report, nowMs, 202)
      }

      if (body.ownerAuth && c.env.CACHE_KV) {
        const expiresAt = Math.min(report.deadlineAt, body.ownerAuth.exp ?? report.deadlineAt)
        const ttlSec = Math.max(60, Math.ceil((expiresAt - nowMs) / 1000))
        await c.env.CACHE_KV.put(
          diagOwnerAuthKvKey(report.id),
          JSON.stringify(body.ownerAuth),
          { expirationTtl: ttlSec },
        ).catch(() => {})
      }

      const delivery = await pushDiagnosticReportToMachine(c.env, report.machineId, {
        reportId: report.id,
        agentId: report.agentId,
        fromMs: report.fromMs,
        deadlineAt: report.deadlineAt,
        clientNonce: body.clientNonce,
        ...(body.ownerAuth ? { ownerAuth: body.ownerAuth } : {}),
      })
      if (delivery.kind === "attempted" || delivery.kind === "ambiguous") {
        return diagnosticEnvelope("unknown", report, nowMs, 202)
      }

      const failed = await queries.communityDiagnosticReport.failPendingDiagnosticReport(db, {
        reportId: report.id,
        machineId: report.machineId,
        failureCode: "offline",
        nowMs,
      })
      if (failed) {
        return diagnosticEnvelope("accepted", failed, nowMs, 200)
      }

      const authoritative = await queries.communityDiagnosticReport.getDiagnosticReportForOwner(db, {
        reportId: report.id,
        ownerUserId: authUser.userId,
      })
      if (!authoritative) return c.json({ error: "diagnostic report not found" }, 404)
      return authoritative.status === "pending"
        ? diagnosticEnvelope("unknown", authoritative, nowMs, 202)
        : diagnosticEnvelope("accepted", authoritative, nowMs, 200)
    },
  )
