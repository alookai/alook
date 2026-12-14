import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getDb, getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { canManageServer, evaluateChannelCapability, isGroupDm, isThread, normalizeChannelPostingPolicy, WS_EVENTS, CommunityResourceWsEventSchema } from "@alook/shared"
import { requireChannelAccess } from "@/lib/community/server/permissions.server"
import { fanOutToChannel, fanOutToServerMembers } from "@/lib/community/server/fanout.server"
import { canonicalUserImage } from "@/lib/community/storage"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getDb(ctx.env.DB)
  const access = await requireChannelAccess(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)

  const anchor = access.value.anchor
  if (!anchor.serverId || isGroupDm(anchor.type)) {
    return writeError("posters are only supported on server channels", 400)
  }

  const rows = await queries.communityChannel.listChannelPosters(db, anchor.id, anchor.serverId)
  return writeJSON({
    channelId: anchor.id,
    postingPolicy: normalizeChannelPostingPolicy(anchor.postingPolicy),
    posters: rows.map((row) => ({
      userId: row.userId,
      name: row.name,
      discriminator: row.discriminator,
      avatar: canonicalUserImage(row.userId, row.image, row.avatarVersion ?? 0) ?? "",
      avatarVersion: row.avatarVersion ?? 0,
      role: row.role,
      kind: row.isBot ? ("bot" as const) : ("human" as const),
      addedBy: row.addedBy,
      addedAt: row.addedAt,
    })),
  })
})

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const access = await requireChannelAccess(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)

  const channel = access.value.channel
  if (!channel.serverId || channel.parentChannelId || isGroupDm(channel.type) || isThread(channel.type)) {
    return writeError("posters are only supported on top-level server channels", 400)
  }

  const canManage = evaluateChannelCapability(
    { userId: ctx.userId, role: access.value.member.role },
    "channel.manage_posting_policy",
    {
      isPrivate: access.value.isPrivate,
      isCreator: access.value.isCreator,
      isChannelMember: true,
      postingPolicy: channel.postingPolicy,
    },
  )
  if (!canManage) return writeError("admin permission required", 403)

  const [body, bodyErr] = await parseJsonBody<{ userId?: unknown }>(req)
  if (bodyErr) return bodyErr

  const targetUserId = typeof body.userId === "string" ? body.userId.trim() : ""
  if (!targetUserId) return writeError("userId is required", 400)

  const targetMembers = await queries.communityMember.getMembersByUserIds(db, channel.serverId, [targetUserId])
  const targetMember = targetMembers[0]
  if (!targetMember) return writeError("user is not a member of this server", 404)

  if (!targetMember.userIsBot && canManageServer(targetMember.role)) {
    return writeError("admins and owners can already post", 400)
  }

  if (access.value.isPrivate) {
    const hasAccess = channel.creatorId === targetUserId
      || await queries.communityChannel.isChannelMember(db, channel.id, targetUserId, "access")
    if (!hasAccess) {
      return writeError("user does not have access to this private channel", 400)
    }
  }

  await queries.communityChannel.addChannelPoster(db, {
    channelId: channel.id,
    userId: targetUserId,
    addedBy: ctx.userId,
  })

  const event = CommunityResourceWsEventSchema.parse({
    type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
    serverId: channel.serverId,
    channelId: channel.id,
    userId: targetUserId,
    present: true,
  })
  const permEvent = CommunityResourceWsEventSchema.parse({
    type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
    serverId: channel.serverId,
    channelId: channel.id,
    userId: targetUserId,
    permission: "write",
  })
  if (access.value.isPrivate) {
    await fanOutToChannel(channel.id, event)
    await fanOutToChannel(channel.id, permEvent)
  } else {
    await fanOutToServerMembers(channel.serverId, event)
    await fanOutToServerMembers(channel.serverId, permEvent)
  }

  return writeJSON({ ok: true, channelId: channel.id, userId: targetUserId }, 201)
})
