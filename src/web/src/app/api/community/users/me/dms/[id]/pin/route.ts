import { NextRequest } from "next/server"
import { WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"

export const PUT = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const id = ctx.params?.id
  if (!id) return writeError("channel id required", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const result = await queries.communityDmPin.pinDmConversation(db, ctx.userId, id)
  if (!result.pinned || !result.pinnedAt) {
    return writeError("direct message conversation not found", 404)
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
  await queries.communityDmPin.unpinDmConversation(db, ctx.userId, id)

  await broadcastToUserSafe(ctx.userId, {
    type: WS_EVENTS.CHANNEL_PIN_CHANGED,
    channelId: id,
    pinnedAt: null,
  })

  return writeJSON({ channelId: id, pinnedAt: null })
})
