import type { NextRequest } from "next/server"
import { BOT_WEBHOOK_DELIVERY_LIST_DEFAULT } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getDb } from "@/lib/db"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { withAuth } from "@/lib/middleware/auth-policy"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { toBotWebhookDelivery } from "@/lib/community/server/bot-webhook.server"
import { resolveBotTriggerTarget } from "@/lib/community/server/bot-webhook-mutations.server"

export const GET = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const webhookId = ctx.params?.webhookId as string
  const db = getDb(ctx.env.DB)

  const target = await resolveBotTriggerTarget(db, ctx.actor, ctx.params?.id as string)
  if (!target.ok) return writeError(target.error, target.status)

  const webhook = await queries.communityBotWebhook.getBotWebhookById(
    db,
    target.ownerUserId,
    target.botId,
    webhookId,
  )
  if (!webhook) return writeError("webhook not found", 404)

  const limitParam = req.nextUrl.searchParams.get("limit")
  const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : BOT_WEBHOOK_DELIVERY_LIST_DEFAULT
  const limit = Number.isFinite(parsedLimit)
    ? Math.max(1, Math.min(50, parsedLimit))
    : BOT_WEBHOOK_DELIVERY_LIST_DEFAULT

  const rows = await queries.communityBotWebhook.listBotWebhookDeliveries(
    db,
    target.ownerUserId,
    target.botId,
    webhookId,
    limit,
  )

  return writeJSON({ deliveries: rows.map(toBotWebhookDelivery) })
})
