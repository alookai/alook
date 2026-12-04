import type { NextRequest } from "next/server"
import { queries, withD1Retry } from "@alook/shared"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { getDb } from "@/lib/db"
import { requireServerMember } from "@/lib/community/permissions"
import { canonicalUserImage } from "@/lib/community/storage"
import { isBotActivityActive } from "@/lib/community/bot-activity-status"
import type { ChannelFollowingBotDto } from "../../../channels/[id]/following-bots/route"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getDb(ctx.env.DB)
  const access = await requireServerMember(db, serverId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)

  const rows = await withD1Retry(
    () => queries.communityBotFollow.listFollowingBotsForServer(db, serverId, ctx.userId),
    { route: "community/servers/following-bots:list" },
  )

  const channels: Record<string, ChannelFollowingBotDto[]> = {}
  for (const row of rows) {
    const list = channels[row.channelId] ?? (channels[row.channelId] = [])
    list.push({
      id: row.id,
      name: row.name,
      discriminator: row.discriminator,
      avatar: canonicalUserImage(row.id, row.image, row.avatarVersion),
      running: isBotActivityActive(row.statusEmoji, row.statusText),
      lastActivityAt: row.followUpdatedAt,
    })
  }

  const response = writeJSON({ channels })
  response.headers.set("Cache-Control", "private, no-store")
  return response
})
