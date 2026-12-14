import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"

/**
 * POST /api/community/friends/[id]/owner-decision — body `{ decision }`. The
 * bot owner approves or denies a gated friend row via their DM card.
 * Dispatches to `ownerDecideOnRow`, which encapsulates all four cases.
 */
export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const id = ctx.params?.id as string

  // The deciding owner is human by definition; keep the invariant testable.
  if (ctx.user?.isBot) return writeError("forbidden", 403)

  if (!id) return writeError("friendship id is required", 400)

  const [body, bodyErr] = await parseJsonBody<{ decision?: unknown }>(req)
  if (bodyErr) return bodyErr
  if (body.decision !== "approve" && body.decision !== "deny") {
    return writeError("decision must be 'approve' or 'deny'", 400)
  }

  const result = await queries.communityFriendship.ownerDecideOnRow(db, {
    friendshipId: id,
    actorId: ctx.userId,
    decision: body.decision,
  })
  if (!result.ok) {
    if (result.reason === "forbidden") return writeError("forbidden", 403)
    return writeError("already_resolved", 409)
  }

  for (const b of result.broadcasts) {
    await broadcastToUserSafe(b.userId, b.event)
  }

  return writeJSON({ status: result.friendship.status, friendshipId: id })
})
