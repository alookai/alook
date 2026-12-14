import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getDb, getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { WS_EVENTS, CommunityResourceWsEventSchema, communityChannelResourceFromStorage } from "@alook/shared"
import { requireServerMember } from "@/lib/community/server/permissions.server"
import { broadcastToUserSafe, fanOutToUsers } from "@/lib/community/server/fanout.server"
import { postChannelSystemMessage } from "@/lib/community/server/message-send.server"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getDb(ctx.env.DB)
  const auth = await requireServerMember(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)
  const member = auth.value!

  const [unattendedPrivateChannels, memberOwnedBotIds] = await Promise.all([
    queries.communityMember.listUnattendedPrivateChannelsForOwnerBots(
      db,
      serverId,
      ctx.userId,
    ),
    queries.communityMember.listOwnedBotIdsInServer(
      db,
      serverId,
      ctx.userId,
    ),
  ])

  return writeJSON({
    serverId,
    allowBotInPrivateWithoutOwner: Boolean(member.allowBotInPrivateWithoutOwner),
    unattendedPrivateChannels,
    memberOwnedBotIds,
  })
})

export const PATCH = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerMember(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const [body, bodyErr] = await parseJsonBody<{ allowBotInPrivateWithoutOwner?: unknown }>(req)
  if (bodyErr) return bodyErr
  if (typeof body.allowBotInPrivateWithoutOwner !== "boolean") {
    return writeError("allowBotInPrivateWithoutOwner must be a boolean", 400)
  }

  const updated = await queries.communityMember.setAllowBotInPrivateWithoutOwner(db, {
    serverId,
    userId: ctx.userId,
    allow: body.allowBotInPrivateWithoutOwner,
  })
  if (!updated) return writeError("not a member of this server", 403)

  if (updated.joinedChannels.length > 0) {
    const [owner] = await queries.user.getUsersByIds(db, [ctx.userId])
    const ownerName = owner?.name || "A member"

    await Promise.all(
      updated.joinedChannels.map(async (entry) => {
        const channelRow = await queries.communityChannel.getChannel(db, entry.channelId)
        if (!channelRow || channelRow.serverId !== serverId) return

        const recipients = await queries.communityChannel.getPrivateChannelAudienceUserIds(
          db,
          entry.channelId,
        )
        const notifyUsers = [...new Set([...recipients, ctx.userId])]

        await Promise.all([
          fanOutToUsers(notifyUsers, {
            type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
            relation: "access",
            present: true,
            serverId,
            channelId: entry.channelId,
            userId: ctx.userId,
          }),
          channelRow.type === "text" || channelRow.type === "forum"
            ? broadcastToUserSafe(
                ctx.userId,
                CommunityResourceWsEventSchema.parse({
                  type: WS_EVENTS.CHANNEL_CREATE,
                  serverId,
                  channel: communityChannelResourceFromStorage(channelRow),
                }),
              )
            : Promise.resolve(),
        ])

        if (channelRow.type === "text") {
          const botList = entry.bots.map((bot) => bot.name).join(", ")
          await postChannelSystemMessage(db, {
            channelId: entry.channelId,
            serverId,
            authorId: ctx.userId,
            authorKind: "human",
            content: `${ownerName} joined because their bot (${botList}) is in this channel`,
          })
        }
      }),
    )
  }

  return writeJSON({
    serverId,
    allowBotInPrivateWithoutOwner: updated.allowBotInPrivateWithoutOwner,
    joinedChannels: updated.joinedChannels,
  })
})
