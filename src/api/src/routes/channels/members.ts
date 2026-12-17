import { COMMUNITY_RESOURCE_CONTRACT_VERSION, formatHandle, isDmRef, isGroupDm, isHiddenServerBotRow, isThread, isWorkThread, MAX_GROUP_DM_MEMBERS, PARTICIPANT_SOURCE, pickMaskedBotStatus, requestsCommunityContract, WS_EVENTS, type CommunityCliServerMember } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe, fanOutBotFollowUnfollowed, fanOutToUsers } from "../../services/fanout"
import { postGroupDmSystemMessage, validateGroupDmInvitees } from "../../services/group-dm"
import { parseBoundedInt } from "../../services/member-dto"
import { readCommunityMembers } from "../../services/member-read"
import { postChannelSystemMessage } from "../../services/message-create"
import { requireChannelAccess } from "../../services/permissions"
import { fetchOnlineUserIds, toMemberStatus } from "../../services/presence"
import { resolveMessageTarget, resolveTargetForMember } from "../../services/resolve-ref"
import type { ApiWsDoEnv } from "../../services/ws-do-client"
import type { AppEnv } from "../../types"
import {
  makeDispatchDeps,
  makeFanoutDeps,
  parseJsonBody,
  rejectBotResponse,
  resolveChannelLeaveTarget,
  writeCommunityContractJson,
} from "../route-helpers"

async function hydrateBotMembers(
  db: Database,
  env: ApiWsDoEnv,
  serverId: string,
  userIds: string[],
): Promise<CommunityCliServerMember[]> {
  if (userIds.length === 0) return []
  const rows = await queries.communityMember.getMembersByUserIds(db, serverId, userIds)
  const onlineSet = await fetchOnlineUserIds(
    env,
    rows.map((r) => r.userId),
    serverId,
  )
  return rows.map((r) => {
    const maskedStatus = isHiddenServerBotRow(r) ? pickMaskedBotStatus(r.userId) : null
    return {
      handle: formatHandle(r.userName ?? "", r.discriminator ?? "0000"),
      role: r.role ?? "member",
      online: onlineSet.has(r.userId),
      status: maskedStatus
        ? { emoji: maskedStatus.statusEmoji, text: maskedStatus.statusText }
        : toMemberStatus(r),
    }
  })
}

async function handleBotChannelMember(
  db: Database,
  env: ApiWsDoEnv,
  botUserId: string,
  url: URL,
): Promise<Response> {
  const ref = url.searchParams.get("ref")
  if (!ref) return Response.json({ error: "channel ref required" }, { status: 400 })
  if (isDmRef(ref)) {
    return Response.json(
      { error: "channel member is channel-scoped — DM refs are not supported" },
      { status: 400 },
    )
  }

  const resolved = await resolveTargetForMember(db, botUserId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: "bot",
  })
  if ("error" in resolved) {
    return Response.json({ error: resolved.message }, { status: resolved.error })
  }
  if (resolved.kind === "dm") {
    return Response.json(
      { error: "channel member is channel-scoped — DM refs are not supported" },
      { status: 400 },
    )
  }

  const channelId = resolved.channelId
  const access = await requireChannelAccess(db, channelId, botUserId)
  if (!access.ok) return Response.json({ error: access.error }, { status: access.status })

  const { channel, isPrivate } = access.value

  if (isGroupDm(channel.type) || isWorkThread(channel.type)) {
    const groupMembers = await queries.communityGroupDm.listGroupDmMembersWithMeta(db, channelId)
    const [onlineSet, hiddenBotIds] = await Promise.all([
      fetchOnlineUserIds(
        env,
        groupMembers.map((m) => m.userId),
        `group:${channelId}`,
      ),
      queries.communityUserProfile.resolveHiddenBotIdsForViewer(
        db,
        botUserId,
        groupMembers.map((m) => ({ id: m.userId, isBot: m.isBot, ownerUserId: m.ownerUserId })),
        { alwaysHideNonFriends: true },
      ),
    ])
    const members: CommunityCliServerMember[] = groupMembers.map((m) => {
      const maskedStatus = m.isBot && hiddenBotIds.has(m.userId) ? pickMaskedBotStatus(m.userId) : null
      return {
        handle: formatHandle(m.name ?? "", m.discriminator ?? "0000"),
        role: m.userId === channel.creatorId ? "owner" : "member",
        online: onlineSet.has(m.userId),
        status: maskedStatus
          ? { emoji: maskedStatus.statusEmoji, text: maskedStatus.statusText }
          : toMemberStatus(m),
      }
    })
    return Response.json({ visibility: "private", members, hasMore: false })
  }

  if (isThread(channel.type)) {
    const userIds = await queries.communityThread.listThreadParticipantUserIds(db, channelId)
    if (!channel.serverId) {
      const [users, userProfiles] = await Promise.all([
        queries.user.getUsersByIdsInternal(db, userIds),
        userIds.length > 0
          ? queries.communityUserProfile.getProfilesByUserIds(db, userIds)
          : Promise.resolve([]),
      ])
      const [onlineSet, hiddenBotIds] = await Promise.all([
        fetchOnlineUserIds(
          env,
          users.map((u) => u.id),
          `group-thread:${channelId}`,
        ),
        queries.communityUserProfile.resolveHiddenBotIdsForViewer(db, botUserId, users, {
          alwaysHideNonFriends: true,
        }),
      ])
      const profileByUser = new Map(userProfiles.map((p) => [p.userId, p]))
      const members: CommunityCliServerMember[] = users.map((u) => {
        const profile = profileByUser.get(u.id)
        const masked = u.isBot && hiddenBotIds.has(u.id) ? pickMaskedBotStatus(u.id) : null
        return {
          handle: formatHandle(u.name ?? "", u.discriminator ?? "0000"),
          role: "member",
          online: onlineSet.has(u.id),
          status: masked
            ? { emoji: masked.statusEmoji, text: masked.statusText }
            : toMemberStatus({
                statusEmoji: profile?.statusEmoji ?? null,
                statusText: profile?.statusText ?? null,
              }),
        }
      })
      return Response.json({ visibility: "private", members, hasMore: false })
    }
    const members = await hydrateBotMembers(db, env, channel.serverId, userIds)
    return Response.json({ visibility: "private", members, hasMore: false })
  }

  if (!isPrivate) {
    const server = await queries.communityServer.getServer(db, channel.serverId!)
    const serverName = server?.name ?? channel.serverId
    const hint = `This channel is public. Use \`alook server member --server ${serverName}\` to list who can see it.`
    return Response.json({ visibility: "public", hint })
  }

  const scoped = await withD1Retry(
    () => queries.communityMembersResolver.resolveScopeMembers(db, channelId),
    { route: "community/channel-members:resolve-scope" },
  )
  const members = await hydrateBotMembers(
    db,
    env,
    channel.serverId!,
    scoped.map((s) => s.userId),
  )
  return Response.json({ visibility: "private", members, hasMore: false })
}

export const channelMembersRoutes = new Hono<AppEnv>()
  .get("/:id/members", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const actor = c.get("actor")!
    const isCliActor = isAgentActor(actor)
    const db = getDb(c.env.DB)
    const url = new URL(c.req.url)

    if (isCliActor && !requestsCommunityContract(c.req.raw.headers)) {
      return handleBotChannelMember(db, c.env, actor.userId, url)
    }
    const ref = url.searchParams.get("ref")
    const target = isCliActor && ref ? { ref } : { id: c.req.param("id") ?? "" }
    const callerKind = actor.kind === "bot" ? "bot" : "human"
    const resolved = await resolveMessageTarget(db, actor.userId, target, callerKind)
    if (!resolved.ok) return Response.json({ error: resolved.error }, { status: resolved.status })
    const limit = parseBoundedInt(url.searchParams.get("limit"), 200, 200)
    const cursor = url.searchParams.get("cursor")?.trim() || undefined
    const q = url.searchParams.get("q")?.trim() || undefined
    const result = await readCommunityMembers(
      db,
      resolved.value.target.channelId,
      actor.userId,
      url.searchParams.get("relation"),
      COMMUNITY_RESOURCE_CONTRACT_VERSION,
      { limit, ...(cursor ? { cursor } : {}), ...(q ? { q } : {}) },
      resolved.value.access,
    )
    if (!result.ok) return c.json({ error: result.error }, result.status)
    return writeCommunityContractJson(result.data, result.contract)
  })
  .post("/:id/members", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const rejected = rejectBotResponse(actor)
    if (rejected) return rejected

    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing channel id" }, 400)
    const userId = actor.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const access = await requireChannelAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const channel = access.value.channel

    if (isGroupDm(channel.type)) {
      const [body, bodyErr] = await parseJsonBody<{ userId?: unknown; userIds?: unknown }>(
        c.req.raw,
      )
      if (bodyErr) return bodyErr
      const rawIds: string[] = Array.isArray(body.userIds)
        ? body.userIds.filter((x): x is string => typeof x === "string")
        : typeof body.userId === "string"
          ? [body.userId]
          : []
      if (rawIds.length === 0) return c.json({ error: "userId or userIds is required" }, 400)
      const validation = await validateGroupDmInvitees(db, userId, rawIds)
      if (!validation.ok) return c.json({ error: validation.error }, validation.status)

      const validatedIds = validation.users.map((u) => u.id)
      const addRes = await queries.communityGroupDm.addGroupDmMembers(db, {
        channelId,
        inviterId: userId,
        userIds: validatedIds,
      })

      if (addRes.addedUserIds.length > 0) {
        const userById = new Map(validation.users.map((u) => [u.id, u]))
        const addedNames = addRes.addedUserIds
          .map((id) => userById.get(id)?.name)
          .filter((name): name is string => Boolean(name))
          .join(", ")
        await postGroupDmSystemMessage(makeDispatchDeps(c, db), {
          channelId,
          authorId: userId,
          content: addedNames ? `Added ${addedNames} to the group` : "Added members to the group",
        })
        const recipients = await queries.communityChannel.getPrivateChannelAudienceUserIds(
          db,
          channelId,
        )
        const allRecipients = [...new Set([...recipients, ...addRes.addedUserIds])]
        for (const addedId of addRes.addedUserIds) {
          void fanOutToUsers(fanoutDeps, allRecipients, {
            type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
            relation: "access",
            present: true,
            serverId: null,
            channelId,
            userId: addedId,
          })
        }
      }

      if (addRes.fullUserIds.length > 0) {
        return c.json(
          {
            error: "group_full",
            maxMembers: MAX_GROUP_DM_MEMBERS,
            addedUserIds: addRes.addedUserIds,
            fullUserIds: addRes.fullUserIds,
          },
          409,
        )
      }

      return c.json(
        { ok: true, addedUserIds: addRes.addedUserIds, memberCount: addRes.memberCount },
        201,
      )
    }

    if (isThread(channel.type) || channel.parentMessageId) {
      return c.json(
        { error: "threads inherit their parent's members — add participants instead" },
        400,
      )
    }
    if (!access.value.isPrivate) {
      return c.json({ error: "channel is not in a private category" }, 400)
    }

    const [body, bodyErr] = await parseJsonBody<{ userId?: string }>(c.req.raw)
    if (bodyErr) return bodyErr
    const targetUserId = body.userId
    if (!targetUserId || typeof targetUserId !== "string") {
      return c.json({ error: "userId is required" }, 400)
    }

    const targetMember = await queries.communityMember.getMember(db, channel.serverId!, targetUserId)
    if (!targetMember) return c.json({ error: "user is not a member of this server" }, 400)

    if (channel.serverId) {
      const restrictedBots = await queries.communityMember.findRestrictedBotsForPrivateChannelAdd(
        db,
        {
          serverId: channel.serverId,
          channelId,
          channelCreatorId: channel.creatorId,
          candidateUserIds: [targetUserId],
        },
      )
      if (restrictedBots.has(targetUserId)) {
        return c.json(
          {
            error: "This bot's owner only allows adding it to private channels they are in",
          },
          403,
        )
      }
    }

    await queries.communityChannel.createChannelMember(db, {
      channelId,
      userId: targetUserId,
      addedBy: userId,
    })

    const event = {
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
      relation: "access",
      present: true,
      serverId: channel.serverId,
      channelId,
      userId: targetUserId,
    } as const
    const recipients = await queries.communityChannel.getPrivateChannelAudienceUserIds(
      db,
      channelId,
    )
    void fanOutToUsers(fanoutDeps, [...new Set([...recipients, targetUserId])], event)

    return c.json({ ok: true }, 201)
  })
  .delete("/:id/members/:userId", requireCommunityActor({ allowInactiveBot: true }), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind === "work_thread_machine") {
      return c.json({ error: "forbidden: not available to work threads" }, 403)
    }
    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const [target, targetErr] = await resolveChannelLeaveTarget(
      db,
      new URL(c.req.url),
      actor,
      c.req.param("id"),
      c.req.param("userId"),
    )
    if (targetErr) return targetErr
    const { channelId, targetUserId } = target

    const access = await requireChannelAccess(db, channelId, actor.userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const channel = access.value.channel
    const isGroup = isGroupDm(channel.type)

    if (isThread(channel.type) || channel.parentMessageId) {
      return c.json(
        { error: "threads inherit their parent's members — remove participants instead" },
        400,
      )
    }
    if (!isGroup && !access.value.isPrivate) {
      return c.json(
        { error: "public channels cannot be left independently — leave the server instead" },
        400,
      )
    }
    const isSelf = targetUserId === actor.userId
    if (channel.creatorId === targetUserId && !isSelf) {
      return c.json(
        { error: isGroup ? "can't remove the group owner" : "can't remove the channel creator" },
        400,
      )
    }
    if (!isSelf && !access.value.isCreator) return c.json({ error: "forbidden" }, 403)

    let cascadedBots: Array<{ userId: string; name: string }> = []
    let targetHideMyBots = true
    if (!isGroup && access.value.isPrivate && channel.serverId) {
      const targetServerMember = await queries.communityMember.getMember(
        db,
        channel.serverId,
        targetUserId,
      )
      targetHideMyBots = targetServerMember ? Boolean(targetServerMember.hideMyBots) : true
      if (targetServerMember && !targetServerMember.allowBotInPrivateWithoutOwner) {
        cascadedBots = await queries.communityMember.listOwnerBotsInPrivateChannel(
          db,
          channel.serverId,
          channelId,
          targetUserId,
        )
      }
    }
    const result = await queries.communityChannel.deleteChannelMemberAndChildParticipants(
      db,
      channelId,
      targetUserId,
      {
        requireSurvivingHuman: actor.kind === "human" && isSelf,
        ...(cascadedBots.length > 0
          ? { extraBotUserIds: cascadedBots.map((bot) => bot.userId) }
          : {}),
      },
    )
    if (result.status === "last-human") {
      return c.json(
        {
          error: isGroup
            ? "You are the last remaining member of this group — dissolve the group instead"
            : "You are the last remaining member of this private channel — delete the channel instead",
        },
        isGroup ? 400 : 409,
      )
    }
    if (result.status === "not-found") return c.json({ error: "member not found" }, 404)

    const [targetUsers, recipients, latestChannel] = await Promise.all([
      isGroup || (result.removedBotUserIds && result.removedBotUserIds.length > 0)
        ? queries.user.getUsersByIds(db, [targetUserId])
        : Promise.resolve([]),
      queries.communityChannel.getPrivateChannelAudienceUserIds(db, channelId),
      isGroup && channel.creatorId === targetUserId
        ? queries.communityChannel.getChannel(db, channelId)
        : Promise.resolve(null),
    ])
    const targetUser = targetUsers[0]
    const newCreatorId =
      isGroup && channel.creatorId === targetUserId ? (latestChannel?.creatorId ?? null) : null
    if (isGroup && recipients.length > 0) {
      const targetName = targetUser?.name || "A member"
      let sysText = isSelf ? `${targetName} left the group` : `Removed ${targetName} from the group`
      if (newCreatorId && newCreatorId !== targetUserId) {
        const [newOwner] = await queries.user.getUsersByIds(db, [newCreatorId])
        if (newOwner?.name) {
          sysText += ` (${newOwner.name} is now the group owner)`
        }
      }
      await postGroupDmSystemMessage(makeDispatchDeps(c, db), {
        channelId,
        authorId: actor.userId,
        authorKind: actor.kind,
        content: sysText,
      })
    }

    const removedBotIds = result.removedBotUserIds ?? []
    const removedBotSet = new Set(removedBotIds)
    const removedBotNames = cascadedBots
      .filter((bot) => removedBotSet.has(bot.userId))
      .map((bot) => bot.name)
      .filter(Boolean)

    if (
      !isGroup
      && channel.serverId
      && channel.type === "text"
      && !targetHideMyBots
      && removedBotNames.length > 0
      && recipients.length > 0
    ) {
      const targetName = targetUser?.name || "A member"
      const botList = removedBotNames.join(", ")
      const reasonText = isSelf
        ? `${targetName} left this channel`
        : `${targetName} was removed from this channel`
      await postChannelSystemMessage(makeDispatchDeps(c, db), {
        channelId,
        serverId: channel.serverId,
        authorId: actor.userId,
        authorKind: actor.kind,
        content: `Removed ${botList} because ${reasonText}`,
      })
    }

    const allRemovedUserIds = [targetUserId, ...removedBotIds]
    const notifyUsers = [...new Set([...recipients, ...allRemovedUserIds])]
    const membershipEvents = allRemovedUserIds.map(
      (removedId) =>
        ({
          type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
          relation: "access",
          present: false,
          serverId: channel.serverId,
          channelId,
          userId: removedId,
        }) as const,
    )
    const updatedAt = new Date().toISOString()
    const removedFollows = result.removedFollows ?? []
    for (const event of membershipEvents) {
      void fanOutToUsers(fanoutDeps, notifyUsers, event)
    }
    if (removedFollows.length > 0) {
      void fanOutBotFollowUnfollowed(fanoutDeps, removedFollows, updatedAt)
    }

    if (isGroup && newCreatorId && newCreatorId !== targetUserId && recipients.length > 0) {
      const updateEvent = {
        type: WS_EVENTS.CHANNEL_UPDATE,
        serverId: null,
        channelId,
        changes: { creatorId: newCreatorId },
      } as const
      void fanOutToUsers(fanoutDeps, recipients, updateEvent)
    }

    return new Response(null, { status: 204 })
  })
  .post("/:id/participants", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return c.json({ error: "missing channel id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const access = await requireChannelAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)
    const channel = access.value.channel
    if (!isThread(channel.type)) return c.json({ error: "not a thread" }, 400)

    const [body, bodyErr] = await parseJsonBody<{ userId?: string }>(c.req.raw)
    if (bodyErr) return bodyErr
    const targetUserId = body.userId
    if (!targetUserId || typeof targetUserId !== "string") {
      return c.json({ error: "userId is required" }, 400)
    }

    const parentId = channel.parentChannelId
    if (!parentId) return c.json({ error: "thread has no parent channel" }, 400)
    let hasParentMembership: boolean
    if (channel.serverId && access.value.isPrivate) {
      // Anti-oracle guard (R2-P0-1): check private-parent `access` membership directly without
      // running the bot-unattended gate so adding a hidden bot to a side thread inside a private
      // channel behaves identically to a human (201) while reads/wakes stay fail-closed.
      const [parentChannel, targetMember, hasAccess, hasPermNone] = await Promise.all([
        queries.communityChannel.getChannel(db, parentId),
        queries.communityMember.getMember(db, channel.serverId, targetUserId),
        queries.communityChannel.isChannelMember(db, parentId, targetUserId, "access"),
        queries.communityChannel.isChannelMember(db, parentId, targetUserId, "perm_none"),
      ])
      const isHumanManager =
        Boolean(targetMember)
        && (targetMember!.role === "owner" || targetMember!.role === "admin")
      hasParentMembership =
        Boolean(parentChannel && targetMember)
        && (parentChannel!.creatorId === targetUserId || hasAccess)
        && (isHumanManager || !hasPermNone)
    } else {
      hasParentMembership = Boolean(
        await queries.communityChannel.getChannelForMember(db, parentId, targetUserId),
      )
    }
    if (!hasParentMembership) {
      return c.json({ error: "user is not a member of the parent channel" }, 400)
    }

    const created = await queries.communityThread.addThreadParticipant(db, {
      threadChannelId: channelId,
      userId: targetUserId,
      source: PARTICIPANT_SOURCE.ADDED,
    })

    if (created) {
      const event = {
        type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
        relation: "notify",
        present: true,
        serverId: channel.serverId,
        channelId,
        userId: targetUserId,
      } as const
      const recipients =
        await queries.communityMembersResolver.resolveChannelContentRecipientUserIds(db, channelId)
      void fanOutToUsers(fanoutDeps, [...new Set(recipients)], event)
    }

    return c.json({ ok: true }, 201)
  })
  .delete("/:id/participants/:userId", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind === "work_thread_machine") {
      return c.json({ error: "forbidden: not available to work threads" }, 403)
    }
    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const [target, targetErr] = await resolveChannelLeaveTarget(
      db,
      new URL(c.req.url),
      actor,
      c.req.param("id"),
      c.req.param("userId"),
    )
    if (targetErr) return targetErr
    const { channelId, targetUserId } = target

    const access = await requireChannelAccess(db, channelId, actor.userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)
    if (!isThread(access.value.channel.type)) return c.json({ error: "not a thread" }, 400)

    const isSelf = targetUserId === actor.userId
    const isUnitCreator = access.value.channel.creatorId === actor.userId
    if (!isSelf && !isUnitCreator) return c.json({ error: "forbidden" }, 403)

    const removed = await queries.communityChannel.deleteThreadParticipantWithCreatorHandoff(
      db,
      channelId,
      targetUserId,
    )
    if (!removed) return c.json({ error: "participant not found" }, 404)
    const event = {
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
      relation: "notify",
      present: false,
      serverId: access.value.channel.serverId,
      channelId,
      userId: targetUserId,
    } as const
    const remaining = await queries.communityMembersResolver.resolveChannelContentRecipientUserIds(
      db,
      channelId,
    )
    for (const userId of new Set([...remaining, targetUserId])) {
      void broadcastToUserSafe(fanoutDeps, userId, event)
    }
    return new Response(null, { status: 204 })
  })
