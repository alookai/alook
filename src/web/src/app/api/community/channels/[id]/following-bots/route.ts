import type { NextRequest } from "next/server"
import { queries, withD1Retry } from "@alook/shared"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { getDb } from "@/lib/db"
import { requireMessageSurfaceAccess } from "@/lib/community/permissions"
import { canonicalUserImage } from "@/lib/community/storage"
import { isBotActivityActive } from "@/lib/community/bot-activity-status"

export type ChannelFollowingBotDto = {
  id: string
  name: string
  discriminator: string
  avatar: string | null
  running: boolean
  lastActivityAt: string
}

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getDb(ctx.env.DB)
  const access = await requireMessageSurfaceAccess(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)

  const rows = await withD1Retry(
    () => queries.communityBotFollow.listFollowingBotsForChannel(db, channelId),
    { route: "community/channels/following-bots:list" },
  )

  const bots: ChannelFollowingBotDto[] = rows.map((row) => ({
    id: row.id,
    name: row.name,
    discriminator: row.discriminator,
    avatar: canonicalUserImage(row.id, row.image, row.avatarVersion),
    running: isBotActivityActive(row.statusEmoji, row.statusText),
    lastActivityAt: row.lastActivityAt,
  }))

  return writeJSON({ bots })
})
