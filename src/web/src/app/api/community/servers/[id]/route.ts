import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { isServerOwner, isServerPolicyScope, isServerDefaultNotificationLevel, isValidServerTheme, MAX_SERVER_NAME_LENGTH, MAX_SERVER_DESCRIPTION_LENGTH, WS_EVENTS, slugify, isReservedServerName, type ServerCapability, type ServerPolicyScope, type ServerDefaultNotificationLevel } from "@alook/shared"
import { broadcastDeliveriesSafe, fanOutToServerMembers, fanOutToUsers } from "@/lib/community/server/fanout.server"
import { requireServerCapabilities } from "@/lib/community/server/permissions.server"
import { scheduleCommunityMediaCleanup } from "@/lib/community/server/community-media-cleanup.server"
import { isOwnedServerIconKey } from "@/lib/community/storage"

export const PATCH = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)

  const [body, bodyErr] = await parseJsonBody<{
    name?: string
    description?: string
    invitePolicy?: unknown
    privateChannelCreatePolicy?: unknown
    defaultNotificationLevel?: unknown
    theme?: unknown
  }>(req)
  if (bodyErr) return bodyErr

  const requiredCapabilities: ServerCapability[] = []
  if (body.name !== undefined || body.description !== undefined) {
    requiredCapabilities.push("server.edit_profile")
  }
  if (
    body.invitePolicy !== undefined ||
    body.privateChannelCreatePolicy !== undefined ||
    body.defaultNotificationLevel !== undefined
  ) {
    requiredCapabilities.push("server.manage_permissions")
  }
  if (body.theme !== undefined) {
    requiredCapabilities.push("server.manage_theme")
  }
  if (requiredCapabilities.length === 0) {
    requiredCapabilities.push("server.edit_profile")
  }

  const auth = await requireServerCapabilities(db, serverId, ctx.userId, requiredCapabilities)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const changes: {
    name?: string
    description?: string
    invitePolicy?: ServerPolicyScope
    privateChannelCreatePolicy?: ServerPolicyScope
    defaultNotificationLevel?: ServerDefaultNotificationLevel
    theme?: string | null
  } = {}
  if (body.name !== undefined) {
    if (typeof body.name !== "string") {
      return writeError("name must be a string", 400)
    }
    const trimmed = body.name.trim()
    if (!trimmed || trimmed.length > MAX_SERVER_NAME_LENGTH) {
      return writeError(`name must be 1-${MAX_SERVER_NAME_LENGTH} characters`, 400)
    }
    const normalized = slugify(trimmed)
    if (!normalized) {
      return writeError("name is required", 400)
    }
    if (isReservedServerName(normalized)) {
      return writeError(`server name "${normalized}" is reserved`, 400)
    }
    changes.name = normalized
  }
  if (body.description !== undefined) {
    if (typeof body.description !== "string") {
      return writeError("description must be a string", 400)
    }
    if (body.description.length > MAX_SERVER_DESCRIPTION_LENGTH) {
      return writeError(`description must be ≤ ${MAX_SERVER_DESCRIPTION_LENGTH} characters`, 400)
    }
    changes.description = body.description
  }
  if (body.invitePolicy !== undefined) {
    if (!isServerPolicyScope(body.invitePolicy)) {
      return writeError("invitePolicy must be 'everyone' or 'admins_only'", 400)
    }
    changes.invitePolicy = body.invitePolicy
  }
  if (body.privateChannelCreatePolicy !== undefined) {
    if (!isServerPolicyScope(body.privateChannelCreatePolicy)) {
      return writeError("privateChannelCreatePolicy must be 'everyone' or 'admins_only'", 400)
    }
    changes.privateChannelCreatePolicy = body.privateChannelCreatePolicy
  }
  if (body.defaultNotificationLevel !== undefined) {
    if (!isServerDefaultNotificationLevel(body.defaultNotificationLevel)) {
      return writeError("defaultNotificationLevel must be 'all' or 'mentions'", 400)
    }
    changes.defaultNotificationLevel = body.defaultNotificationLevel
  }
  if (body.theme !== undefined) {
    if (!isValidServerTheme(body.theme)) {
      return writeError("theme must be null or a lowercase theme identifier", 400)
    }
    changes.theme = body.theme
  }

  if (Object.keys(changes).length === 0) {
    return writeError("no changes provided", 400)
  }

  const prevDefaultNotif = auth.value.server.defaultNotificationLevel
  const updated = await queries.communityServer.updateServer(db, serverId, changes)
  if (!updated) return writeError("server not found", 404)

  if (
    changes.defaultNotificationLevel !== undefined &&
    changes.defaultNotificationLevel !== prevDefaultNotif
  ) {
    const revisions = await queries.communityNotificationSetting.advanceReadStateRevisionsForServerDefaultNotificationChange(
      db,
      serverId,
    )
    if (revisions.length > 0) {
      await broadcastDeliveriesSafe(
        revisions.map((revision) => ({
          userId: revision.userId,
          event: {
            type: WS_EVENTS.READ_STATE_ADVANCED,
            revision: revision.revision,
            inboxChanged: true,
          },
        })),
      )
    }
  }

  void fanOutToServerMembers(serverId, {
    type: WS_EVENTS.SERVER_UPDATE,
    serverId,
    changes,
  })

  return writeJSON(updated)
})

export const DELETE = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)

  const member = await queries.communityMember.getMember(db, serverId, ctx.userId)
  if (!member) return writeError("not a member of this server", 403)
  if (!isServerOwner(member.role)) {
    return writeError("only the owner can delete the server", 403)
  }

  const recipients = await queries.communityMember.listMemberUserIds(db, serverId)

  let executionContext: ExecutionContext
  try {
    ({ ctx: executionContext } = await getCloudflareContext({ async: true }))
  } catch {
    return writeError("internal error", 500)
  }

  const result = await queries.communityDeleteMedia.deleteServerWithMedia(db, {
    serverId,
    ownerId: ctx.userId,
  })
  if (!result.deleted) return writeError("server not found", 404)

  await broadcastDeliveriesSafe(result.readStateRevisions.map((revision) => ({
    userId: revision.userId,
    event: {
      type: WS_EVENTS.READ_STATE_ADVANCED,
      revision: revision.revision,
      inboxChanged: true,
    },
  })))

  const mediaKeys = result.iconKey && isOwnedServerIconKey(result.iconKey, serverId)
    ? [result.iconKey]
    : []
  if (mediaKeys.length > 0) {
    scheduleCommunityMediaCleanup(ctx.env.COMMUNITY_MEDIA, executionContext, {
      db,
      keys: mediaKeys,
      warning: {
        event: "community_server_media_cleanup_failed",
        fields: { serverId },
      },
    })
  }

  await Promise.all([
    fanOutToUsers(recipients, {
      type: WS_EVENTS.SERVER_DELETE,
      serverId,
    }),
    fanOutToUsers(recipients, {
      type: WS_EVENTS.SERVER_RAIL_CHANGED,
    }),
  ])

  return new Response(null, { status: 204 })
})
