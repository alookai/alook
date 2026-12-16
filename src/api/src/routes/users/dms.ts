import { communityChannelResourceFromStorage, CommunityMemberRelationSchema, MAX_GROUP_DM_MEMBERS, parseCommunityDmsRead, projectCommunityResourceProfile, WS_EVENTS, type CommunityDmConversationItem } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastDeliveriesSafe, broadcastToUserSafe } from "../../services/fanout"
import {
  parseGroupDmName,
  postGroupDmSystemMessage,
  serializeGroupDmConversation,
  validateGroupDmInvitees,
} from "../../services/group-dm"
import { requireChannelAccess } from "../../services/permissions"
import type { AppEnv } from "../../types"
import {
  formatFollowingBotsByChannel,
  makeDispatchDeps,
  makeFanoutDeps,
  parseJsonBody,
  rejectBotResponse,
} from "../route-helpers"

export const usersDmsRoutes = new Hono<AppEnv>()
  .get("/me/dms/following-bots", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getDb(c.env.DB)
    const rows = await withD1Retry(
      () => queries.communityBotFollow.listFollowingBotsForUserDms(db, auth.userId),
      { route: "community/dms/following-bots:list" },
    )
    return Response.json(formatFollowingBotsByChannel(rows), {
      status: 200,
      headers: { "Cache-Control": "private, no-store" },
    })
  })
  .get("/me/dms", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const canShareUnreadContext =
      typeof (db as unknown as { select?: unknown })?.select === "function"
      && typeof queries.communityInbox.listReadableDmChannelIds === "function"
      && typeof queries.communityNotificationEligibility?.loadUserNotificationSettingLookup
        === "function"

    let rows: Awaited<ReturnType<typeof queries.communityDm.listDMs>>
    let unreadRows: Awaited<ReturnType<typeof queries.communityInbox.listEligibleUnreadDms>>
    let groupRows: Awaited<ReturnType<typeof queries.communityGroupDm.listGroupDMs>>
    let unreadGroupRows: Awaited<
      ReturnType<typeof queries.communityInbox.listEligibleUnreadGroupDms>
    >
    let pinnedRows: Awaited<ReturnType<typeof queries.communityDmPin.listPinnedDmChannels>>

    if (canShareUnreadContext) {
      let readableDmIds: string[]
      let settings: Awaited<
        ReturnType<typeof queries.communityNotificationEligibility.loadUserNotificationSettingLookup>
      >
      ;[rows, groupRows, pinnedRows, readableDmIds, settings] = await Promise.all([
        queries.communityDm.listDMs(db, auth.userId),
        queries.communityGroupDm.listGroupDMs(db, auth.userId),
        queries.communityDmPin.listPinnedDmChannels(db, auth.userId),
        queries.communityInbox.listReadableDmChannelIds(db, auth.userId),
        queries.communityNotificationEligibility.loadUserNotificationSettingLookup(db, auth.userId),
      ])
      const groupDmChannelIds = groupRows.map((g) => g.id)
      ;[unreadRows, unreadGroupRows] = await Promise.all([
        readableDmIds.length > 0
          ? queries.communityInbox.listEligibleUnreadDms(db, auth.userId, {
              settings,
              dmChannelIds: readableDmIds,
              includePassive: true,
            })
          : Promise.resolve([]),
        groupDmChannelIds.length > 0
          ? queries.communityInbox.listEligibleUnreadGroupDms(db, auth.userId, {
              settings,
              groupDmChannelIds,
              includePassive: true,
            })
          : Promise.resolve([]),
      ])
    } else {
      ;[rows, unreadRows, groupRows, unreadGroupRows, pinnedRows] = await Promise.all([
        queries.communityDm.listDMs(db, auth.userId),
        queries.communityInbox.listEligibleUnreadDms(db, auth.userId, { includePassive: true }),
        queries.communityGroupDm.listGroupDMs(db, auth.userId),
        queries.communityInbox.listEligibleUnreadGroupDms(db, auth.userId, {
          includePassive: true,
        }),
        queries.communityDmPin.listPinnedDmChannels(db, auth.userId),
      ])
    }

    const unreadByChannelId = new Map(unreadRows.map((row) => [row.channelId, row.lastUnreadSeq]))
    const unreadGroupByChannelId = new Map(
      unreadGroupRows.map((row) => [row.channelId, row.lastUnreadSeq]),
    )
    const pinnedAtByChannelId = new Map(pinnedRows.map((row) => [row.channelId, row.pinnedAt]))

    const botCandidates = [
      ...rows
        .filter((r) => r.otherUserIsBot === true)
        .map((r) => ({ id: r.otherUserId, isBot: true, ownerUserId: r.otherUserOwnerUserId ?? null })),
      ...groupRows.flatMap((g) =>
        g.memberPreviews
          .filter((m) => m.isBot === true)
          .map((m) => ({ id: m.userId, isBot: true, ownerUserId: m.ownerUserId ?? null })),
      ),
    ]
    const hiddenBotIds =
      botCandidates.length > 0
        ? await queries.communityUserProfile.resolveHiddenBotIdsForViewer(
            db,
            auth.userId,
            botCandidates,
            { alwaysHideNonFriends: true },
          )
        : new Set<string>()

    const dmConversations: CommunityDmConversationItem[] = rows.map((r) => ({
      id: r.id,
      channel: communityChannelResourceFromStorage(r.channel),
      profile: projectCommunityResourceProfile({
        id: r.otherUserId,
        name: r.otherUserName,
        discriminator: r.otherUserDiscriminator,
        image: r.otherUserImage,
        avatarVersion: r.otherUserAvatarVersion,
        isBot: r.otherUserIsBot,
        revealBot: r.otherUserIsBot === true && !hiddenBotIds.has(r.otherUserId),
        ownerUserId: r.otherUserOwnerUserId,
        viewerId: auth.userId,
        statusEmoji: r.otherUserStatusEmoji,
        statusText: r.otherUserStatusText,
        includeStatus: true,
      }),
      memberships: [
          CommunityMemberRelationSchema.parse({
            channelId: r.id,
            userId: auth.userId,
            relation: "access",
            source: r.selfSource,
            isCreator: r.channel?.creatorId === auth.userId,
            role: null,
            memberId: null,
          }),
          CommunityMemberRelationSchema.parse({
            channelId: r.id,
            userId: r.otherUserId,
            relation: "access",
            source: r.peerSource,
            isCreator: r.channel?.creatorId === r.otherUserId,
            role: null,
            memberId: null,
          }),
        ],
        userId: r.otherUserId,
        preview: "",
        activityAt: r.lastMessageAt ?? r.createdAt,
        pinnedAt: pinnedAtByChannelId.get(r.id) ?? null,
        unread: unreadByChannelId.has(r.id),
        ...(unreadByChannelId.has(r.id) ? { lastUnreadSeq: unreadByChannelId.get(r.id) } : {}),
    }))

    const groupConversations: CommunityDmConversationItem[] = groupRows.map((g) =>
      serializeGroupDmConversation(
        g,
        auth.userId,
        unreadGroupByChannelId.get(g.id),
        pinnedAtByChannelId.get(g.id) ?? null,
        hiddenBotIds,
      ),
    )

    const conversations = [...dmConversations, ...groupConversations].sort((a, b) => {
      const aPinned = Boolean(a.pinnedAt)
      const bPinned = Boolean(b.pinnedAt)
      if (aPinned !== bPinned) return aPinned ? -1 : 1
      return (
        b.activityAt.localeCompare(a.activityAt)
        || (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "")
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      )
    })

    return c.json(parseCommunityDmsRead({ conversations }, auth.userId), 200)
  })
  .put("/me/dms/:id/pin", requireHumanAuth(), async (c) => {
    const id = c.req.param("id")
    if (!id) return c.json({ error: "channel id required" }, 400)
    const auth = c.get("humanAuth")!

    const db = getPrimaryDb(c.env.DB)
    const result = await queries.communityDmPin.pinDmConversation(db, auth.userId, id)
    if (!result.pinned || !result.pinnedAt) {
      return c.json({ error: "direct message conversation not found" }, 404)
    }

    await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
      type: WS_EVENTS.CHANNEL_PIN_CHANGED,
      channelId: id,
      pinnedAt: result.pinnedAt,
    })

    return c.json({ channelId: id, pinnedAt: result.pinnedAt }, 200)
  })
  .delete("/me/dms/:id/pin", requireHumanAuth(), async (c) => {
    const id = c.req.param("id")
    if (!id) return c.json({ error: "channel id required" }, 400)
    const auth = c.get("humanAuth")!

    const db = getPrimaryDb(c.env.DB)
    await queries.communityDmPin.unpinDmConversation(db, auth.userId, id)
    await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
      type: WS_EVENTS.CHANNEL_PIN_CHANGED,
      channelId: id,
      pinnedAt: null,
    })

    return c.json({ channelId: id, pinnedAt: null }, 200)
  })
  .post("/me/group-dms", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const rejected = rejectBotResponse(actor)
    if (rejected) return rejected

    const [body, bodyErr] = await parseJsonBody<{ memberIds?: unknown; name?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr

    if (!Array.isArray(body.memberIds) || body.memberIds.some((id) => typeof id !== "string")) {
      return c.json({ error: "memberIds must be an array of user ids" }, 400)
    }

    const creatorId = actor.userId
    const uniqueInvitees = [
      ...new Set(body.memberIds.map((id) => id.trim()).filter((id) => id && id !== creatorId)),
    ]
    if (uniqueInvitees.length === 0) {
      return c.json({ error: "at least one other member is required" }, 400)
    }
    if (uniqueInvitees.length > MAX_GROUP_DM_MEMBERS - 1) {
      return c.json({ error: `group chat supports at most ${MAX_GROUP_DM_MEMBERS} members` }, 400)
    }

    const parsedName = parseGroupDmName(body.name)
    if (!parsedName.ok) return c.json({ error: parsedName.error }, parsedName.status)

    const db = getPrimaryDb(c.env.DB)
    const validation = await validateGroupDmInvitees(db, creatorId, uniqueInvitees)
    if (!validation.ok) return c.json({ error: validation.error }, validation.status)

    const created = await queries.communityGroupDm.createGroupDM(db, {
      creatorId,
      memberIds: uniqueInvitees,
      name: parsedName.value,
    })

    const addedNames = validation.users
      .map((u) => u.name)
      .filter(Boolean)
      .join(", ")
    const sysContent = addedNames
      ? `Created the group and added ${addedNames}`
      : "Created the group"
    const sysMsg = await postGroupDmSystemMessage(makeDispatchDeps(c, db), {
      channelId: created.id,
      authorId: creatorId,
      authorKind: actor.kind === "human" ? "human" : "bot",
      content: sysContent,
    })

    const allMemberIds = [creatorId, ...uniqueInvitees]
    await broadcastDeliveriesSafe(
      makeFanoutDeps(c, db),
      allMemberIds.map((memberId) => ({
        userId: memberId,
        event: {
          type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
          relation: "access",
          present: true,
          serverId: null,
          channelId: created.id,
          userId: memberId,
        },
      })),
    )

    const membersWithMeta = await queries.communityGroupDm.listGroupDmMembersWithMeta(
      db,
      created.id,
    )
    const lastMessageAt = sysMsg?.createdAt ?? created.lastMessageAt
    const conversation = serializeGroupDmConversation(
      {
        id: created.id,
        channel: {
          ...created,
          lastMessageAt,
          messageCount: sysMsg ? (created.messageCount ?? 0) + 1 : created.messageCount,
        },
        memberCount: membersWithMeta.length,
        memberPreviews: membersWithMeta.slice(0, 4),
        lastMessageAt,
        createdAt: created.createdAt,
        preview: sysMsg?.content ?? "",
      },
      creatorId,
    )

    return c.json({ conversation }, 201)
  })
  .put("/me/threads/:id/pin", requireHumanAuth(), async (c) => {
    const id = c.req.param("id")
    if (!id) return c.json({ error: "channel id required" }, 400)
    const auth = c.get("humanAuth")!

    const db = getPrimaryDb(c.env.DB)
    const access = await requireChannelAccess(db, id, auth.userId)
    if (!access.ok) return c.json({ error: "thread not found" }, 404)

    const channel = access.value.channel
    if (channel.type !== "thread" || !channel.serverId || !channel.parentChannelId) {
      return c.json({ error: "thread not found" }, 404)
    }

    const result = await queries.communityThreadPin.pinThreadConversation(db, auth.userId, id)
    if (result.status === "not-eligible") {
      return c.json({ error: "thread not found" }, 404)
    }
    if (result.status === "limit-reached") {
      return c.json({ error: `You can pin up to ${result.limit} threads per channel` }, 409)
    }

    await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
      type: WS_EVENTS.CHANNEL_PIN_CHANGED,
      channelId: id,
      pinnedAt: result.pinnedAt,
    })

    return c.json({ channelId: id, pinnedAt: result.pinnedAt }, 200)
  })
  .delete("/me/threads/:id/pin", requireHumanAuth(), async (c) => {
    const id = c.req.param("id")
    if (!id) return c.json({ error: "channel id required" }, 400)
    const auth = c.get("humanAuth")!

    const db = getPrimaryDb(c.env.DB)
    await queries.communityThreadPin.unpinThreadConversation(db, auth.userId, id)
    await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
      type: WS_EVENTS.CHANNEL_PIN_CHANGED,
      channelId: id,
      pinnedAt: null,
    })

    return c.json({ channelId: id, pinnedAt: null }, 200)
  })
