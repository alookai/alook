import { NextRequest } from "next/server"
import { WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"
import { requireChannelAccess } from "@/lib/community/server/permissions.server"

export const PUT = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const id = ctx.params?.id
  if (!id) return writeError("channel id required", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const access = await requireChannelAccess(db, id, ctx.userId)
  if (!access.ok) return writeError("thread not found", 404)

  const channel = access.value.channel
  if (channel.type !== "thread" || !channel.serverId || !channel.parentChannelId) {
    return writeError("thread not found", 404)
  }

  const result = await queries.communityThreadPin.pinThreadConversation(db, ctx.userId, id)
  if (result.status === "not-eligible") {
    return writeError("thread not found", 404)
  }
  if (result.status === "limit-reached") {
    return writeError(`You can pin up to ${result.limit} threads per channel`, 409)
  }

  await broadcastToUserSafe(ctx.userId, {
    type: WS_EVENTS.CHANNEL_PIN_CHANGED,
    channelId: id,
    pinnedAt: result.pinnedAt,
  })

  return writeJSON({ channelId: id, pinnedAt: result.pinnedAt })
})

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const id = ctx.params?.id
  if (!id) return writeError("channel id required", 400)

  const db = getPrimaryDb(ctx.env.DB)
  await queries.communityThreadPin.unpinThreadConversation(db, ctx.userId, id)

  await broadcastToUserSafe(ctx.userId, {
    type: WS_EVENTS.CHANNEL_PIN_CHANGED,
    channelId: id,
    pinnedAt: null,
  })

  return writeJSON({ channelId: id, pinnedAt: null })
})
