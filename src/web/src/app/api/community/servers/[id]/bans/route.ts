import { withAuth } from "@/lib/middleware/auth-policy"
import type { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getDb, getPrimaryDb } from "@/lib/db"
import { canManageServer, isServerOwner, MAX_SERVER_BAN_REASON_LENGTH, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { requireServerAdmin } from "@/lib/community/server/permissions.server"
import {
  broadcastToUserSafe,
  fanOutToChannel,
  publishServerMemberLeaves,
} from "@/lib/community/server/fanout.server"
import { canonicalUserImage } from "@/lib/community/storage"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getDb(ctx.env.DB)
  const auth = await requireServerAdmin(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const rows = await queries.communityBan.listServerBans(db, serverId)
  const bans = rows.map((row) => ({
    userId: row.userId,
    name: row.userName ?? "Deleted user",
    discriminator: row.userDiscriminator ?? "0000",
    avatar: canonicalUserImage(row.userId, row.userImage, row.userAvatarVersion),
    avatarVersion: row.userAvatarVersion ?? 0,
    isBot: row.userIsBot === true,
    reason: row.reason,
    bannedBy: row.bannedBy,
    bannedByName: row.bannedByName ?? "Deleted user",
    createdAt: row.createdAt,
  }))

  return writeJSON({ serverId, bans })
})

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerAdmin(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)
  const caller = auth.value!

  const [body, bodyErr] = await parseJsonBody<{ userId?: unknown; reason?: unknown }>(req)
  if (bodyErr) return bodyErr

  const targetUserId = typeof body.userId === "string" ? body.userId.trim() : ""
  if (!targetUserId) return writeError("userId is required", 400)

  if (targetUserId === caller.userId) {
    return writeError("cannot ban yourself", 400)
  }

  let reason: string | null = null
  if (body.reason !== undefined && body.reason !== null) {
    if (typeof body.reason !== "string") {
      return writeError("reason must be a string", 400)
    }
    const trimmed = body.reason.trim()
    if (trimmed.length > MAX_SERVER_BAN_REASON_LENGTH) {
      return writeError(`reason must be at most ${MAX_SERVER_BAN_REASON_LENGTH} characters`, 400)
    }
    reason = trimmed.length > 0 ? trimmed : null
  }

  const targetUser = await queries.user.getUserInternal(db, targetUserId)
  if (!targetUser) return writeError("user not found", 404)

  const existingMember = await queries.communityMember.getMember(db, serverId, targetUserId)
  if (existingMember) {
    if (isServerOwner(existingMember.role)) {
      return writeError("cannot ban the server owner", 403)
    }
    if (canManageServer(existingMember.role) && !isServerOwner(caller.role)) {
      return writeError("only the owner can ban an admin", 403)
    }
  } else {
    const server = await queries.communityServer.getServer(db, serverId)
    if (server?.ownerId === targetUserId) {
      return writeError("cannot ban the server owner", 403)
    }
  }

  const targetIsBot = targetUser.isBot === true
  const botIdsToCascade = targetIsBot
    ? []
    : await queries.communityMember.listOwnerBotsInServer(db, serverId, targetUserId)

  const result = await queries.communityBan.banUserFromServer(db, {
    serverId,
    targetUserId,
    bannedBy: ctx.userId,
    reason,
    botUserIds: botIdsToCascade,
  })

  const removedUserIds = [
    ...(result.wasMember ? [targetUserId] : []),
    ...botIdsToCascade,
  ]
  const updatedAt = new Date().toISOString()

  await Promise.all([
    ...(removedUserIds.length > 0
      ? [publishServerMemberLeaves(serverId, removedUserIds)]
      : []),
    ...(result.wasMember && !targetIsBot
      ? [broadcastToUserSafe(targetUserId, { type: WS_EVENTS.SERVER_RAIL_CHANGED })]
      : []),
    ...result.removedBotFollows.map((follow) =>
      fanOutToChannel(follow.channelId, {
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId: follow.channelId,
        serverId: follow.serverId,
        botId: follow.botId,
        state: "unfollowed",
        updatedAt,
      }),
    ),
  ])

  return writeJSON(
    {
      ban: {
        userId: result.ban.userId,
        name: targetUser.name,
        discriminator: targetUser.discriminator,
        avatar: canonicalUserImage(targetUser.id, targetUser.image, targetUser.avatarVersion),
        avatarVersion: targetUser.avatarVersion ?? 0,
        isBot: targetIsBot,
        reason: result.ban.reason,
        bannedBy: result.ban.bannedBy,
        createdAt: result.ban.createdAt,
      },
    },
    201,
  )
})
