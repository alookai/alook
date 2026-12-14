import type { NextRequest } from "next/server"
import { BotWebhookCreateSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getDb, getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { withAuth } from "@/lib/middleware/auth-policy"
import { parseBody, writeError, writeJSON } from "@/lib/middleware/helpers"
import { toBotWebhookSummary } from "@/lib/community/server/bot-webhook.server"
import {
  executeCreateBotWebhook,
  getBotMachineContext,
  resolveBotTriggerTarget,
} from "@/lib/community/server/bot-webhook-mutations.server"

export const GET = withAuth(communityActorPolicy(), async (_req: NextRequest, ctx) => {
  const db = getDb(ctx.env.DB)
  const target = await resolveBotTriggerTarget(db, ctx.actor, ctx.params?.id as string)
  if (!target.ok) return writeError(target.error, target.status)

  const [{ webhooks, lastDeliveryByWebhookId }, machineContext] = await Promise.all([
    queries.communityBotWebhook.listBotWebhooks(db, target.ownerUserId, target.botId),
    getBotMachineContext(db, target.ownerUserId, target.bot.machineId),
  ])

  return writeJSON({
    webhooks: webhooks.map((webhook) =>
      toBotWebhookSummary(webhook, lastDeliveryByWebhookId[webhook.id] ?? null, machineContext),
    ),
  })
})

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const botId = ctx.params?.id as string
  const db = getPrimaryDb(ctx.env.DB)
  const bot = await queries.communityBot.getBotOwnedBy(db, botId, ctx.userId)
  if (!bot) return writeError("bot not found", 404)

  const [body, parseErr] = await parseBody(req, BotWebhookCreateSchema)
  if (parseErr) return parseErr

  const result = await executeCreateBotWebhook(
    ctx.env,
    db,
    req,
    ctx.userId,
    { id: bot.id, machineId: bot.machineId ?? null },
    body,
  )
  if (!result.ok) return writeError(result.error, result.status)

  const response = writeJSON(
    {
      webhook: result.webhook,
      ...(result.webhookUrl !== undefined ? { webhookUrl: result.webhookUrl } : {}),
      signingSecret: result.signingSecret,
    },
    201,
  )
  response.headers.set("Cache-Control", "no-store")
  return response
})
