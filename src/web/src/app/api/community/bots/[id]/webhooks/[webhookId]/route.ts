import type { NextRequest } from "next/server"
import { BotWebhookUpdateSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { withAuth } from "@/lib/middleware/auth-policy"
import { parseBody, writeError, writeJSON } from "@/lib/middleware/helpers"
import {
  executeDeleteBotWebhook,
  executeUpdateBotWebhook,
} from "@/lib/community/server/bot-webhook-mutations.server"

export const PATCH = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const botId = ctx.params?.id as string
  const webhookId = ctx.params?.webhookId as string
  const db = getPrimaryDb(ctx.env.DB)

  const bot = await queries.communityBot.getBotOwnedBy(db, botId, ctx.userId)
  if (!bot) return writeError("webhook not found", 404)

  const [body, parseErr] = await parseBody(req, BotWebhookUpdateSchema)
  if (parseErr) return parseErr

  const result = await executeUpdateBotWebhook(
    ctx.env,
    db,
    req,
    ctx.userId,
    { id: bot.id, machineId: bot.machineId ?? null },
    webhookId,
    body,
  )
  if (!result.ok) return writeError(result.error, result.status)

  const payload: {
    webhook: typeof result.webhook
    webhookUrl?: string
    signingSecret?: string | null
  } = {
    webhook: result.webhook,
    ...(result.webhookUrl !== undefined ? { webhookUrl: result.webhookUrl } : {}),
    ...(result.signingSecret !== undefined ? { signingSecret: result.signingSecret } : {}),
  }

  const response = writeJSON(payload)
  if (payload.webhookUrl !== undefined || payload.signingSecret !== undefined) {
    response.headers.set("Cache-Control", "no-store")
  }
  return response
})

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const botId = ctx.params?.id as string
  const webhookId = ctx.params?.webhookId as string
  const db = getPrimaryDb(ctx.env.DB)

  const bot = await queries.communityBot.getBotOwnedBy(db, botId, ctx.userId)
  const result = await executeDeleteBotWebhook(
    ctx.env,
    db,
    ctx.userId,
    bot ? { id: bot.id, machineId: bot.machineId ?? null } : null,
    botId,
    webhookId,
  )
  if (!result.ok) return writeError(result.error, result.status)

  return writeJSON({ deleted: true })
})
