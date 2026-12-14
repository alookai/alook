import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { getDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { isGroupDm } from "@alook/shared"
import { requireChannelAccess } from "@/lib/community/server/permissions.server"
import { canonicalUserImage } from "@/lib/community/storage"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getDb(ctx.env.DB)
  const access = await requireChannelAccess(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)

  const anchor = access.value.anchor
  if (!anchor.serverId || isGroupDm(anchor.type)) {
    return writeError("permissions are only supported on server channels", 400)
  }

  const state = await queries.communityChannel.listServerChannelPermissionStates(
    db,
    {
      id: anchor.id,
      serverId: anchor.serverId,
      creatorId: anchor.creatorId,
      postingPolicy: anchor.postingPolicy,
      botDefaultPermission: anchor.botDefaultPermission,
    },
    access.value.isPrivate,
  )

  return writeJSON({
    channelId: anchor.id,
    postingPolicy: state.postingPolicy,
    botDefaultPermission: state.botDefaultPermission,
    overrides: state.overrides.map((row) => ({
      userId: row.userId,
      permission: row.permission,
      name: row.name,
      discriminator: row.discriminator,
      avatar: canonicalUserImage(row.userId, row.image, row.avatarVersion ?? 0) ?? "",
      avatarVersion: row.avatarVersion ?? 0,
      role: row.role,
      kind: row.isBot && row.ownerUserId === ctx.userId ? ("bot" as const) : ("human" as const),
      addedBy: row.addedBy,
      addedAt: row.addedAt,
    })),
    readOnlyUserIds: state.readOnlyUserIds,
    noAccessUserIds: state.noAccessUserIds,
  })
})
