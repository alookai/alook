import {
  CommunityAgentNapRequestSchema,
  DiagnosticReportCreateRequestSchema,
  formatHandle,
  makeRuntimeConfig,
  PII_REQUEST_MAX_BYTES,
  PiiRequestSchema,
  queries,
  readBoundedJsonRequest,
  resolveModelConfig,
  withD1Retry,
} from "@alook/shared"
import { Hono } from "hono"
import { flattenError } from "zod"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { requireCookieHumanAuth } from "../../middleware/cookie-human-auth"
import { validateJson } from "../../middleware/validation"
import {
  projectOwnerDiagnosticReport,
  type ApiOwnerDiagnosticReportSource,
} from "../../services/bot-lifecycle"
import {
  pushAgentNapToMachine,
  pushAgentResetToMachine,
  pushDiagnosticReportToMachine,
} from "../../services/bot-push-commands"
import { getDb, getPrimaryDb } from "../../services/db"
import { generateApiId } from "../../services/member-dto"
import { wsDoFetch } from "../../services/ws-do-client"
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
      return c.json({ error: "daemon offline — cannot nap right now" }, 409)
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

    try {
      const response = await wsDoFetch(
        c.env,
        `/community-machine/by-id/${encodeURIComponent(machine.id)}/pii`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "pii:manage", botId, ...payload.data }),
        },
        { label: machine.id, type: "pii:manage" },
      )
      if (!response.ok) return c.json({ error: "PII_UNAVAILABLE" }, 503)
      const receipt = (await response.json()) as { sent?: unknown; unsupported?: unknown }
      if (
        typeof receipt.sent !== "number"
        || !Number.isSafeInteger(receipt.sent)
        || receipt.sent < 0
      ) {
        return c.json({ error: "PII_UNAVAILABLE" }, 503)
      }
      if (receipt.sent === 0) {
        return c.json(
          {
            error:
              typeof receipt.unsupported === "number" && receipt.unsupported > 0
                ? "UPGRADE_REQUIRED"
                : "MACHINE_OFFLINE",
          },
          409,
        )
      }
      return Response.json(
        { dispatched: true, requestId: payload.data.requestId },
        { status: 202, headers: { "Cache-Control": "no-store" } },
      )
    } catch {
      return c.json({ error: "PII_UNAVAILABLE" }, 503)
    }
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

      const delivery = await pushDiagnosticReportToMachine(c.env, report.machineId, {
        reportId: report.id,
        agentId: report.agentId,
        fromMs: report.fromMs,
        deadlineAt: report.deadlineAt,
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
