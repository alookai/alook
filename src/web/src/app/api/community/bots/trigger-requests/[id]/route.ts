import type { NextRequest } from "next/server"
import { withAuth } from "@/lib/middleware/auth-policy"
import { BotTriggerDecisionSchema, BotWebhookCreateSchema, BotWebhookUpdateSchema, WS_EVENTS, type BotTriggerStoredResult, type BotWebhookSummary } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { parseBody, writeError, writeJSON } from "@/lib/middleware/helpers"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"
import {
  executeAllowBotImSender,
  executeCreateBotWebhook,
  executeDeleteBotWebhook,
  executeUpdateBotWebhook,
} from "@/lib/community/server/bot-webhook-mutations.server"
import {
  botTriggerRequestFailure,
  notifyBotTriggerDecision,
} from "@/lib/community/server/bot-trigger-request.server"

export const PATCH = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  if (ctx.actor.kind !== "human" || ctx.actor.isBot) {
    return writeError("Only the human owner can decide", 403)
  }
  const [body, parseErr] = await parseBody(req, BotTriggerDecisionSchema)
  if (parseErr) return parseErr

  const requestId = ctx.params?.id as string
  const db = getPrimaryDb(ctx.env.DB)

  try {
    if (body.decision === "decline") {
      const declined = await queries.communityBotTriggerRequest.declineBotTriggerRequest(
        db,
        ctx.actor.userId,
        requestId,
      )
      const botTrigger = queries.communityBotTriggerRequest.projectBotTriggerRequest(declined.row)
      if (declined.changed) {
        void broadcastToUserSafe(ctx.actor.userId, {
          type: WS_EVENTS.MESSAGE_UPDATED,
          channelId: declined.row.channelId,
          messageId: declined.row.messageId,
          botTrigger,
        })
        await notifyBotTriggerDecision(
          ctx.env,
          db,
          declined.row.requesterId,
          "declined",
          declined.row.spec.action,
          {
            name: declined.row.spec.targetName,
            provider: declined.row.spec.provider,
            ...(declined.row.spec.targetTriggerId ? { triggerId: declined.row.spec.targetTriggerId } : {}),
            ...(declined.row.spec.allowSender ? { senderId: declined.row.spec.allowSender.senderId } : {}),
          },
          null,
        )
      }
      const res = writeJSON({ botTrigger })
      res.headers.set("Cache-Control", "no-store")
      return res
    }

    const claimed = await queries.communityBotTriggerRequest.claimBotTriggerRequestForApproval(
      db,
      ctx.actor.userId,
      requestId,
    )
    if (claimed.kind === "already_decided") {
      const botTrigger = queries.communityBotTriggerRequest.projectBotTriggerRequest(claimed.row)
      const res = writeJSON({ botTrigger })
      res.headers.set("Cache-Control", "no-store")
      return res
    }

    const { row, decisionNonce } = claimed
    const release = () =>
      queries.communityBotTriggerRequest.releaseBotTriggerRequestClaim(
        db,
        ctx.actor.userId,
        requestId,
        decisionNonce,
      )

    try {
      const bot = await queries.communityBot.getBotOwnedBy(db, row.requesterId, ctx.actor.userId)
      if (!bot) {
        await release()
        return writeError("bot not found", 404)
      }
      const ownedBot = { id: bot.id, machineId: bot.machineId ?? null }

      let storedResult: BotTriggerStoredResult
      let webhook: BotWebhookSummary | undefined
      let webhookUrl: string | undefined
      let signingSecret: string | null | undefined
      let deleted: boolean | undefined
      let added: boolean | undefined

      if (row.spec.action === "create") {
        const createSpec = row.spec.create
        if (!createSpec) {
          await release()
          return writeError("Invalid trigger request payload", 400)
        }
        const merged = BotWebhookCreateSchema.safeParse({
          ...createSpec,
          provider: row.spec.provider,
          ...(body.signingSecret !== undefined ? { signingSecret: body.signingSecret } : {}),
          ...(body.botToken !== undefined ? { botToken: body.botToken } : {}),
          ...(body.feishuAppId !== undefined ? { feishuAppId: body.feishuAppId } : {}),
          ...(body.feishuAppSecret !== undefined ? { feishuAppSecret: body.feishuAppSecret } : {}),
          ...(body.feishuVerificationToken !== undefined
            ? { feishuVerificationToken: body.feishuVerificationToken }
            : {}),
          ...(body.feishuEncryptKey !== undefined ? { feishuEncryptKey: body.feishuEncryptKey } : {}),
        })
        if (!merged.success) {
          await release()
          return writeError(merged.error.issues[0]?.message ?? "Invalid trigger configuration", 400)
        }
        const created = await executeCreateBotWebhook(
          ctx.env,
          db,
          req,
          ctx.actor.userId,
          ownedBot,
          merged.data,
        )
        if (!created.ok) {
          await release()
          return writeError(created.error, created.status)
        }
        webhook = created.webhook
        webhookUrl = created.webhookUrl
        signingSecret = created.signingSecret
        storedResult = {
          triggerId: created.webhook.id,
          name: created.webhook.name,
          provider: created.webhook.provider,
          category: created.webhook.category,
          transport: created.webhook.transport,
          connectionStatus: created.webhook.connectionStatus,
          ...(created.webhook.botUsername ? { botUsername: created.webhook.botUsername } : {}),
        }
      } else if (row.spec.action === "update") {
        const targetId = row.spec.targetTriggerId
        const updateSpec = row.spec.update
        if (!targetId || !updateSpec) {
          await release()
          return writeError("Invalid trigger update payload", 400)
        }
        const { updateCredentials: _ignored, ...restUpdate } = updateSpec
        const merged = BotWebhookUpdateSchema.safeParse({
          ...restUpdate,
          ...(body.signingSecret !== undefined ? { signingSecret: body.signingSecret } : {}),
          ...(body.botToken !== undefined ? { botToken: body.botToken } : {}),
          ...(body.feishuAppId !== undefined ? { feishuAppId: body.feishuAppId } : {}),
          ...(body.feishuAppSecret !== undefined ? { feishuAppSecret: body.feishuAppSecret } : {}),
          ...(body.feishuVerificationToken !== undefined
            ? { feishuVerificationToken: body.feishuVerificationToken }
            : {}),
          ...(body.feishuEncryptKey !== undefined ? { feishuEncryptKey: body.feishuEncryptKey } : {}),
        })
        if (!merged.success) {
          await release()
          return writeError(merged.error.issues[0]?.message ?? "Provide updated fields or credentials to approve", 400)
        }
        const updated = await executeUpdateBotWebhook(
          ctx.env,
          db,
          req,
          ctx.actor.userId,
          ownedBot,
          targetId,
          merged.data,
        )
        if (!updated.ok) {
          await release()
          return writeError(updated.error, updated.status)
        }
        webhook = updated.webhook
        webhookUrl = updated.webhookUrl
        signingSecret = updated.signingSecret
        storedResult = {
          triggerId: updated.webhook.id,
          name: updated.webhook.name,
          provider: updated.webhook.provider,
          category: updated.webhook.category,
          transport: updated.webhook.transport,
          connectionStatus: updated.webhook.connectionStatus,
          ...(updated.webhook.botUsername ? { botUsername: updated.webhook.botUsername } : {}),
        }
      } else if (row.spec.action === "delete") {
        const targetId = row.spec.targetTriggerId
        if (!targetId) {
          await release()
          return writeError("Invalid trigger delete payload", 400)
        }
        const removed = await executeDeleteBotWebhook(
          ctx.env,
          db,
          ctx.actor.userId,
          ownedBot,
          ownedBot.id,
          targetId,
        )
        if (!removed.ok) {
          await release()
          return writeError(removed.error, removed.status)
        }
        deleted = true
        storedResult = {
          triggerId: removed.existing.id,
          name: removed.existing.name,
          provider: removed.existing.provider,
          category: removed.existing.category,
          transport: removed.existing.transport,
          deleted: true,
        }
      } else {
        const targetId = row.spec.targetTriggerId
        const senderId = row.spec.allowSender?.senderId
        if (!targetId || !senderId) {
          await release()
          return writeError("Invalid allow-sender payload", 400)
        }
        const allowed = await executeAllowBotImSender(
          ctx.env,
          db,
          ctx.actor.userId,
          ownedBot,
          targetId,
          senderId,
        )
        if (!allowed.ok) {
          await release()
          return writeError(allowed.error, allowed.status)
        }
        webhook = allowed.webhook
        added = allowed.added
        storedResult = {
          triggerId: allowed.webhook.id,
          name: allowed.webhook.name,
          provider: allowed.webhook.provider,
          category: allowed.webhook.category,
          transport: allowed.webhook.transport,
          connectionStatus: allowed.webhook.connectionStatus,
          added: allowed.added,
          senderId,
        }
      }

      const finalized = await queries.communityBotTriggerRequest.finalizeBotTriggerRequestApproval(
        db,
        ctx.actor.userId,
        requestId,
        decisionNonce,
        storedResult,
      )
      const botTrigger = queries.communityBotTriggerRequest.projectBotTriggerRequest(finalized.row)

      if (finalized.changed) {
        void broadcastToUserSafe(ctx.actor.userId, {
          type: WS_EVENTS.MESSAGE_UPDATED,
          channelId: finalized.row.channelId,
          messageId: finalized.row.messageId,
          botTrigger,
        })
        await notifyBotTriggerDecision(
          ctx.env,
          db,
          finalized.row.requesterId,
          "approved",
          finalized.row.spec.action,
          {
            name: storedResult.name,
            provider: storedResult.provider,
            triggerId: storedResult.triggerId,
            ...(storedResult.senderId ? { senderId: storedResult.senderId } : {}),
          },
          storedResult,
        )
      }

      const responsePayload: Record<string, unknown> = {
        botTrigger,
        ...(webhook ? { webhook } : {}),
        ...(webhookUrl !== undefined ? { webhookUrl } : {}),
        ...(signingSecret !== undefined ? { signingSecret } : {}),
        ...(webhook?.pairingCode ? { pairingCode: webhook.pairingCode, pairingExpiresAt: webhook.pairingExpiresAt } : {}),
        ...(deleted ? { deleted: true } : {}),
        ...(added !== undefined ? { added } : {}),
      }
      const res = writeJSON(responsePayload)
      res.headers.set("Cache-Control", "no-store")
      return res
    } catch (error) {
      await release()
      throw error
    }
  } catch (error) {
    if (error instanceof queries.communityBotTriggerRequest.BotTriggerRequestError) {
      const current = await queries.communityBotTriggerRequest.getBotTriggerRequest(
        db,
        requestId,
        { ownerId: ctx.actor.userId },
      )
      return botTriggerRequestFailure(error, {
        requestId,
        ...(current ? { status: current.status } : {}),
      })
    }
    return botTriggerRequestFailure(error)
  }
})
