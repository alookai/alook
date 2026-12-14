import { withAuth } from "@/lib/middleware/auth-policy"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"

export const POST = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const targetId = ctx.params?.userId as string

  // Bots cannot mutate the human friendship graph through this route.
  if (ctx.user?.isBot) return writeError("forbidden", 403)

  if (!targetId) return writeError("userId is required", 400)

  const result = await queries.communityFriendship.unblock(db, {
    blockerId: ctx.userId,
    targetId,
  })

  // Unblock is idempotent — no-op if the relationship is already gone.
  return writeJSON({ ok: true, removed: result ?? null })
})
