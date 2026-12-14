import { withAuth } from "@/lib/middleware/auth-policy"
import { queries } from "@alook/shared/db"

import { getDb } from "@/lib/db"
import { requireChannelAccess } from "@/lib/community/server/permissions.server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"

export const GET = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)
  const db = getDb(ctx.env.DB)
  const access = await requireChannelAccess(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)
  const tags = await queries.communityMessageTag.listDistinctTagsForChannel(db, channelId)
  return writeJSON({ tags })
})
