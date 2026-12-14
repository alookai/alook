import { canManageServer, canonicalCommunityUserImage, CommunityResourceWsEventSchema, evaluateChannelCapability, isChannelPermission, isGroupDm, isThread, isUniqueConstraintError, normalizeChannelPostingPolicy, resolveChannelPermission, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import {
  readCommunityResourceBundle,
  type ApiPrefetchedBundleChannel,
  type ApiPrefetchedBundleMessage,
} from "../../services/attention-resources"
import { requirePinnableSurface } from "../../services/channel-write-guard"
import { getDb, getPrimaryDb } from "../../services/db"
import { fanOutToChannel, fanOutToServerMembers, fanOutToUsers } from "../../services/fanout"
import {
  requireChannelAccess,
  requireChannelMember,
  requireServerAdmin,
} from "../../services/permissions"
import type { AppEnv } from "../../types"
import { makeFanoutDeps, parseJsonBody } from "../route-helpers"

function parsePinEmbeds(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export const channelAccessAndPinsRoutes = new Hono<AppEnv>()
  .get("/:id/permissions", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing channel id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getDb(c.env.DB)
    const access = await requireChannelAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const anchor = access.value.anchor
    if (!anchor.serverId || isGroupDm(anchor.type)) {
      return c.json({ error: "permissions are only supported on server channels" }, 400)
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

    return c.json({
      channelId: anchor.id,
      postingPolicy: state.postingPolicy,
      botDefaultPermission: state.botDefaultPermission,
      overrides: state.overrides.map((row) => ({
        userId: row.userId,
        permission: row.permission,
        name: row.name,
        discriminator: row.discriminator,
        avatar: canonicalCommunityUserImage(row.userId, row.image, row.avatarVersion ?? 0) ?? "",
        avatarVersion: row.avatarVersion ?? 0,
        role: row.role,
        kind: row.isBot && row.ownerUserId === userId ? ("bot" as const) : ("human" as const),
        addedBy: row.addedBy,
        addedAt: row.addedAt,
      })),
      readOnlyUserIds: state.readOnlyUserIds,
      noAccessUserIds: state.noAccessUserIds,
    })
  })
  .put("/:id/permissions/:userId", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    const targetUserId = c.req.param("userId")
    if (!channelId) return c.json({ error: "missing channel id" }, 400)
    if (!targetUserId) return c.json({ error: "missing user id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const access = await requireChannelAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const channel = access.value.channel
    if (
      !channel.serverId
      || channel.parentChannelId
      || isGroupDm(channel.type)
      || isThread(channel.type)
    ) {
      return c.json({ error: "permissions are only supported on top-level server channels" }, 400)
    }

    const canManage = evaluateChannelCapability(
      { userId, role: access.value.member.role },
      "channel.manage_posting_policy",
      {
        isPrivate: access.value.isPrivate,
        isCreator: access.value.isCreator,
        isChannelMember: true,
        postingPolicy: channel.postingPolicy,
      },
    )
    if (!canManage) return c.json({ error: "admin permission required" }, 403)

    const [body, bodyErr] = await parseJsonBody<{ permission?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr
    if (!isChannelPermission(body.permission)) {
      return c.json({ error: "permission must be 'write', 'read', or 'none'" }, 400)
    }

    const targetMembers = await queries.communityMember.getMembersByUserIds(db, channel.serverId, [
      targetUserId,
    ])
    const targetMember = targetMembers[0]
    if (!targetMember) return c.json({ error: "user is not a member of this server" }, 404)

    const targetIsBot = Boolean(targetMember.userIsBot)
    if (!targetIsBot && canManageServer(targetMember.role)) {
      return c.json({ error: "admins and owners always have full write permission" }, 400)
    }

    if (access.value.isPrivate) {
      const hasAccess =
        channel.creatorId === targetUserId
        || (await queries.communityChannel.isChannelMember(db, channel.id, targetUserId, "access"))
      if (!hasAccess) {
        return c.json({ error: "user does not have access to this private channel" }, 400)
      }
    }

    const result = await queries.communityChannel.setChannelPermissionOverride(db, {
      channelId: channel.id,
      userId: targetUserId,
      permission: body.permission,
      addedBy: userId,
      targetIsBot,
    })

    const permEvent = CommunityResourceWsEventSchema.parse({
      type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
      serverId: channel.serverId,
      channelId: channel.id,
      userId: targetUserId,
      permission: body.permission,
    })
    if (access.value.isPrivate) {
      await fanOutToChannel(fanoutDeps, channel.id, permEvent)
      if (body.permission === "none") {
        await fanOutToUsers(fanoutDeps, [targetUserId], permEvent)
      }
    } else {
      await fanOutToServerMembers(fanoutDeps, channel.serverId, permEvent)
    }

    const posterChanged = (result.previousPermission === "write") !== (body.permission === "write")
    if (posterChanged) {
      const posterEvent = CommunityResourceWsEventSchema.parse({
        type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
        serverId: channel.serverId,
        channelId: channel.id,
        userId: targetUserId,
        present: body.permission === "write",
      })
      if (access.value.isPrivate) {
        await fanOutToChannel(fanoutDeps, channel.id, posterEvent)
      } else {
        await fanOutToServerMembers(fanoutDeps, channel.serverId, posterEvent)
      }
    }

    if (result.removedFollows.length > 0) {
      const now = new Date().toISOString()
      for (const follow of result.removedFollows) {
        void fanOutToChannel(fanoutDeps, follow.channelId, {
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: follow.channelId,
          serverId: follow.serverId,
          botId: follow.botId,
          state: "unfollowed",
          updatedAt: now,
        })
      }
    }

    return c.json({
      ok: true,
      channelId: channel.id,
      userId: targetUserId,
      permission: body.permission,
    })
  })
  .delete("/:id/permissions/:userId", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    const targetUserId = c.req.param("userId")
    if (!channelId) return c.json({ error: "missing channel id" }, 400)
    if (!targetUserId) return c.json({ error: "missing user id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const access = await requireChannelAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const channel = access.value.channel
    if (
      !channel.serverId
      || channel.parentChannelId
      || isGroupDm(channel.type)
      || isThread(channel.type)
    ) {
      return c.json({ error: "permissions are only supported on top-level server channels" }, 400)
    }

    const canManage = evaluateChannelCapability(
      { userId, role: access.value.member.role },
      "channel.manage_posting_policy",
      {
        isPrivate: access.value.isPrivate,
        isCreator: access.value.isCreator,
        isChannelMember: true,
        postingPolicy: channel.postingPolicy,
      },
    )
    if (!canManage) return c.json({ error: "admin permission required" }, 403)

    const targetMembers = await queries.communityMember.getMembersByUserIds(db, channel.serverId, [
      targetUserId,
    ])
    const targetMember = targetMembers[0]
    const targetIsBot = Boolean(targetMember?.userIsBot)
    const resultingPermission = targetMember
      ? resolveChannelPermission(
          {
            postingPolicy: channel.postingPolicy,
            botDefaultPermission: channel.botDefaultPermission,
          },
          { userId: targetUserId, role: targetMember.role, isBot: targetIsBot },
          null,
        )
      : "none"

    const cleared = await queries.communityChannel.clearChannelPermissionOverride(db, {
      channelId: channel.id,
      userId: targetUserId,
      targetIsBot,
      resultingPermission,
    })
    if (!cleared.removed) return c.json({ error: "permission override not found" }, 404)

    const permEvent = CommunityResourceWsEventSchema.parse({
      type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
      serverId: channel.serverId,
      channelId: channel.id,
      userId: targetUserId,
      permission: resultingPermission === "none" ? "none" : null,
    })
    if (access.value.isPrivate) {
      await fanOutToChannel(fanoutDeps, channel.id, permEvent)
      if (resultingPermission === "none") {
        await fanOutToUsers(fanoutDeps, [targetUserId], permEvent)
      }
    } else {
      await fanOutToServerMembers(fanoutDeps, channel.serverId, permEvent)
    }

    if (cleared.previousPermission === "write") {
      const posterEvent = CommunityResourceWsEventSchema.parse({
        type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
        serverId: channel.serverId,
        channelId: channel.id,
        userId: targetUserId,
        present: false,
      })
      if (access.value.isPrivate) {
        await fanOutToChannel(fanoutDeps, channel.id, posterEvent)
      } else {
        await fanOutToServerMembers(fanoutDeps, channel.serverId, posterEvent)
      }
    }

    if (cleared.removedFollows.length > 0) {
      const now = new Date().toISOString()
      for (const follow of cleared.removedFollows) {
        void fanOutToChannel(fanoutDeps, follow.channelId, {
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: follow.channelId,
          serverId: follow.serverId,
          botId: follow.botId,
          state: "unfollowed",
          updatedAt: now,
        })
      }
    }

    return c.json({
      ok: true,
      channelId: channel.id,
      userId: targetUserId,
      permission: null,
      resultingPermission,
    })
  })
  .get("/:id/pins", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing channel id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getDb(c.env.DB)
    const auth = await requireChannelMember(db, channelId, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const rows = await queries.communityPin.listPins(db, channelId)
    const pins = rows.map((row) => ({ id: row.message.id }))
    const canPrefetch = typeof (db as unknown as { select?: unknown })?.select === "function"
    const channelRow = auth.value
    const canPrefetchSurface =
      canPrefetch
      && Boolean(channelRow)
      && "type" in channelRow
      && "createdAt" in channelRow
      && channelRow.type !== "dm"
    const prefetchedChannels: ApiPrefetchedBundleChannel[] | undefined = canPrefetchSurface
      ? [channelRow]
      : undefined
    const canPrefetchMessages =
      canPrefetchSurface
      && rows.length > 0
      && rows.every(
        (row) =>
          row.message
          && row.author
          && typeof row.message.channelId === "string"
          && typeof row.message.authorId === "string"
          && typeof row.message.seq === "number"
          && typeof row.author.name === "string",
      )
    const prefetchedMessages: ApiPrefetchedBundleMessage[] | undefined = canPrefetchMessages
      ? rows.map((row) => ({
          id: row.message.id,
          channelId: row.message.channelId,
          authorId: row.message.authorId,
          authorName: row.author.name,
          authorImage: row.author.image,
          authorAvatarVersion: row.author.avatarVersion,
          authorOwnerUserId: row.author.ownerUserId,
          content: row.message.content,
          type: row.message.type,
          mentionType: row.message.mentionType,
          replyToId: row.message.replyToId,
          embeds: parsePinEmbeds(row.message.embeds),
          seq: row.message.seq,
          createdAt: row.message.createdAt,
          clientNonce: row.message.clientNonce,
          friendshipId: row.message.friendshipId,
          deletedAt: row.message.deletedAt,
        }))
      : undefined
    const resources = await readCommunityResourceBundle(db, userId, {
      channelIds: [channelId],
      messageIds: pins.map((row) => row.id),
      ...(prefetchedChannels ? { prefetchedChannels } : {}),
      ...(prefetchedMessages ? { prefetchedMessages } : {}),
    })
    return c.json({ pins, resources })
  })
  .post("/:id/pins", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing channel id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const channel = await queries.communityChannel.getChannel(db, channelId)
    if (!channel || (channel.type === "work_thread" && channel.creatorId !== userId)) {
      return c.json({ error: "channel not found" }, 404)
    }

    const pinnable = requirePinnableSurface(channel.type)
    if (!pinnable.ok) return c.json({ error: pinnable.error }, pinnable.status)

    const access = await requireChannelMember(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const adminCheck = await requireServerAdmin(db, channel.serverId!, userId)
    if (!adminCheck.ok) return c.json({ error: adminCheck.error }, adminCheck.status)

    const [body, bodyErr] = await parseJsonBody<{ messageId?: string }>(c.req.raw)
    if (bodyErr) return bodyErr
    if (!body.messageId) return c.json({ error: "missing messageId" }, 400)

    const target = await queries.communityMessage.getMessage(db, body.messageId)
    if (!target || target.channelId !== channelId || target.deletedAt) {
      return c.json({ error: "message not found" }, 404)
    }

    let pin
    try {
      pin = await queries.communityPin.pinMessage(db, {
        channelId,
        messageId: body.messageId,
        pinnedBy: userId,
      })
    } catch (e: unknown) {
      if (isUniqueConstraintError(e)) return c.json({ error: "message already pinned" }, 409)
      throw e
    }

    void fanOutToChannel(fanoutDeps, channelId, {
      type: WS_EVENTS.PIN_ADD,
      channelId,
      messageId: body.messageId,
    })

    return c.json(pin, 201)
  })
  .delete("/:id/pins/:messageId", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    const messageId = c.req.param("messageId")
    if (!channelId || !messageId) return c.json({ error: "missing params" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const channel = await queries.communityChannel.getChannel(db, channelId)
    if (!channel || (channel.type === "work_thread" && channel.creatorId !== userId)) {
      return c.json({ error: "channel not found" }, 404)
    }

    const pinnable = requirePinnableSurface(channel.type)
    if (!pinnable.ok) return c.json({ error: pinnable.error }, pinnable.status)

    const access = await requireChannelMember(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const auth = await requireServerAdmin(db, channel.serverId!, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    await queries.communityPin.unpinMessage(db, { channelId, messageId })

    void fanOutToChannel(fanoutDeps, channelId, {
      type: WS_EVENTS.PIN_REMOVE,
      channelId,
      messageId,
    })

    return new Response(null, { status: 204 })
  })
  .get("/:id/posters", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing channel id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getDb(c.env.DB)
    const access = await requireChannelAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const anchor = access.value.anchor
    if (!anchor.serverId || isGroupDm(anchor.type)) {
      return c.json({ error: "posters are only supported on server channels" }, 400)
    }

    const rows = await queries.communityChannel.listChannelPosters(db, anchor.id, anchor.serverId)
    return c.json({
      channelId: anchor.id,
      postingPolicy: normalizeChannelPostingPolicy(anchor.postingPolicy),
      posters: rows.map((row) => ({
        userId: row.userId,
        name: row.name,
        discriminator: row.discriminator,
        avatar: canonicalCommunityUserImage(row.userId, row.image, row.avatarVersion ?? 0) ?? "",
        avatarVersion: row.avatarVersion ?? 0,
        role: row.role,
        kind: row.isBot ? ("bot" as const) : ("human" as const),
        addedBy: row.addedBy,
        addedAt: row.addedAt,
      })),
    })
  })
  .post("/:id/posters", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing channel id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const access = await requireChannelAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const channel = access.value.channel
    if (
      !channel.serverId
      || channel.parentChannelId
      || isGroupDm(channel.type)
      || isThread(channel.type)
    ) {
      return c.json({ error: "posters are only supported on top-level server channels" }, 400)
    }

    const canManage = evaluateChannelCapability(
      { userId, role: access.value.member.role },
      "channel.manage_posting_policy",
      {
        isPrivate: access.value.isPrivate,
        isCreator: access.value.isCreator,
        isChannelMember: true,
        postingPolicy: channel.postingPolicy,
      },
    )
    if (!canManage) return c.json({ error: "admin permission required" }, 403)

    const [body, bodyErr] = await parseJsonBody<{ userId?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr

    const targetUserId = typeof body.userId === "string" ? body.userId.trim() : ""
    if (!targetUserId) return c.json({ error: "userId is required" }, 400)

    const targetMembers = await queries.communityMember.getMembersByUserIds(db, channel.serverId, [
      targetUserId,
    ])
    const targetMember = targetMembers[0]
    if (!targetMember) return c.json({ error: "user is not a member of this server" }, 404)

    if (!targetMember.userIsBot && canManageServer(targetMember.role)) {
      return c.json({ error: "admins and owners can already post" }, 400)
    }

    if (access.value.isPrivate) {
      const hasAccess =
        channel.creatorId === targetUserId
        || (await queries.communityChannel.isChannelMember(db, channel.id, targetUserId, "access"))
      if (!hasAccess) {
        return c.json({ error: "user does not have access to this private channel" }, 400)
      }
    }

    await queries.communityChannel.addChannelPoster(db, {
      channelId: channel.id,
      userId: targetUserId,
      addedBy: userId,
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
      await fanOutToChannel(fanoutDeps, channel.id, event)
      await fanOutToChannel(fanoutDeps, channel.id, permEvent)
    } else {
      await fanOutToServerMembers(fanoutDeps, channel.serverId, event)
      await fanOutToServerMembers(fanoutDeps, channel.serverId, permEvent)
    }

    return c.json({ ok: true, channelId: channel.id, userId: targetUserId }, 201)
  })
  .delete("/:id/posters/:userId", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    const targetUserId = c.req.param("userId")
    if (!channelId) return c.json({ error: "missing channel id" }, 400)
    if (!targetUserId) return c.json({ error: "missing user id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const access = await requireChannelAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const channel = access.value.channel
    if (
      !channel.serverId
      || channel.parentChannelId
      || isGroupDm(channel.type)
      || isThread(channel.type)
    ) {
      return c.json({ error: "posters are only supported on top-level server channels" }, 400)
    }

    const canManage = evaluateChannelCapability(
      { userId, role: access.value.member.role },
      "channel.manage_posting_policy",
      {
        isPrivate: access.value.isPrivate,
        isCreator: access.value.isCreator,
        isChannelMember: true,
        postingPolicy: channel.postingPolicy,
      },
    )
    if (!canManage) return c.json({ error: "admin permission required" }, 403)

    const targetMembers = await queries.communityMember.getMembersByUserIds(db, channel.serverId, [
      targetUserId,
    ])
    const targetMember = targetMembers[0]
    const targetIsBot = Boolean(targetMember?.userIsBot)
    const resultingPermission = targetMember
      ? resolveChannelPermission(
          {
            postingPolicy: channel.postingPolicy,
            botDefaultPermission: channel.botDefaultPermission,
          },
          { userId: targetUserId, role: targetMember.role, isBot: targetIsBot },
          null,
        )
      : "none"

    const cleared = await queries.communityChannel.clearChannelPermissionOverride(db, {
      channelId: channel.id,
      userId: targetUserId,
      targetIsBot,
      resultingPermission,
      onlyRelation: "poster",
    })
    if (!cleared.removed) return c.json({ error: "poster grant not found" }, 404)

    const event = CommunityResourceWsEventSchema.parse({
      type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
      serverId: channel.serverId,
      channelId: channel.id,
      userId: targetUserId,
      present: false,
    })
    const permEvent = CommunityResourceWsEventSchema.parse({
      type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
      serverId: channel.serverId,
      channelId: channel.id,
      userId: targetUserId,
      permission: null,
    })
    if (access.value.isPrivate) {
      await fanOutToChannel(fanoutDeps, channel.id, event)
      await fanOutToChannel(fanoutDeps, channel.id, permEvent)
      if (resultingPermission === "none") {
        await fanOutToUsers(fanoutDeps, [targetUserId], permEvent)
      }
    } else {
      await fanOutToServerMembers(fanoutDeps, channel.serverId, event)
      await fanOutToServerMembers(fanoutDeps, channel.serverId, permEvent)
    }

    if (cleared.removedFollows.length > 0) {
      const now = new Date().toISOString()
      for (const follow of cleared.removedFollows) {
        void fanOutToChannel(fanoutDeps, follow.channelId, {
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: follow.channelId,
          serverId: follow.serverId,
          botId: follow.botId,
          state: "unfollowed",
          updatedAt: now,
        })
      }
    }

    return c.json({ ok: true, channelId: channel.id, userId: targetUserId })
  })
