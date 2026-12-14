import { withAuth } from "@/lib/middleware/auth-policy"
import { BOT_TRIGGER_REQUEST_BODY_MAX_BYTES, BotTriggerRequestSubmitSchema, findForbiddenBotSecretField, formatHandle, readBoundedJsonRequest } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy, requireBot } from "@/lib/middleware/community-actor"
import { writeJSON } from "@/lib/middleware/helpers"
import { botTriggerRequestFailure } from "@/lib/community/server/bot-trigger-request.server"
import { dispatchCommittedMessage } from "@/lib/community/server/message-dispatcher.server"

export const POST = withAuth(communityActorPolicy(), async (req, ctx) => {
  const gate = requireBot(ctx.actor)
  if (!gate.ok) return gate.response

  const raw = await readBoundedJsonRequest(req, BOT_TRIGGER_REQUEST_BODY_MAX_BYTES)
  if (!raw.ok && raw.reason === "oversized") {
    return writeJSON({ error: "Trigger request is too large", code: "REQUEST_TOO_LARGE" }, 413)
  }

  const forbiddenSecret = findForbiddenBotSecretField(raw.ok ? raw.value : null)
  if (forbiddenSecret) {
    return writeJSON(
      {
        error: `Bots cannot submit secret field "${forbiddenSecret}"; your owner enters API keys and secrets directly on the DM approval card`,
        code: "SECRETS_ENTERED_BY_OWNER_ON_APPROVAL",
        field: forbiddenSecret,
      },
      400,
    )
  }

  const parsed = BotTriggerRequestSubmitSchema.safeParse(raw.ok ? raw.value : null)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const field = issue?.path.at(-1)
    return writeJSON(
      {
        error: issue?.message ?? "Invalid trigger proposal",
        code: field === "reason" && issue?.code === "too_small" ? "REASON_REQUIRED" : "INVALID_PROPOSAL",
        field,
      },
      400,
    )
  }

  const db = getPrimaryDb(ctx.env.DB)
  try {
    const result = await queries.communityBotTriggerRequest.submitBotTriggerRequest(
      db,
      gate.bot.ownerUserId,
      gate.bot.userId,
      parsed.data,
    )
    if (result.isNew) await dispatchCommittedMessage(db, result.row.messageId)
    const owner = await queries.user.getUserPublic(db, gate.bot.ownerUserId)
    return writeJSON(
      {
        kind: "bot_trigger_request",
        requestId: result.row.id,
        status: result.row.status,
        action: result.row.spec.action,
        provider: result.row.spec.provider,
        targetName: result.row.spec.targetName,
        ...(result.row.spec.targetTriggerId ? { targetTriggerId: result.row.spec.targetTriggerId } : {}),
        cardMessageId: result.row.messageId,
        dmRef: owner ? `/.dm/${formatHandle(owner.name, owner.discriminator)}` : null,
        hint: "Your owner must approve this request in DM (and enter any required API keys/tokens on the approval card) before any trigger changes take effect.",
      },
      result.isNew ? 201 : 200,
    )
  } catch (error) {
    return botTriggerRequestFailure(error)
  }
})
