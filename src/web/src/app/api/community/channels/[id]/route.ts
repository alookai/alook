import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getDb, getPrimaryDb } from "@/lib/db"
import {
  queries,
  canManageServer,
  evaluateChannelCapability,
  isChannelBotDefaultPermission,
  isChannelPostingPolicy,
  isForum,
  isGroupDm,
  isThread,
  isWorkThread,
  isUniqueConstraintError,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_CHANNEL_TOPIC_LENGTH,
  normalizeChannelBotDefaultPermission,
  WS_EVENTS,
  slugify,
  CommunityResourceWsEventSchema,
  type ChannelBotDefaultPermission,
  type ChannelPostingPolicy,
} from "@alook/shared"
import { broadcastDeliveriesSafe, fanOutToChannel, fanOutToServerMembers, fanOutToUsers } from "@/lib/community/server/fanout.server"
import { canCommunicateInServerChannel, requireChannelAccess, requireMessageSurfaceAccess } from "@/lib/community/server/permissions.server"
import { readArchivedForumPost } from "@/lib/community/server/archived-forum-entry.server"
import { writeCommunityChannelRead } from "@/lib/community/server/read-contract.server"
import { parseGroupDmName, postGroupDmSystemMessage } from "@/lib/community/server/group-dm.server"
import { scheduleWorkSessionClose } from "@/lib/community/server/work-thread.server"

export const GET = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getDb(ctx.env.DB)
  const auth = await requireMessageSurfaceAccess(db, channelId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)
  const channel = auth.value.surface === "channel" ? auth.value.channel
    : await queries.communityChannel.getChannelForMember(db, channelId, ctx.userId)
  if (!channel) return writeError("not found", 404)
  const readable = !channel.archived || !!await readArchivedForumPost(db, ctx.userId, channel)
  const communicable = readable && (
    auth.value.surface === "dm"
      ? await queries.communityFriendship.areFriends(db, ctx.userId, auth.value.dm.otherUserId)
      : auth.value.surface === "channel" && channel.serverId
        ? await canCommunicateInServerChannel(db, channel, ctx.userId)
        : true
  )
  const pinnedAt = channel.type === "thread" && channel.serverId
    ? await queries.communityThreadPin.getThreadPin(db, ctx.userId, channelId)
    : undefined
  return writeCommunityChannelRead(channelId, pinnedAt !== undefined ? { ...channel, pinnedAt } : channel, { canRead: readable, canSend: communicable,
    canCreateDiscussion: communicable && !channel.parentChannelId && (channel.type === "text" || channel.type === "forum" || channel.type === "group_dm") })
})

export const PATCH = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const access = await requireChannelAccess(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)
  const channel = access.value.channel
  const isAdmin = canManageServer(access.value.member.role)
  if (!access.value.canManage) return writeError("forbidden", 403)

  const isGroup = isGroupDm(channel.type)
  if (isWorkThread(channel.type)) {
    return writeError("use /api/work/threads/[id] to update a work thread", 400)
  }
  const [body, bodyErr] = await parseJsonBody<{
    name?: unknown
    topic?: string
    categoryId?: string | null
    postingPolicy?: unknown
    botDefaultPermission?: unknown
  }>(req)
  if (bodyErr) return bodyErr

  const changes: {
    name?: string | null
    topic?: string
    categoryId?: string | null
    postingPolicy?: ChannelPostingPolicy
    botDefaultPermission?: ChannelBotDefaultPermission
  } = {}
  if (body.name !== undefined) {
    if (isGroup) {
      const parsedName = parseGroupDmName(body.name)
      if (!parsedName.ok) return writeError(parsedName.error, parsedName.status)
      changes.name = parsedName.value
    } else {
      if (typeof body.name !== "string") return writeError("name must be a string", 400)
      const trimmed = body.name.trim()
      if (!trimmed || trimmed.length > MAX_CHANNEL_NAME_LENGTH) {
        return writeError(`name must be 1-${MAX_CHANNEL_NAME_LENGTH} characters`, 400)
      }
      const normalized = slugify(trimmed)
      if (!normalized) {
        return writeError("name is required", 400)
      }
      changes.name = normalized
    }
  }
  if (!isGroup && body.topic !== undefined) {
    if (typeof body.topic !== "string") return writeError("topic must be a string", 400)
    if (body.topic.length > MAX_CHANNEL_TOPIC_LENGTH) {
      return writeError(`topic must be ≤ ${MAX_CHANNEL_TOPIC_LENGTH} characters`, 400)
    }
    changes.topic = body.topic
  }
  if (!isGroup && body.categoryId !== undefined) {
    // Moving a channel between categories is admin-only AND may not cross a
    // public↔private boundary (that would silently widen/tighten visibility
    // without member reconciliation).
    if (!isAdmin) return writeError("admin permission required", 403)
    let targetPrivate = false
    if (body.categoryId !== null) {
      const category = await queries.communityCategory.getCategory(db, body.categoryId)
      if (!category || category.serverId !== channel.serverId) {
        return writeError("category not found", 404)
      }
      targetPrivate = !!category.private
    }
    const currentPrivate = access.value.anchor.categoryId
      ? await queries.communityChannel.isChannelPrivate(db, channelId)
      : false
    if (targetPrivate !== currentPrivate) {
      return writeError("Can't move a channel across a public/private boundary", 400)
    }
    changes.categoryId = body.categoryId
  }
  if (body.postingPolicy !== undefined) {
    if (isGroup || isThread(channel.type) || !channel.serverId || channel.parentChannelId) {
      return writeError("postingPolicy is only supported on top-level server channels", 400)
    }
    if (!isChannelPostingPolicy(body.postingPolicy)) {
      return writeError("postingPolicy must be 'everyone' or 'admins_only'", 400)
    }
    const canManagePolicy = evaluateChannelCapability(
      { userId: ctx.userId, role: access.value.member.role },
      "channel.manage_posting_policy",
      {
        isPrivate: access.value.isPrivate,
        isCreator: access.value.isCreator,
        isChannelMember: true,
        postingPolicy: channel.postingPolicy,
      },
    )
    if (!canManagePolicy) return writeError("admin permission required", 403)
    changes.postingPolicy = body.postingPolicy
  }
  if (body.botDefaultPermission !== undefined) {
    if (isGroup || isThread(channel.type) || !channel.serverId || channel.parentChannelId) {
      return writeError("botDefaultPermission is only supported on top-level server channels", 400)
    }
    if (!isChannelBotDefaultPermission(body.botDefaultPermission)) {
      return writeError("botDefaultPermission must be 'write', 'read', or 'none'", 400)
    }
    const canManagePolicy = evaluateChannelCapability(
      { userId: ctx.userId, role: access.value.member.role },
      "channel.manage_posting_policy",
      {
        isPrivate: access.value.isPrivate,
        isCreator: access.value.isCreator,
        isChannelMember: true,
        postingPolicy: channel.postingPolicy,
      },
    )
    if (!canManagePolicy) return writeError("admin permission required", 403)
    changes.botDefaultPermission = body.botDefaultPermission
  }

  if (Object.keys(changes).length === 0) {
    return writeError("no changes provided", 400)
  }

  const previousBotDefault = normalizeChannelBotDefaultPermission(channel.botDefaultPermission)
  const shouldTransitionBotDefault =
    changes.botDefaultPermission !== undefined
    && changes.botDefaultPermission !== previousBotDefault
    && Boolean(channel.serverId)

  let updated
  let preservedAdminBotIds: string[] = []
  let revokedReadBotIds: string[] = []
  let removedFollows: Array<{ botId: string; channelId: string; serverId: string | null }> = []
  try {
    if (shouldTransitionBotDefault && changes.botDefaultPermission) {
      const otherChanges = { ...changes }
      delete otherChanges.botDefaultPermission
      if (Object.keys(otherChanges).length > 0) {
        await queries.communityChannel.updateChannel(db, channelId, otherChanges)
      }
      const transition = await queries.communityChannel.transitionChannelBotDefaultPermission(db, {
        channelId,
        serverId: channel.serverId!,
        previousPermission: previousBotDefault,
        nextPermission: changes.botDefaultPermission,
        actorUserId: ctx.userId,
        isPrivate: access.value.isPrivate,
        creatorId: channel.creatorId,
      })
      updated = transition?.channel ?? null
      preservedAdminBotIds = transition?.preservedAdminBotIds ?? []
      revokedReadBotIds = transition?.revokedReadBotIds ?? []
      removedFollows = transition?.removedFollows ?? []
    } else {
      updated = await queries.communityChannel.updateChannel(db, channelId, changes)
    }
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return writeError("a channel with this name already exists", 409)
    }
    throw err
  }
  if (!updated) return writeError("channel not found", 404)

  if (isGroup && changes.name !== undefined) {
    await postGroupDmSystemMessage(db, {
      channelId,
      authorId: ctx.userId,
      content: changes.name ? `Renamed the group to "${changes.name}"` : "Cleared the group name",
    })
  }

  let broadcastChanges = changes
  if (isThread(channel.type) && channel.parentChannelId) {
    if (changes.name !== undefined) {
      await fanOutToChannel(channel.parentChannelId, {
        type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
        parentChannelId: channel.parentChannelId,
        channelId,
        changes: { name: changes.name },
      })
    }
    const remainingChanges = { ...changes }
    delete remainingChanges.name
    if (Object.keys(remainingChanges).length === 0) return writeJSON(updated)
    broadcastChanges = remainingChanges
  }

  const isPrivate = await queries.communityChannel.isChannelPrivate(db, channelId)
  if (isPrivate) {
    const updateEvent = {
      type: WS_EVENTS.CHANNEL_UPDATE,
      serverId: channel.serverId,
      channelId,
      changes: broadcastChanges,
    }
    await fanOutToChannel(channelId, updateEvent)
    if (revokedReadBotIds.length > 0) {
      await fanOutToUsers(revokedReadBotIds, updateEvent)
    }
  } else if (channel.serverId) {
    await fanOutToServerMembers(channel.serverId, {
      type: WS_EVENTS.CHANNEL_UPDATE,
      serverId: channel.serverId,
      channelId,
      changes: broadcastChanges,
    })
  }
  if (preservedAdminBotIds.length > 0 && channel.serverId) {
    for (const botId of preservedAdminBotIds) {
      const permEvent = CommunityResourceWsEventSchema.parse({
        type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
        serverId: channel.serverId,
        channelId,
        userId: botId,
        permission: "write",
      })
      if (isPrivate) await fanOutToChannel(channelId, permEvent)
      else await fanOutToServerMembers(channel.serverId, permEvent)
    }
  }
  if (removedFollows.length > 0) {
    const now = new Date().toISOString()
    for (const follow of removedFollows) {
      void fanOutToChannel(follow.channelId, {
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId: follow.channelId,
        serverId: follow.serverId,
        botId: follow.botId,
        state: "unfollowed",
        updatedAt: now,
      })
    }
  }

  return writeJSON(updated)
})

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const access = await requireChannelAccess(db, channelId, ctx.userId)
  if (!access.ok) return writeError(access.error, access.status)
  const channel = access.value.channel
  if (isThread(channel.type) && channel.parentChannelId) {
    const parentType = await queries.communityChannel.getChannelType(db, channel.parentChannelId)
    if (isForum(parentType)) {
      return writeError("delete the forum opener message instead", 409)
    }
  }
  // Forum posts are deleted only through DELETE /messages/{openerId}. The
  // remaining channel route is manager-only; never widen ordinary thread
  // creators into whole-thread deletion authority.
  if (!access.value.canManage) return writeError("forbidden", 403)

  // Resolve the private-channel audience BEFORE deleting (the member rows
  // cascade away with the channel row), so the delete event still reaches
  // exactly the people who could see it.
  const isPrivate = await queries.communityChannel.isChannelPrivate(db, channelId)
  const audience = isPrivate
    ? await queries.communityChannel.getPrivateChannelAudienceUserIds(db, channelId)
    : null

  const workThreadRow = isWorkThread(channel.type)
    ? await queries.communityWorkThread.getWorkThreadForOwner(db, ctx.userId, channelId)
    : null

  const result = await queries.communityDeleteMedia.deleteChannelWithMedia(db, {
    channelId,
    serverId: channel.serverId,
  })
  if (!result.deleted) return writeError("channel not found", 404)
  if (workThreadRow) {
    scheduleWorkSessionClose(ctx.env, workThreadRow.machineId, channelId)
  }

  await broadcastDeliveriesSafe(result.readStateRevisions.map((revision) => ({
    userId: revision.userId,
    event: {
      type: WS_EVENTS.READ_STATE_ADVANCED,
      revision: revision.revision,
      inboxChanged: true,
    },
  })))

  const event = {
    type: WS_EVENTS.CHANNEL_DELETE,
    serverId: channel.serverId,
    channelId,
    parentChannelId: channel.parentChannelId,
  } as const
  if (audience) {
    await fanOutToUsers(audience, event)
  } else if (channel.serverId) {
    await fanOutToServerMembers(channel.serverId, event)
  }
  if (workThreadRow) {
    await fanOutToUsers([ctx.userId], {
      type: WS_EVENTS.WORK_THREAD_UPDATED,
      channelId,
      thread: null,
      deleted: true,
    })
  }

  return new Response(null, { status: 204 })
})
