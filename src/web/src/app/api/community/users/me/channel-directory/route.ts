import { withAuth } from "@/lib/middleware/auth-policy"
import { readCommunityResourceBundle } from "@/lib/community/server/attention-resources.server"
import { queries } from "@alook/shared/db"
import { getDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON } from "@/lib/middleware/helpers"

export const GET = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const db = getDb(ctx.env.DB)
  const directory = await queries.communityChannel.listChannelRefDirectoryForUser(
    db,
    ctx.userId,
  )
  const resources = await readCommunityResourceBundle(db, ctx.userId, { serverIds: directory.map(row => row.id), channelIds: directory.flatMap(row => row.channels.map(channel => channel.id)) })
  return writeJSON({ directory, resources })
})
