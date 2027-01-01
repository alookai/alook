import { COMMUNITY_RESOURCE_CONTRACT_VERSION, isDmRef, isGroupDm, isThread, MAX_GROUP_DM_MEMBERS, PARTICIPANT_SOURCE, requestsCommunityContract, WS_EVENTS, type CommunityCliServerMember } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { resolveAndAuthorize } from "@alook/shared/messaging-kernel"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { createActorEgress, projectServerCliMembers } from "../../services/actor-egress"
import { apiErrorResponse } from "../../services/api-error"
import { getDb, getPrimaryDb } from "../../services/db"
import { fanOutDroppedBotState, fanOutToUsers } from "../../services/fanout"
import { postGroupDmSystemMessage, validateGroupDmInvitees } from "../../services/group-dm"
import { parseBoundedInt } from "../../services/member-dto"
import { readCommunityMembers } from "../../services/member-read"
import { postChannelSystemMessage } from "../../services/message-create"
import { requireChannelAccess } from "../../services/permissions"
import { fetchOnlineUserIds } from "../../services/presence"
import { resolveMessageTarget, resolveTargetForMember } from "../../services/resolve-ref"
import type { ApiWsDoEnv } from "../../services/ws-do-client"
import type { AppEnv } from "../../types"
import {
  makeDispatchDeps,
  makeFanoutDeps,
  parseJsonBody,
  rejectBotResponse,
  resolveChannelAccessPrimary,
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
  return projectServerCliMembers(rows, onlineSet)
}

const DM_REF_UNSUPPORTED_ERROR = "channel member is channel-scoped — DM refs are not supported"

function membershipChangeEvent(
  relation: "access" | "notify",
  present: boolean,
  serverId: string | null,
  channelId: string,
  userId: string,
) {
  return {
    type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
    relation,
    present,
    serverId,
    channelId,
    userId,
  } as const
}

async function handleBotChannelMember(
  db: Database,
  env: ApiWsDoEnv,
  botUserId: string,
  url: URL,
): Promise<Response> {
  const ref = url.searchParams.get("ref")
  if (!ref) return apiErrorResponse(400, "invalid_request", "channel ref required")
  if (isDmRef(ref)) return apiErrorResponse(400, "dm_ref_unsupported", DM_REF_UNSUPPORTED_ERROR)

  const resolved = await resolveTargetForMember(db, botUserId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: "bot",
  })
  if ("error" in resolved) {
    return Response.json({ error: resolved.message }, { status: resolved.error })
  }
  if (resolved.kind === "dm") {
    return apiErrorResponse(400, "dm_ref_unsupported", DM_REF_UNSUPPORTED_ERROR)
  }

  const channelId = resolved.channelId
  const access = await requireChannelAccess(db, channelId, botUserId)
  if (!access.ok) return Response.json({ error: access.error }, { status: access.status })

  const { channel, isPrivate } = access.value

  if (isGroupDm(channel.type)) {
    const groupMembers = await queries.communityGroupDm.listGroupDmMembersWithMeta(db, channelId)
    const members = await createActorEgress(db, botUserId).projectCliGroupMembers(
      groupMembers.map((m) => ({
        id: m.userId,
        name: m.name,
        discriminator: m.discriminator,
        role: m.userId === channel.creatorId ? "owner" : "member",
        isBot: m.isBot,
        ownerUserId: m.ownerUserId,
        statusEmoji: m.statusEmoji,
        statusText: m.statusText,
      })),
      fetchOnlineUserIds(
        env,
        groupMembers.map((m) => m.userId),
        `group:${channelId}`,
      ),
    )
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
      const profileByUser = new Map(userProfiles.map((p) => [p.userId, p]))
      const members = await createActorEgress(db, botUserId).projectCliGroupMembers(
        users.map((u) => {
          const profile = profileByUser.get(u.id)
          return {
            id: u.id,
            name: u.name,
            discriminator: u.discriminator,
            role: "member",
            isBot: u.isBot,
            ownerUserId: u.ownerUserId,
            statusEmoji: profile?.statusEmoji ?? null,
            statusText: profile?.statusText ?? null,
          }
        }),
        fetchOnlineUserIds(
          env,
          users.map((u) => u.id),
          `group-thread:${channelId}`,
        ),
      )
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
  .get("/:id/members", requireCommunityActor(), async (c) => {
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

    const [ctx, err] = await resolveChannelAccessPrimary(c, actor.userId)
    if (err) return err
    const { channelId, userId, db, access } = ctx
    const fanoutDeps = makeFanoutDeps(c, db)
    const channel = access.channel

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
      if (rawIds.length === 0) {
        return apiError(c, 400, "invalid_request", "userId or userIds is required")
      }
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
          void fanOutToUsers(
            fanoutDeps,
            allRecipients,
            membershipChangeEvent("access", true, null, channelId, addedId),
          )
        }
      }

      if (addRes.fullUserIds.length > 0) {
        return c.json(
          {
            error: "group_full",
            code: "group_full",
            params: { max: MAX_GROUP_DM_MEMBERS },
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
      return apiError(
        c,
        400,
        "thread_members_inherited",
        "threads inherit their parent's members — add participants instead",
      )
    }
    if (!access.isPrivate) {
      return apiError(c, 400, "channel_not_private", "channel is not in a private category")
    }

    const [body, bodyErr] = await parseJsonBody<{ userId?: string }>(c.req.raw)
    if (bodyErr) return bodyErr
    const targetUserId = body.userId
    if (!targetUserId || typeof targetUserId !== "string") {
      return apiError(c, 400, "invalid_request", "userId is required")
    }

    const targetMember = await queries.communityMember.getMember(db, channel.serverId!, targetUserId)
    if (!targetMember) {
      return apiError(c, 400, "not_server_member", "user is not a member of this server")
    }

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
        return apiError(
          c,
          403,
          "bot_private_channel_restricted",
          "This bot's owner only allows adding it to private channels they are in",
        )
      }
    }

    await queries.communityChannel.createChannelMember(db, {
      channelId,
      userId: targetUserId,
      addedBy: userId,
    })

    const recipients = await queries.communityChannel.getPrivateChannelAudienceUserIds(
      db,
      channelId,
    )
    void fanOutToUsers(
      fanoutDeps,
      [...new Set([...recipients, targetUserId])],
      membershipChangeEvent("access", true, channel.serverId, channelId, targetUserId),
    )

    return c.json({ ok: true }, 201)
  })
  .delete("/:id/members/:userId", requireCommunityActor({ allowInactiveBot: true, allowDelegatedHuman: true }), async (c) => {
    const actor = c.get("actor")!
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
      return apiError(
        c,
        400,
        "thread_members_inherited",
        "threads inherit their parent's members — remove participants instead",
      )
    }
    if (channel.type === "dm") {
      return apiError(c, 400, "dm_cannot_leave", "direct messages cannot be left")
    }
    if (!isGroup && !access.value.isPrivate) {
      return apiError(
        c,
        400,
        "public_channel_cannot_leave",
        "public channels cannot be left independently — leave the server instead",
      )
    }
    const isSelf = targetUserId === actor.userId
    if (channel.creatorId === targetUserId && !isSelf) {
      return apiError(
        c,
        400,
        isGroup ? "cannot_remove_group_owner" : "cannot_remove_channel_creator",
        isGroup ? "can't remove the group owner" : "can't remove the channel creator",
      )
    }
    if (!isSelf && !access.value.isCreator) return apiError(c, 403, "forbidden", "forbidden")

    let cascadedBots: Array<{ userId: string; name: string }> = []
    if (!isGroup && access.value.isPrivate && channel.serverId) {
      const targetServerMember = await queries.communityMember.getMember(
        db,
        channel.serverId,
        targetUserId,
      )
      if (targetServerMember) {
        const ownerBots = await queries.communityMember.listOwnerBotsInPrivateChannel(
          db,
          channel.serverId,
          channelId,
          targetUserId,
        )
        cascadedBots = ownerBots
          .filter((bot) => !bot.hideMyBots && !bot.allowBotInPrivateWithoutOwner)
          .map(({ userId, name }) => ({ userId, name }))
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
      return apiError(
        c,
        isGroup ? 400 : 409,
        isGroup ? "group_last_member" : "channel_last_member",
        isGroup
          ? "You are the last remaining member of this group — delete the group instead"
          : "You are the last remaining member of this private channel — delete the channel instead",
      )
    }
    if (result.status === "not-found") {
      return apiError(c, 404, "member_not_found", "member not found")
    }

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
    const updatedAt = new Date().toISOString()
    const removedFollows = result.removedFollows ?? []
    const removedMarks = result.removedMarks ?? []
    for (const removedId of allRemovedUserIds) {
      void fanOutToUsers(
        fanoutDeps,
        notifyUsers,
        membershipChangeEvent("access", false, channel.serverId, channelId, removedId),
      )
    }
    if (removedFollows.length > 0 || removedMarks.length > 0) {
      void fanOutDroppedBotState(fanoutDeps, { removedFollows, removedMarks }, updatedAt)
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
    const [ctx, err] = await resolveChannelAccessPrimary(c)
    if (err) return err
    const { channelId, db, access } = ctx
    const fanoutDeps = makeFanoutDeps(c, db)
    const channel = access.channel
    if (!isThread(channel.type)) return apiError(c, 400, "not_a_thread", "not a thread")

    const [body, bodyErr] = await parseJsonBody<{ userId?: string }>(c.req.raw)
    if (bodyErr) return bodyErr
    const targetUserId = body.userId
    if (!targetUserId || typeof targetUserId !== "string") {
      return apiError(c, 400, "invalid_request", "userId is required")
    }

    const parentId = channel.parentChannelId
    if (!parentId) {
      return apiError(c, 400, "thread_missing_parent", "thread has no parent channel")
    }
    let hasParentMembership: boolean
    if (channel.serverId && access.isPrivate) {
      // Anti-oracle guard (R2-P0-1): check private-parent `access` membership directly without
      // running the bot-unattended gate so adding a hidden bot to a side thread inside a private
      // channel behaves identically to a human (201) while reads/wakes stay fail-closed.
      const [parentChannel, targetMember, targetUser, hasAccess, hasPermNone] = await Promise.all([
        queries.communityChannel.getChannel(db, parentId),
        queries.communityMember.getMember(db, channel.serverId, targetUserId),
        queries.user.getUserInternal(db, targetUserId),
        queries.communityChannel.isChannelMember(db, parentId, targetUserId, "access"),
        queries.communityChannel.isChannelMember(db, parentId, targetUserId, "perm_none"),
      ])
      const targetIsBot = targetUser?.isBot === true
      const isHumanManager =
        !targetIsBot
        && Boolean(targetMember)
        && (targetMember!.role === "owner" || targetMember!.role === "admin")
      hasParentMembership =
        Boolean(parentChannel && targetMember)
        && (parentChannel!.creatorId === targetUserId || hasAccess)
        && (isHumanManager || !hasPermNone)
      if (hasParentMembership && targetIsBot && parentChannel!.botDefaultPermission === "none") {
        const isHidden = await createActorEgress(db, ctx.userId).isBotHidden(
          { kind: "server", serverId: channel.serverId, viewerId: ctx.userId },
          { id: targetUserId, isBot: true, ownerUserId: targetUser.ownerUserId },
        )
        if (!isHidden) {
          const [hasPoster, hasPermRead] = await Promise.all([
            queries.communityChannel.isChannelMember(db, parentId, targetUserId, "poster"),
            queries.communityChannel.isChannelMember(db, parentId, targetUserId, "perm_read"),
          ])
          hasParentMembership = hasPoster || hasPermRead
        }
      }
    } else {
      hasParentMembership = (
        await resolveAndAuthorize(db, {
          kind: "channel_id",
          channelId: parentId,
          accountId: targetUserId,
        })
      ).ok
    }
    if (!hasParentMembership) {
      return apiError(
        c,
        400,
        "user_not_in_parent_channel",
        "user is not a member of the parent channel",
      )
    }

    const created = await queries.communityThread.addThreadParticipant(db, {
      threadChannelId: channelId,
      userId: targetUserId,
      source: PARTICIPANT_SOURCE.ADDED,
    })

    if (created) {
      const recipients =
        await queries.communityMembersResolver.resolveChannelContentRecipientUserIds(db, channelId)
      void fanOutToUsers(
        fanoutDeps,
        [...new Set(recipients)],
        membershipChangeEvent("notify", true, channel.serverId, channelId, targetUserId),
      )
    }

    return c.json({ ok: true }, 201)
  })
  .delete("/:id/participants/:userId", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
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
    if (!isThread(access.value.channel.type)) {
      return apiError(c, 400, "not_a_thread", "not a thread")
    }

    const isSelf = targetUserId === actor.userId
    const isUnitCreator = access.value.channel.creatorId === actor.userId
    if (!isSelf && !isUnitCreator) return apiError(c, 403, "forbidden", "forbidden")

    const removed = await queries.communityChannel.deleteThreadParticipantWithCreatorHandoff(
      db,
      channelId,
      targetUserId,
    )
    if (!removed) return apiError(c, 404, "participant_not_found", "participant not found")
    const remaining = await queries.communityMembersResolver.resolveChannelContentRecipientUserIds(
      db,
      channelId,
    )
    void fanOutToUsers(
      fanoutDeps,
      [...new Set([...remaining, targetUserId])],
      membershipChangeEvent("notify", false, access.value.channel.serverId, channelId, targetUserId),
    )
    return new Response(null, { status: 204 })
  })
