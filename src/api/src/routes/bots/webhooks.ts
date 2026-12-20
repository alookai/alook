import { BOT_WEBHOOK_DELIVERY_LIST_DEFAULT, BotImAllowSenderRequestSchema, BotWebhookCreateSchema, BotWebhookUpdateSchema, buildBotWebhookEventPrompt, computeBotTriggerConnectionStatus } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import {
  fetchImQrStatusFromMachine,
  startImQrLoginOnMachine,
} from "../../services/bot-im-control"
import {
  dispatchBotWebhookDelivery,
  toBotWebhookDelivery,
  toBotWebhookSummary,
} from "../../services/bot-webhook-crypto"
import {
  executeAllowBotImSender,
  executeCreateBotWebhook,
  executeDeleteBotWebhook,
  executeUpdateBotWebhook,
  getBotMachineContext,
  resolveBotTriggerTarget,
} from "../../services/bot-webhook-mutations"
import { getDb, getPrimaryDb } from "../../services/db"
import { generateApiId } from "../../services/member-dto"
import type { AppEnv } from "../../types"
import { parseJsonBody } from "../route-helpers"

function formatZodIssues(
  issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>,
): string[] {
  return issues.map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
}

export const botsWebhookRoutes = new Hono<AppEnv>()
  .get("/:id/webhooks", requireCommunityActor(), async (c) => {
    const db = getDb(c.env.DB)
    const actor = c.get("actor")!
    const target = await resolveBotTriggerTarget(db, actor, c.req.param("id"))
    if (!target.ok) return c.json({ error: target.error }, target.status)

    const [{ webhooks, lastDeliveryByWebhookId }, machineContext] = await Promise.all([
      withD1Retry(
        () =>
          queries.communityBotWebhook.listBotWebhooks(db, target.ownerUserId, target.botId),
        { route: "community/bots/webhooks:list" },
      ),
      getBotMachineContext(db, target.ownerUserId, target.bot.machineId),
    ])

    const includePairingCode = actor.kind === "human"
    return c.json(
      {
        webhooks: webhooks.map((webhook) =>
          toBotWebhookSummary(
            webhook,
            lastDeliveryByWebhookId[webhook.id] ?? null,
            machineContext,
            { includePairingCode },
          ),
        ),
      },
      200,
    )
  })
  .post("/:id/webhooks", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const botId = c.req.param("id")
    const db = getPrimaryDb(c.env.DB)

    const bot = await queries.communityBot.getBotOwnedBy(db, botId, authUser.userId)
    if (!bot) return c.json({ error: "bot not found" }, 404)

    const [rawBody, jsonErr] = await parseJsonBody<unknown>(c.req.raw)
    if (jsonErr) return jsonErr
    const parsed = BotWebhookCreateSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json(
        { error: "validation error", details: formatZodIssues(parsed.error.issues) },
        400,
      )
    }

    const result = await executeCreateBotWebhook(
      c.env,
      db,
      c.req.raw,
      authUser.userId,
      { id: bot.id, machineId: bot.machineId ?? null },
      parsed.data,
    )
    if (!result.ok) return c.json({ error: result.error }, result.status)

    return Response.json(
      {
        webhook: result.webhook,
        ...(result.webhookUrl !== undefined ? { webhookUrl: result.webhookUrl } : {}),
        signingSecret: result.signingSecret,
      },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    )
  })
  .patch("/:id/webhooks/:webhookId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const botId = c.req.param("id")
    const webhookId = c.req.param("webhookId")
    const db = getPrimaryDb(c.env.DB)

    const bot = await queries.communityBot.getBotOwnedBy(db, botId, authUser.userId)
    if (!bot) return c.json({ error: "webhook not found" }, 404)

    const [rawBody, jsonErr] = await parseJsonBody<unknown>(c.req.raw)
    if (jsonErr) return jsonErr
    const parsed = BotWebhookUpdateSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json(
        { error: "validation error", details: formatZodIssues(parsed.error.issues) },
        400,
      )
    }

    const result = await executeUpdateBotWebhook(
      c.env,
      db,
      c.req.raw,
      authUser.userId,
      { id: bot.id, machineId: bot.machineId ?? null },
      webhookId,
      parsed.data,
    )
    if (!result.ok) return c.json({ error: result.error }, result.status)

    const payload: {
      webhook: typeof result.webhook
      webhookUrl?: string
      signingSecret?: string | null
    } = {
      webhook: result.webhook,
      ...(result.webhookUrl !== undefined ? { webhookUrl: result.webhookUrl } : {}),
      ...(result.signingSecret !== undefined ? { signingSecret: result.signingSecret } : {}),
    }

    const headers: Record<string, string> = {}
    if (payload.webhookUrl !== undefined || payload.signingSecret !== undefined) {
      headers["Cache-Control"] = "no-store"
    }
    return Response.json(payload, { status: 200, headers })
  })
  .delete("/:id/webhooks/:webhookId", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const botId = c.req.param("id")
    const webhookId = c.req.param("webhookId")
    const db = getPrimaryDb(c.env.DB)

    const bot = await queries.communityBot.getBotOwnedBy(db, botId, authUser.userId)
    const result = await executeDeleteBotWebhook(
      c.env,
      db,
      authUser.userId,
      bot ? { id: bot.id, machineId: bot.machineId ?? null } : null,
      botId,
      webhookId,
    )
    if (!result.ok) return c.json({ error: result.error }, result.status)

    return c.json({ deleted: true }, 200)
  })
  .post("/:id/webhooks/:webhookId/allow-sender", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const botId = c.req.param("id")
    const webhookId = c.req.param("webhookId")
    const db = getPrimaryDb(c.env.DB)

    const bot = await queries.communityBot.getBotOwnedBy(db, botId, authUser.userId)
    if (!bot) return c.json({ error: "bot not found" }, 404)

    const [rawBody, jsonErr] = await parseJsonBody<unknown>(c.req.raw)
    if (jsonErr) return jsonErr
    const parsed = BotImAllowSenderRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json(
        { error: "validation error", details: formatZodIssues(parsed.error.issues) },
        400,
      )
    }

    const result = await executeAllowBotImSender(
      c.env,
      db,
      authUser.userId,
      { id: bot.id, machineId: bot.machineId ?? null },
      webhookId,
      parsed.data.senderId,
    )
    if (!result.ok) return c.json({ error: result.error }, result.status)

    return c.json({ webhook: result.webhook, added: result.added }, 200)
  })
  .get("/:id/webhooks/:webhookId/deliveries", requireCommunityActor(), async (c) => {
    const webhookId = c.req.param("webhookId")
    const db = getDb(c.env.DB)

    const target = await resolveBotTriggerTarget(db, c.get("actor")!, c.req.param("id"))
    if (!target.ok) return c.json({ error: target.error }, target.status)

    const webhook = await withD1Retry(
      () =>
        queries.communityBotWebhook.getBotWebhookById(
          db,
          target.ownerUserId,
          target.botId,
          webhookId,
        ),
      { route: "community/bots/webhooks/deliveries:webhook" },
    )
    if (!webhook) return c.json({ error: "webhook not found" }, 404)

    const limitParam = c.req.query("limit")
    const parsedLimit = limitParam
      ? Number.parseInt(limitParam, 10)
      : BOT_WEBHOOK_DELIVERY_LIST_DEFAULT
    const limit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(50, parsedLimit))
      : BOT_WEBHOOK_DELIVERY_LIST_DEFAULT

    const rows = await withD1Retry(
      () =>
        queries.communityBotWebhook.listBotWebhookDeliveries(
          db,
          target.ownerUserId,
          target.botId,
          webhookId,
          limit,
        ),
      { route: "community/bots/webhooks/deliveries:list" },
    )

    return c.json({ deliveries: rows.map(toBotWebhookDelivery) }, 200)
  })
  .post("/:id/webhooks/:webhookId/im-qr", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const botId = c.req.param("id")
    const webhookId = c.req.param("webhookId")
    const db = getPrimaryDb(c.env.DB)

    const bot = await queries.communityBot.getBotOwnedBy(db, botId, authUser.userId)
    if (!bot) return c.json({ error: "bot not found" }, 404)

    const trigger = await queries.communityBotWebhook.getBotWebhookById(
      db,
      authUser.userId,
      botId,
      webhookId,
    )
    if (!trigger) return c.json({ error: "trigger not found" }, 404)
    if (trigger.transport !== "daemon_poll" || trigger.provider !== "wechat") {
      return c.json({ error: "QR login is only supported for WeChat chat connections." }, 400)
    }
    if (!bot.machineId) {
      return c.json({ error: "This bot isn't assigned to a machine.", code: "machine_offline" }, 409)
    }
    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      authUser.userId,
      bot.machineId,
    )
    if (!machine || machine.status !== "online") {
      return c.json({ error: "This machine is offline.", code: "machine_offline" }, 409)
    }

    const started = await startImQrLoginOnMachine(c.env, bot.machineId, {
      type: "im:qr_start",
      requestId: `imqr_${generateApiId(12)}`,
      botId,
      triggerId: trigger.id,
      provider: "wechat",
    })

    if (!started.ok) {
      if (started.code === "machine_offline") {
        return c.json({ error: "This machine is offline.", code: "machine_offline" }, 409)
      }
      if (started.code === "unsupported") {
        return c.json(
          { error: "Update Alook on this machine to connect WeChat.", code: "daemon_upgrade_required" },
          409,
        )
      }
      if (started.code === "timeout") {
        return c.json({ error: "Timed out waiting for a QR code from this machine." }, 504)
      }
      return c.json({ error: "Couldn't reach this machine for QR login." }, 503)
    }

    if (started.frame.status === "error" || !started.frame.qrUrl || !started.frame.sessionId) {
      return c.json(
        { error: started.frame.error || "Failed to generate WeChat QR code" },
        502,
      )
    }

    return Response.json(
      {
        sessionId: started.frame.sessionId,
        qrUrl: started.frame.qrUrl,
        expiresAt:
          started.frame.expiresAt ?? new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        status:
          started.frame.status === "confirmed" || started.frame.status === "connected"
            ? "confirmed"
            : "pending",
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    )
  })
  .get("/:id/webhooks/:webhookId/im-qr", requireCommunityActor(), async (c) => {
    const webhookId = c.req.param("webhookId")
    const db = getDb(c.env.DB)

    const actor = c.get("actor")!
    const target = await resolveBotTriggerTarget(db, actor, c.req.param("id"))
    if (!target.ok) return c.json({ error: target.error }, target.status)

    const trigger = await withD1Retry(
      () =>
        queries.communityBotWebhook.getBotWebhookById(
          db,
          target.ownerUserId,
          target.botId,
          webhookId,
        ),
      { route: "community/bots/webhooks/im-qr:trigger" },
    )
    if (!trigger) return c.json({ error: "trigger not found" }, 404)
    if (trigger.transport !== "daemon_poll") {
      return c.json({ error: "QR status is only supported for local chat connections." }, 400)
    }

    const machine = target.bot.machineId
      ? await withD1Retry(
          () =>
            queries.communityMachine.getMachineByIdForUser(
              db,
              target.ownerUserId,
              target.bot.machineId!,
            ),
          { route: "community/bots/webhooks/im-qr:machine" },
        )
      : null
    const machineOnline = machine ? machine.status === "online" : false
    const cached = target.bot.machineId
      ? await fetchImQrStatusFromMachine(c.env, target.bot.machineId, trigger.id)
      : null

    const connectionStatus = computeBotTriggerConnectionStatus({
      provider: trigger.provider,
      category: trigger.category,
      transport: trigger.transport,
      enabled: trigger.enabled,
      hasSigningSecret: trigger.signingSecretEnc !== null,
      hasOutboundCredentials: trigger.outboundCredsEnc !== null,
      config: trigger.config,
      machineOnline,
    })

    const qrStatus =
      cached?.qrStatus
      ?? (trigger.config.daemonStatus === "connected"
        ? "confirmed"
        : trigger.config.daemonStatus === "error"
          ? "error"
          : "idle")

    const isHuman = actor.kind === "human"
    return Response.json(
      {
        triggerId: trigger.id,
        connectionStatus,
        qrStatus,
        sessionId: isHuman ? (cached?.sessionId ?? null) : null,
        qrUrl: isHuman ? (cached?.qrUrl ?? null) : null,
        expiresAt: isHuman ? (cached?.expiresAt ?? null) : null,
        botAccountLabel: cached?.botAccountLabel ?? trigger.config.botAccountLabel ?? null,
        error: cached?.error ?? trigger.config.daemonLastError ?? null,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    )
  })
  .post("/:id/webhooks/:webhookId/test", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const botId = c.req.param("id")
    const webhookId = c.req.param("webhookId")
    const db = getPrimaryDb(c.env.DB)

    const bot = await queries.communityBot.getBotOwnedBy(db, botId, authUser.userId)
    if (!bot) return c.json({ error: "bot not found" }, 404)

    const webhook = await queries.communityBotWebhook.getBotWebhookById(
      db,
      authUser.userId,
      bot.id,
      webhookId,
    )
    if (!webhook) return c.json({ error: "webhook not found" }, 404)

    const deliveryId = `whd_${generateApiId(16)}`
    const promptText = buildBotWebhookEventPrompt({
      webhookName: webhook.name,
      provider: webhook.provider,
      eventType: "test",
      deliveryId,
      instruction: webhook.instruction,
      payloadText: `Owner-triggered test notification for webhook "${webhook.name}". No external action is required.`,
    })

    const { delivery } = await queries.communityBotWebhook.createBotWebhookDelivery(db, {
      id: deliveryId,
      webhookId: webhook.id,
      ownerUserId: webhook.ownerUserId,
      botUserId: webhook.botUserId,
      externalDeliveryId: null,
      eventType: "test",
      summary: `Test notification for ${webhook.name}`,
      promptText,
      status: "pending",
    })

    const dispatched = await dispatchBotWebhookDelivery(db, c.env, delivery)
    return c.json({ delivery: toBotWebhookDelivery(dispatched.delivery) }, 200)
  })
