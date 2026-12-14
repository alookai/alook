import { withAuth } from "@/lib/middleware/auth-policy"
import type { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { requireServerAdmin } from "@/lib/community/server/permissions.server"

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  const userId = ctx.params?.userId
  if (!serverId) return writeError("missing server id", 400)
  if (!userId) return writeError("missing user id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerAdmin(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const removed = await queries.communityBan.unbanUserFromServer(db, serverId, userId)
  if (!removed) return writeError("ban not found", 404)

  return new Response(null, { status: 204 })
})
