import { withAuth } from "@/lib/middleware/auth-policy"
import {
  formatHandle,
  queries,
  readBoundedJsonRequest,
  SERVER_SETUP_BODY_MAX_BYTES,
  ServerSetupSubmitSchema,
} from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy, requireBot } from "@/lib/middleware/community-actor"
import { writeJSON } from "@/lib/middleware/helpers"
import { serverSetupFailure } from "@/lib/community/server/server-setup.server"
import { dispatchCommittedMessage } from "@/lib/community/server/message-dispatcher.server"

export const POST = withAuth(communityActorPolicy(), async (req, ctx) => {
  const gate = requireBot(ctx.actor)
  if (!gate.ok) return gate.response
  const raw = await readBoundedJsonRequest(req, SERVER_SETUP_BODY_MAX_BYTES)
  if (!raw.ok && raw.reason === "oversized") {
    return writeJSON({ error: "Server setup request is too large", code: "REQUEST_TOO_LARGE" }, 413)
  }
  const parsed = ServerSetupSubmitSchema.safeParse(raw.ok ? raw.value : null)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const field = issue?.path.at(-1)
    return writeJSON(
      {
        error: issue?.message ?? "Invalid server setup proposal",
        code: field === "reason" && issue?.code === "too_small" ? "REASON_REQUIRED" : "INVALID_PROPOSAL",
        field,
      },
      400,
    )
  }
  const db = getPrimaryDb(ctx.env.DB)
  try {
    const result = await queries.communityServerSetup.submitServerSetupRequest(
      db,
      gate.bot.ownerUserId,
      gate.bot.userId,
      parsed.data,
    )
    if (result.isNew) await dispatchCommittedMessage(db, result.row.messageId)
    const owner = await queries.user.getUserPublic(db, gate.bot.ownerUserId)
    const channelCount = result.row.spec.categories.reduce((sum, category) => sum + category.channels.length, 0)
    return writeJSON(
      {
        kind: "server_setup_request",
        requestId: result.row.id,
        status: result.row.status,
        serverName: result.row.spec.name,
        channelCount,
        memberCount: result.row.spec.members.length,
        cardMessageId: result.row.messageId,
        dmRef: owner ? `/.dm/${formatHandle(owner.name, owner.discriminator)}` : null,
        hint: "Your owner must approve this request in DM before the server is created.",
      },
      result.isNew ? 201 : 200,
    )
  } catch (error) {
    return serverSetupFailure(error)
  }
})
