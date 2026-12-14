import type { NextRequest } from "next/server"
import { BotImAllowSenderRequestSchema } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { withAuth } from "@/lib/middleware/auth-policy"
import { parseBody, writeError, writeJSON } from "@/lib/middleware/helpers"
import { executeAllowBotImSender } from "@/lib/community/server/bot-webhook-mutations.server"

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const botId = ctx.params?.id as string
  const webhookId = ctx.params?.webhookId as string
  const db = getPrimaryDb(ctx.env.DB)

  const bot = await queries.communityBot.getBotOwnedBy(db, botId, ctx.userId)
  if (!bot) return writeError("bot not found", 404)

  const [body, parseErr] = await parseBody(req, BotImAllowSenderRequestSchema)
  if (parseErr) return parseErr

  const result = await executeAllowBotImSender(
    ctx.env,
    db,
    ctx.userId,
    { id: bot.id, machineId: bot.machineId ?? null },
    webhookId,
    body.senderId,
  )
  if (!result.ok) return writeError(result.error, result.status)

  return writeJSON({
    webhook: result.webhook,
    added: result.added,
  })
})
