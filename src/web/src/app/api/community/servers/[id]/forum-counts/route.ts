import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { getDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { requireServerMember } from "@/lib/community/server/permissions.server"
import { readCommunityServerChannelRows } from "@/lib/community/server/server-directory.server"

export const GET = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)
  const db = getDb(ctx.env.DB)
  let counts: Record<string, number>
  if (
    typeof (db as unknown as { select?: unknown })?.select === "function"
    && typeof queries.communityBatchReads?.countVisibleUnarchivedForumPosts === "function"
  ) {
    const resolved = await queries.communityBatchReads.countVisibleUnarchivedForumPosts(db, serverId, ctx.userId)
    if (resolved === null) return writeError("not a member of this server", 403)
    counts = resolved
  } else {
    const auth = await requireServerMember(db, serverId, ctx.userId)
    if (!auth.ok) return writeError(auth.error, auth.status)
    const channels = await readCommunityServerChannelRows(db, serverId, ctx.userId)
    counts = await queries.communityThread.countUnarchivedForumPosts(
      db,
      serverId,
      channels.filter(channel => channel.type === "forum").map(channel => channel.id),
    )
  }
  const response = writeJSON({ serverId, counts })
  response.headers.set("Cache-Control", "private, no-store")
  return response
})
