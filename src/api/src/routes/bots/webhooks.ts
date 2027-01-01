import {
  BOT_WEBHOOK_DELIVERY_LIST_DEFAULT,
  BotImAllowSenderRequestSchema,
  BotWebhookCreateSchema,
  BotWebhookUpdateSchema,
  EMAIL_APPROVE_SEND_COMMAND_TYPE,
  EMAIL_CONNECT_COMMAND_TYPE,
  getEmailConnectErrorMessage,
  EmailConnectRequestSchema,
  EmailSendApprovalDecideRequestSchema,
  WS_EVENTS,
  buildBotWebhookEventPrompt,
  computeBotTriggerConnectionStatus,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { OptionalOwnerAuthBodySchema, OptionalOwnerAuthOnlySchema } from "@alook/shared/owner-auth"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import {
  approveEmailSendOnMachine,
  connectEmailOnMachine,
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
  isGmailOAuthConfigured,
  resolveBotTriggerTarget,
} from "../../services/bot-webhook-mutations"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe } from "../../services/fanout"
import { generateApiId } from "../../services/member-dto"
import type { AppEnv } from "../../types"
import { consumeEmailOAuthHandoff } from "./email-oauth"
import {
  makeFanoutDeps,
  parseOptionalValidatedJsonBody,
  parseValidatedJsonBody,
  resolveOwnedBotPrimary,
} from "../route-helpers"

const enforceNoStore = async (c: { header: (k: string, v: string) => void; res: Response }, next: () => Promise<void>) => {
  await next()
  c.res.headers.set("Cache-Control", "no-store")
}

async function requireOnlineBotMachineId(
  db: ReturnType<typeof getPrimaryDb>,
  userId: string,
  machineId: string | null | undefined,
): Promise<string | null> {
  if (!machineId) return null
  const machine = await queries.communityMachine.getMachineByIdForUser(db, userId, machineId)
  return machine?.status === "online" ? machineId : null
}

export const botsWebhookRoutes = new Hono<AppEnv>()
  .use("/:id/triggers/:triggerId/email/connect", enforceNoStore)
  .use("/:id/email-approvals/:approvalId/decide", enforceNoStore)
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

    const isSdk = actor.kind === "human" && Boolean(actor.isSdk)
    const includePairingCode = actor.kind === "human" && !isSdk
    const includeEmailMeta = c.req.query("emailMeta") === "1"
    const gmailOAuthEnabled = isGmailOAuthConfigured(c.env)
    return c.json(
      {
        webhooks: webhooks.map((webhook) =>
          toBotWebhookSummary(
            webhook,
            isSdk ? null : (lastDeliveryByWebhookId[webhook.id] ?? null),
            machineContext,
            { includePairingCode, includeEmailMeta },
          ),
        ),
        ...(includeEmailMeta ? { gmailOAuthEnabled } : {}),
      },
      200,
    )
  })
  .post("/:id/webhooks", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveOwnedBotPrimary(c)
    if (err) return err
    const { bot, userId, db } = ctx

    const [data, bodyErr] = await parseValidatedJsonBody(c.req.raw, BotWebhookCreateSchema)
    if (bodyErr) return bodyErr

    const result = await executeCreateBotWebhook(
      c.env,
      db,
      c.req.raw,
      userId,
      { id: bot.id, machineId: bot.machineId ?? null },
      data,
      { includeEmailMeta: c.req.query("emailMeta") === "1" },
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
    const [ctx, err] = await resolveOwnedBotPrimary(c, "webhook not found")
    if (err) return err
    const { bot, userId, db } = ctx
    const webhookId = c.req.param("webhookId")

    const [data, bodyErr] = await parseValidatedJsonBody(c.req.raw, BotWebhookUpdateSchema)
    if (bodyErr) return bodyErr

    const result = await executeUpdateBotWebhook(
      c.env,
      db,
      c.req.raw,
      userId,
      { id: bot.id, machineId: bot.machineId ?? null },
      webhookId,
      data,
      { includeEmailMeta: c.req.query("emailMeta") === "1" },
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

    const [parsedBody, bodyErr] = await parseOptionalValidatedJsonBody(
      c.req.raw,
      OptionalOwnerAuthBodySchema,
      "invalid ownerAuth payload",
    )
    if (bodyErr) return bodyErr
    const ownerAuth = parsedBody?.ownerAuth

    const bot = await queries.communityBot.getBotOwnedBy(db, botId, authUser.userId)
    const result = await executeDeleteBotWebhook(
      c.env,
      db,
      authUser.userId,
      bot ? { id: bot.id, machineId: bot.machineId ?? null } : null,
      botId,
      webhookId,
      ownerAuth,
    )
    if (!result.ok) return c.json({ error: result.error }, result.status)

    return c.json({ deleted: true }, 200)
  })
  .post("/:id/webhooks/:webhookId/allow-sender", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveOwnedBotPrimary(c)
    if (err) return err
    const { bot, userId, db } = ctx
    const webhookId = c.req.param("webhookId")

    const [data, bodyErr] = await parseValidatedJsonBody(c.req.raw, BotImAllowSenderRequestSchema)
    if (bodyErr) return bodyErr

    const result = await executeAllowBotImSender(
      c.env,
      db,
      userId,
      { id: bot.id, machineId: bot.machineId ?? null },
      webhookId,
      data.senderId,
      data.ownerAuth,
      { includeEmailMeta: c.req.query("emailMeta") === "1" },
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
    if (!webhook) return apiError(c, 404, "webhook_not_found", "webhook not found")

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
    const [ctx, err] = await resolveOwnedBotPrimary(c)
    if (err) return err
    const { bot, botId, userId, db } = ctx
    const webhookId = c.req.param("webhookId")

    const trigger = await queries.communityBotWebhook.getBotWebhookById(
      db,
      userId,
      botId,
      webhookId,
    )
    if (!trigger) return apiError(c, 404, "trigger_not_found", "trigger not found")
    if (trigger.transport !== "daemon_poll" || trigger.provider !== "wechat") {
      return apiError(
        c,
        400,
        "wechat_qr_unsupported",
        "QR login is only supported for WeChat chat connections.",
      )
    }
    if (!trigger.enabled) {
      return c.json(
        { error: "Enable this WeChat trigger before connecting.", code: "trigger_paused" },
        409,
      )
    }
    if (!bot.machineId) {
      return c.json({ error: "This bot isn't assigned to a machine.", code: "machine_offline" }, 409)
    }
    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      userId,
      bot.machineId,
    )
    if (!machine || machine.status !== "online") {
      return c.json({ error: "This machine is offline.", code: "machine_offline" }, 409)
    }

    const [parsedQrReq, bodyErr] = await parseOptionalValidatedJsonBody(
      c.req.raw,
      OptionalOwnerAuthOnlySchema,
      "Invalid QR login request.",
      { invalidJsonError: "Invalid JSON body." },
    )
    if (bodyErr) return bodyErr
    const ownerAuth = parsedQrReq?.ownerAuth

    const started = await startImQrLoginOnMachine(c.env, bot.machineId, {
      type: "im:qr_start",
      requestId: `imqr_${generateApiId(12)}`,
      botId,
      triggerId: trigger.id,
      provider: "wechat",
      ...(ownerAuth ? { ownerAuth } : {}),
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
    if (!trigger) return apiError(c, 404, "trigger_not_found", "trigger not found")
    if (trigger.transport !== "daemon_poll") {
      return apiError(
        c,
        400,
        "qr_status_unsupported",
        "QR status is only supported for local chat connections.",
      )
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
  .post("/:id/triggers/:triggerId/email/connect", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveOwnedBotPrimary(c)
    if (err) return err
    const [data, bodyErr] = await parseValidatedJsonBody(c.req.raw, EmailConnectRequestSchema)
    if (bodyErr) return bodyErr

    const { bot, botId, userId, db } = ctx
    const trigger = await queries.communityBotWebhook.getBotWebhookById(db, userId, botId, c.req.param("triggerId"))
    if (!trigger) return apiError(c, 404, "trigger_not_found", "trigger not found")
    if (trigger.category !== "email" || trigger.provider !== "gmail") {
      return c.json(
        { ok: false, code: "invalid_request", error: "Gmail connect is only supported for Gmail triggers." },
        400,
      )
    }
    if (!trigger.enabled) {
      return c.json(
        { ok: false, code: "trigger_paused", error: "Enable this Gmail trigger before connecting." },
        409,
      )
    }
    const machineId = await requireOnlineBotMachineId(db, userId, bot.machineId)
    if (!machineId) {
      return c.json({ ok: false, code: "machine_offline", error: "This computer is offline." }, 409)
    }

    const authType = data.authType ?? "app_password"
    let oauthPayload: {
      refreshToken: string
      accessToken?: string
      expiresAtMs?: number
      scopes?: string[]
    } | undefined
    if (authType === "oauth") {
      const handoff = await consumeEmailOAuthHandoff(c.env, data.handoffToken!, {
        userId,
        botId,
        triggerId: trigger.id,
        accountEmail: data.accountEmail,
      })
      if (!handoff.ok) {
        return c.json({ ok: false, code: "token_expired", error: handoff.error }, 401)
      }
      oauthPayload = handoff.oauth
    }

    const connected = await connectEmailOnMachine(c.env, machineId, {
      type: EMAIL_CONNECT_COMMAND_TYPE,
      requestId: `emcn_${generateApiId(12)}`,
      botId,
      triggerId: trigger.id,
      provider: "gmail",
      accountEmail: data.accountEmail,
      ...(authType === "oauth" ? { authType: "oauth", oauth: oauthPayload } : { appPassword: data.appPassword }),
      ...(data.ownerAuth ? { ownerAuth: data.ownerAuth } : {}),
    })
    if (!connected.ok) {
      const status = connected.code === "timeout" ? 504 : connected.code === "unavailable" ? 503 : 409
      const error =
        connected.code === "unsupported"
          ? "Update Alook on this computer to connect Gmail."
          : connected.code === "timeout"
            ? "Timed out waiting for this computer to verify Gmail credentials."
            : "This computer is offline."
      const code = connected.code === "unavailable" ? "connection_failed" : connected.code
      return c.json({ ok: false, code, error }, status)
    }
    if (!connected.frame.ok) {
      const code = connected.frame.code
      const status =
        code === "invalid_credentials" || code === "token_expired"
          ? 401 : code === "timeout" ? 504 : code === "invalid_request" ? 400 : 502
      return c.json({ ok: false, code, error: getEmailConnectErrorMessage(code, authType) }, status)
    }
    return c.json(
      {
        ok: true,
        accountEmail: connected.frame.accountEmail,
        status: "connected",
        ...(data.authType ? { authType: connected.frame.authType ?? authType } : {}),
      },
      200,
    )
  })
  .post("/:id/email-approvals/:approvalId/decide", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "human" || actor.isBot) {
      return c.json({ ok: false, code: "forbidden", error: "Only the human owner can decide email approvals." }, 403)
    }
    const [body, bodyErr] = await parseValidatedJsonBody(c.req.raw, EmailSendApprovalDecideRequestSchema)
    if (bodyErr) return bodyErr
    const botId = c.req.param("id")
    const approvalId = c.req.param("approvalId")
    const db = getPrimaryDb(c.env.DB)
    const bot = await queries.communityBot.getBotOwnedBy(db, botId, actor.userId)
    if (!bot) return apiError(c, 404, "bot_not_found", "bot not found")
    const machineId = await requireOnlineBotMachineId(db, actor.userId, bot.machineId)
    if (!machineId) {
      return c.json({ ok: false, code: "machine_offline", error: "This computer is offline." }, 409)
    }

    const result = await approveEmailSendOnMachine(c.env, machineId, {
      type: EMAIL_APPROVE_SEND_COMMAND_TYPE,
      requestId: `emap_${generateApiId(12)}`,
      botId,
      approvalId,
      decision: body.decision,
      digest: body.digest,
      ...(body.ownerAuth ? { ownerAuth: body.ownerAuth } : {}),
    })
    if (!result.ok) {
      const status = result.code === "timeout" ? 504 : result.code === "unavailable" ? 503 : 409
      return c.json({ ok: false, code: result.code, error: "Could not complete email approval on this computer." }, status)
    }
    const syncEmailSendApprovalCardAndBroadcast = async (
      status: "approved" | "rejected" | "expired",
      sentMessageId?: string | null,
    ) => {
      if (!body.messageId) return
      const args = [
        db,
        actor.userId,
        botId,
        body.messageId,
        approvalId,
        body.digest,
        status,
        ...(sentMessageId !== undefined ? [sentMessageId] : []),
      ] as const
      const updatedCard = await queries.communityBotWebhook
        .updateEmailSendApprovalDmCardStatus(...args)
        .catch(() => null)
      if (updatedCard) {
        void broadcastToUserSafe(makeFanoutDeps(c, db), actor.userId, {
          type: WS_EVENTS.MESSAGE_UPDATED,
          channelId: updatedCard.channelId,
          messageId: body.messageId,
          emailSendApproval: updatedCard.embed,
        })
      }
    }
    if (!result.frame.ok) {
      if (result.frame.code === "expired") {
        await syncEmailSendApprovalCardAndBroadcast("expired")
      }
      const statusMap: Record<string, 400 | 404 | 409 | 410 | 422> = { not_found: 404, expired: 410, already_consumed: 409, digest_mismatch: 409, trigger_paused: 409, pii_blocked: 422, invalid_request: 400 }
      return c.json({ ok: false, code: result.frame.code, error: result.frame.error }, statusMap[result.frame.code] ?? 502)
    }
    await syncEmailSendApprovalCardAndBroadcast(result.frame.status, result.frame.messageId ?? null)
    return c.json(
      {
        ok: true,
        status: result.frame.status,
        ...(result.frame.messageId ? { messageId: result.frame.messageId } : {}),
        ...(result.frame.threadId ? { threadId: result.frame.threadId } : {}),
      },
      200,
    )
  })
  .post("/:id/webhooks/:webhookId/test", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveOwnedBotPrimary(c)
    if (err) return err
    const { bot, userId, db } = ctx
    const webhookId = c.req.param("webhookId")

    const webhook = await queries.communityBotWebhook.getBotWebhookById(
      db,
      userId,
      bot.id,
      webhookId,
    )
    if (!webhook) return apiError(c, 404, "webhook_not_found", "webhook not found")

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
