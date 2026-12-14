import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { requireServerCapability } from "@/lib/community/server/permissions.server"

export const DELETE = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const token = ctx.params?.token
  if (!token) return writeError("invite token is required", 400)

  const db = getPrimaryDb(ctx.env.DB)

  const invite = await queries.communityInvite.getInviteByToken(db, token)
  if (!invite) return writeError("invite not found", 404)

  const auth = await requireServerCapability(
    db,
    invite.serverId,
    ctx.userId,
    "server.revoke_invite",
    { inviteCreatorId: invite.createdBy },
  )
  if (!auth.ok) return writeError(auth.error, auth.status)

  await queries.communityInvite.revokeInvite(db, invite.id)

  return new Response(null, { status: 204 })
})
