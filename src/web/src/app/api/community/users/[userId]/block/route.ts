import { withAuth } from "@/lib/middleware/auth-policy"
import { queries } from "@alook/shared/db"
import { WS_EVENTS } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"

export const POST = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const targetId = ctx.params?.userId as string

  // Bots cannot mutate the human friendship graph through this route.
  if (ctx.user?.isBot) return writeError("forbidden", 403)

  if (!targetId) return writeError("userId is required", 400)
  if (targetId === ctx.userId) return writeError("cannot block yourself", 400)

  const target = await queries.user.getUserPublic(db, targetId)
  if (!target) return writeError("user not found", 404)

  const result = await queries.communityFriendship.block(db, {
    blockerId: ctx.userId,
    targetId,
  })

  void broadcastToUserSafe(targetId, {
    type: WS_EVENTS.FRIEND_BLOCK,
    userId: ctx.userId,
  })
  void broadcastToUserSafe(ctx.userId, { type: WS_EVENTS.FRIEND_BLOCK, userId: targetId, blockedByViewer: true })

  // If blocking tore down an existing accepted friendship, tell the other
  // side so their friend list reflects it.
  if (result.removedFriendshipId) {
    void broadcastToUserSafe(targetId, {
      type: WS_EVENTS.FRIEND_REMOVE,
      friendshipId: result.removedFriendshipId,
    })
  }

  // Rehydrate any approval card referencing a pending row this block
  // soft-cancelled — an owner's Approve/Deny card or a J2 "waiting on
  // <addressee>" chip → a non-actionable "cancelled" chip.
  for (const b of result.broadcasts) void broadcastToUserSafe(b.userId, b.event)

  return writeJSON(result.row)
})
