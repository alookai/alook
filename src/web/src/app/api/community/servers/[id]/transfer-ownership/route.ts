import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { WS_EVENTS } from "@alook/shared"
import { fanOutToServerMembers } from "@/lib/community/server/fanout.server"
import { requireServerCapability } from "@/lib/community/server/permissions.server"

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerCapability(db, serverId, ctx.userId, "server.transfer_ownership")
  if (!auth.ok) return writeError(auth.error, auth.status)

  const [body, bodyErr] = await parseJsonBody<{ targetUserId?: unknown }>(req)
  if (bodyErr) return bodyErr
  const targetUserId = typeof body.targetUserId === "string" ? body.targetUserId.trim() : ""
  if (!targetUserId) return writeError("targetUserId is required", 400)

  const result = await queries.communityServer.transferServerOwnership(db, {
    serverId,
    currentOwnerId: ctx.userId,
    targetUserId,
  })
  if (!result.ok) {
    switch (result.reason) {
      case "not_found":
        return writeError("server not found", 404)
      case "not_owner":
        return writeError("only the server owner can transfer ownership", 403)
      case "same_user":
        return writeError("cannot transfer ownership to yourself", 400)
      case "target_not_member":
        return writeError("target user is not a member of this server", 400)
      case "target_is_bot":
        return writeError("cannot transfer ownership to a bot", 400)
    }
  }

  await Promise.all([
    fanOutToServerMembers(serverId, {
      type: WS_EVENTS.SERVER_UPDATE,
      serverId,
      changes: { ownerId: targetUserId },
    }),
    fanOutToServerMembers(serverId, {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId,
      memberId: result.newOwnerMember.id,
      userId: result.newOwnerMember.userId,
      changes: { role: "owner" },
    }),
    fanOutToServerMembers(serverId, {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId,
      memberId: result.oldOwnerMember.id,
      userId: result.oldOwnerMember.userId,
      changes: { role: "admin" },
    }),
  ])

  return writeJSON({
    server: result.server,
    oldOwnerMember: result.oldOwnerMember,
    newOwnerMember: result.newOwnerMember,
  })
})
