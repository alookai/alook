import { withAuth } from "@/lib/middleware/auth-policy"
import { queries } from "@alook/shared/db"
import { ServerSetupDecisionSchema, WS_EVENTS } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeJSON, writeError, parseBody } from "@/lib/middleware/helpers"
import { completeServerSetupApproval, serverSetupFailure } from "@/lib/community/server/server-setup.server"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"

export const PATCH = withAuth(communityActorPolicy(), async (req, ctx) => {
  if (ctx.actor.kind !== "human" || ctx.actor.isBot) return writeError("Only the human owner can decide", 403)
  const [body, error] = await parseBody(req, ServerSetupDecisionSchema)
  if (error) return error
  const db = getPrimaryDb(ctx.env.DB)
  try {
    const result = await queries.communityServerSetup.decideServerSetupRequest(
      db,
      ctx.actor.userId,
      ctx.params?.id as string,
      body.decision,
    )
    const serverSetup = queries.communityServerSetup.projectServerSetupRequest(result.row)
    if (result.changed && result.row.status === "approved" && result.row.result) {
      await completeServerSetupApproval(
        ctx.env,
        db,
        ctx.actor.userId,
        result.row.requesterId,
        result.row.result,
        result.joinedMembers,
      )
    }
    if (result.changed) {
      await broadcastToUserSafe(ctx.actor.userId, {
        type: WS_EVENTS.MESSAGE_UPDATED,
        channelId: result.row.channelId,
        messageId: result.row.messageId,
        serverSetup,
      })
    }
    return writeJSON({ serverSetup })
  } catch (error) {
    if (error instanceof queries.communityServerSetup.ServerSetupError) {
      const current = await queries.communityServerSetup.getServerSetupRequest(
        db,
        ctx.params?.id as string,
        { ownerId: ctx.actor.userId },
      )
      return serverSetupFailure(error, {
        requestId: ctx.params?.id,
        ...(current ? { status: current.status } : {}),
      })
    }
    return serverSetupFailure(error)
  }
})
