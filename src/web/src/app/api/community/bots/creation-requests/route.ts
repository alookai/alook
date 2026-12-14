import { withAuth } from "@/lib/middleware/auth-policy"
import { queries } from "@alook/shared/db"
import { BotCreationSubmitSchema, BOT_CREATION_BODY_MAX_BYTES, readBoundedJsonRequest, formatHandle } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy, requireBotOrWorkThread } from "@/lib/middleware/community-actor"
import { writeJSON } from "@/lib/middleware/helpers"
import { botCreationFailure } from "@/lib/community/server/bot-creation.server"
import { dispatchCommittedMessage } from "@/lib/community/server/message-dispatcher.server"

export const POST = withAuth(communityActorPolicy({ allowWorkThreadMachine: true }), async (req, ctx) => {
  const gate = requireBotOrWorkThread(ctx.actor)
  if (!gate.ok) return gate.response
  const actor = gate.actor
  const workThreadId = actor.kind === "work_thread_machine" ? actor.workThreadId : undefined
  const raw = await readBoundedJsonRequest(req, BOT_CREATION_BODY_MAX_BYTES)
  if (!raw.ok && raw.reason === "oversized") return writeJSON({ error: "Creation request is too large", code: "REQUEST_TOO_LARGE" }, 413)
  const parsed = BotCreationSubmitSchema.safeParse(raw.ok ? raw.value : null)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const index = issue?.path[0] === "bots" && typeof issue.path[1] === "number" ? issue.path[1] + 1 : undefined
    return writeJSON({ error: issue?.message ?? "Invalid creation proposal", code: issue?.path.at(-1) === "reason" && issue.code === "too_small" ? "REASON_REQUIRED" : "INVALID_PROPOSAL", ...(index ? { itemIndex: index } : {}), field: issue?.path.at(-1) }, 400)
  }
  const db = getPrimaryDb(ctx.env.DB)
  try {
    const result = workThreadId
      ? await queries.communityBotCreation.submitCreationRequest(db, actor.ownerUserId, actor.userId, parsed.data, { targetChannelId: workThreadId })
      : await queries.communityBotCreation.submitCreationRequest(db, actor.ownerUserId, actor.userId, parsed.data)
    if (result.isNew) await dispatchCommittedMessage(db, result.row.messageId)
    const owner = workThreadId ? null : await queries.user.getUserPublic(db, actor.ownerUserId)
    return writeJSON({ kind: "bot_creation_request", requestId: result.row.id, status: result.row.status, count: result.row.bots.length,
      cardMessageId: result.row.messageId, dmRef: owner ? `/.dm/${formatHandle(owner.name, owner.discriminator)}` : null,
      hint: workThreadId
        ? "Your owner must approve this request in the work thread before any bots are created."
        : "Your owner must approve this request in DM before any bots are created." }, result.isNew ? 201 : 200)
  } catch (error) { return botCreationFailure(error) }
})
