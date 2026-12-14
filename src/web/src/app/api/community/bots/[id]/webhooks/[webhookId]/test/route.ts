import type { NextRequest } from "next/server"
import { nanoid } from "nanoid"
import { buildBotWebhookEventPrompt } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { withAuth } from "@/lib/middleware/auth-policy"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import {
  dispatchBotWebhookDelivery,
  toBotWebhookDelivery,
} from "@/lib/community/server/bot-webhook.server"
import { resolveBotTriggerTarget } from "@/lib/community/server/bot-webhook-mutations.server"

export const POST = withAuth(communityActorPolicy(), async (_req: NextRequest, ctx) => {
  const webhookId = ctx.params?.webhookId as string
  const db = getPrimaryDb(ctx.env.DB)

  const target = await resolveBotTriggerTarget(db, ctx.actor, ctx.params?.id as string)
  if (!target.ok) return writeError(target.error, target.status)

  const webhook = await queries.communityBotWebhook.getBotWebhookById(
    db,
    target.ownerUserId,
    target.botId,
    webhookId,
  )
  if (!webhook) return writeError("webhook not found", 404)

  const deliveryId = `whd_${nanoid(16)}`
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

  const dispatched = await dispatchBotWebhookDelivery(db, ctx.env, delivery)
  return writeJSON({ delivery: toBotWebhookDelivery(dispatched.delivery) })
})
