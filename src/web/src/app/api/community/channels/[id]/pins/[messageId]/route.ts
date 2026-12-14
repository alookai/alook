import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { WS_EVENTS } from "@alook/shared"
import { fanOutToChannel } from "@/lib/community/server/fanout.server"
import { requireChannelMember, requireServerAdmin } from "@/lib/community/server/permissions.server"
import { requirePinnableSurface } from "@/lib/community/channels/channel-write-guard"

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  const messageId = ctx.params?.messageId
  if (!channelId || !messageId) return writeError("missing params", 400)

  const db = getPrimaryDb(ctx.env.DB)

  const channel = await queries.communityChannel.getChannel(db, channelId)
  if (!channel || (channel.type === "work_thread" && channel.creatorId !== ctx.userId)) {
    return writeError("channel not found", 404)
  }

  const pinnable = requirePinnableSurface(channel.type)
  if (!pinnable.ok) return writeError(pinnable.error, pinnable.status)

  const access = await requireChannelMember(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)

  // Unpinning is a moderation action — require admin / owner.
  const auth = await requireServerAdmin(db, channel.serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  await queries.communityPin.unpinMessage(db, { channelId, messageId })

  void fanOutToChannel(channelId, {
    type: WS_EVENTS.PIN_REMOVE,
    channelId,
    messageId,
  })

  return new Response(null, { status: 204 })
})
