import { MAX_GROUP_DM_MEMBERS, messagePreview, parseCommunityDmsRead, WS_EVENTS } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { getActorEgress } from "../../services/actor-egress"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastDeliveriesSafe, broadcastToUserSafe } from "../../services/fanout"
import {
  parseGroupDmName,
  postGroupDmSystemMessage,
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

async function broadcastPinChanged(
  c: Context<AppEnv>,
  db: ReturnType<typeof getPrimaryDb>,
  userId: string,
  channelId: string,
  pinnedAt: string | null,
) {
  await broadcastToUserSafe(makeFanoutDeps(c, db), userId, {
    type: WS_EVENTS.CHANNEL_PIN_CHANGED,
    channelId,
    pinnedAt,
  })
  return c.json({ channelId, pinnedAt }, 200)
}

async function handleUnpinConversation(c: Context<AppEnv>, kind: "dm" | "thread") {
  const id = c.req.param("id")
  if (!id) return apiError(c, 400, "channel_id_required", "channel id required")
  const { userId } = c.get("humanAuth")!
  const db = getPrimaryDb(c.env.DB)
  if (kind === "dm") {
    await queries.communityDmPin.unpinDmConversation(db, userId, id)
  } else {
    await queries.communityThreadPin.unpinThreadConversation(db, userId, id)
  }
  return broadcastPinChanged(c, db, userId, id, null)
}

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
    const [rows, groupRows, pinnedRows, readableDmIds, settings] = await Promise.all([
      queries.communityDm.listDMs(db, auth.userId),
      queries.communityGroupDm.listGroupDMs(db, auth.userId),
      queries.communityDmPin.listPinnedDmChannels(db, auth.userId),
      queries.communityInbox.listReadableDmChannelIds(db, auth.userId),
      queries.communityNotificationEligibility.loadUserNotificationSettingLookup(db, auth.userId),
    ])
    const groupDmChannelIds = groupRows.map((g) => g.id)
    const ownedBotDmIds = rows.filter((r) => r.otherUserIsBot && r.otherUserOwnerUserId === auth.userId).map((r) => r.id)
    const [unreadRows, sidechatDmIds] = await Promise.all([
      readableDmIds.length + groupDmChannelIds.length > 0
        ? queries.communityInbox.listEligibleUnreadDms(db, auth.userId, {
            settings,
            dmChannelIds: [...readableDmIds, ...groupDmChannelIds],
            includePassive: true,
          })
        : [],
      ownedBotDmIds.length > 0 ? queries.communityDm?.listDmIdsWithSidechats?.(db, ownedBotDmIds) : undefined,
    ])

    const unreadByChannelId = new Map(unreadRows.map((row) => [row.channelId, row.lastUnreadSeq]))
    const unreadGroupByChannelId = unreadByChannelId
    const pinnedAtByChannelId = new Map(pinnedRows.map((row) => [row.channelId, row.pinnedAt]))

    const conversations = (
      await getActorEgress(c, db, auth.userId).projectDmAndGroupConversations({
        dmRows: rows,
        groupRows,
        unreadByChannelId,
        unreadGroupByChannelId,
        pinnedAtByChannelId,
        sidechatDmIds,
      })
    ).sort((a, b) => {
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
    if (!id) return apiError(c, 400, "channel_id_required", "channel id required")
    const { userId } = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)
    const result = await queries.communityDmPin.pinDmConversation(db, userId, id)
    if (!result.pinned || !result.pinnedAt) {
      return apiError(c, 404, "dm_not_found", "direct message conversation not found")
    }
    return broadcastPinChanged(c, db, userId, id, result.pinnedAt)
  })
  .delete("/me/dms/:id/pin", requireHumanAuth(), (c) => handleUnpinConversation(c, "dm"))
  .post("/me/group-dms", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const rejected = rejectBotResponse(actor)
    if (rejected) return rejected

    const [body, bodyErr] = await parseJsonBody<{ memberIds?: unknown; name?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr

    if (!Array.isArray(body.memberIds) || body.memberIds.some((id) => typeof id !== "string")) {
      return apiError(c, 400, "invalid_member_ids", "memberIds must be an array of user ids")
    }

    const creatorId = actor.userId
    const uniqueInvitees = [
      ...new Set(body.memberIds.map((id) => id.trim()).filter((id) => id && id !== creatorId)),
    ]
    if (uniqueInvitees.length === 0) {
      return apiError(c, 400, "group_dm_members_required", "at least one other member is required")
    }
    if (uniqueInvitees.length > MAX_GROUP_DM_MEMBERS - 1) {
      return apiError(
        c,
        400,
        "group_dm_member_limit_reached",
        `group chat supports at most ${MAX_GROUP_DM_MEMBERS} members`,
        { max: MAX_GROUP_DM_MEMBERS },
      )
    }

    const parsedName = parseGroupDmName(body.name)
    if (!parsedName.ok) {
      return apiError(c, parsedName.status, parsedName.code, parsedName.error, parsedName.params)
    }

    const db = getPrimaryDb(c.env.DB)
    const validation = await validateGroupDmInvitees(db, creatorId, uniqueInvitees)
    if (!validation.ok) return apiError(c, validation.status, validation.code, validation.error)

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
    const conversation = await getActorEgress(c, db, creatorId).projectGroupDmConversation({
      id: created.id,
      channel: {
        ...created,
        messageCount: sysMsg ? (created.messageCount ?? 0) + 1 : created.messageCount,
      },
      memberCount: membersWithMeta.length,
      memberPreviews: membersWithMeta.slice(0, 4),
      lastMessageAt: created.lastMessageAt,
      createdAt: created.createdAt,
      preview: sysMsg ? messagePreview(sysMsg) : "",
    })

    return c.json({ conversation }, 201)
  })
  .put("/me/threads/:id/pin", requireHumanAuth(), async (c) => {
    const id = c.req.param("id")
    if (!id) return apiError(c, 400, "channel_id_required", "channel id required")
    const auth = c.get("humanAuth")!

    const db = getPrimaryDb(c.env.DB)
    const access = await requireChannelAccess(db, id, auth.userId)
    if (!access.ok) return apiError(c, 404, "thread_not_found", "thread not found")

    const channel = access.value.channel
    if (channel.type !== "thread" || !channel.serverId || !channel.parentChannelId) {
      return apiError(c, 404, "thread_not_found", "thread not found")
    }

    const result = await queries.communityThreadPin.pinThreadConversation(db, auth.userId, id)
    if (result.status === "not-eligible") {
      return apiError(c, 404, "thread_not_found", "thread not found")
    }
    if (result.status === "limit-reached") {
      return apiError(
        c,
        409,
        "thread_pin_limit_reached",
        `You can pin up to ${result.limit} threads per channel`,
        { limit: result.limit },
      )
    }

    return broadcastPinChanged(c, db, auth.userId, id, result.pinnedAt)
  })
  .delete("/me/threads/:id/pin", requireHumanAuth(), (c) => handleUnpinConversation(c, "thread"))
