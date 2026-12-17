import { ASSIGNABLE_ROLES, canonicalCommunityUserImage, canManageServer, DEFAULT_MEMBERS_PAGE_SIZE, formatHandle, isAssignableRole, isHiddenServerBotRow, isServerOwner, MAX_MEMBERS_PAGE_SIZE, MAX_SERVER_BAN_REASON_LENGTH, parseCommunityServerMembersRead, parseNameAndTag, pickMaskedBotStatus, WS_EVENTS } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import {
  broadcastToUserSafe,
  fanOutBotFollowUnfollowed,
  fanOutToServerMembers,
  publishServerMemberLeaves,
} from "../../services/fanout"
import {
  buildMemberPaginatedResponse,
  encodeMemberSearchCursor,
  mapMemberForApi,
  parseBoundedInt,
  parseMemberCursor,
  parseMemberSearchCursor,
} from "../../services/member-dto"
import {
  annotateRestrictedPrivateChannelMembers,
  requireChannelAccess,
  requireServerAdmin,
  requireServerMember,
} from "../../services/permissions"
import { fetchOnlineUserIds, toMemberStatus } from "../../services/presence"
import { addOwnedBotToServer } from "../../services/server-domain"
import type { AppEnv } from "../../types"
import {
  makeFanoutDeps,
  parseJsonBody,
  rejectBotResponse,
  runBoundedTasks,
} from "../route-helpers"

async function resolveExcludeChannelFilter(
  db: Database,
  serverId: string,
  userId: string,
  url: URL,
): Promise<
  | {
      ok: true
      excludeChannel?: {
        channelId: string
        relation: "access" | "notify"
        excludeUserId?: string | null
      }
      privateAccessChannel: { channelId: string; creatorId: string | null } | null
    }
  | { ok: false; status: 400 | 401 | 403 | 404; error: string }
> {
  const excludeChannelId = url.searchParams.get("excludeChannelId")?.trim() || null
  const rawExcludeRelation = url.searchParams.get("excludeRelation")
  if (
    rawExcludeRelation !== null
    && rawExcludeRelation !== "access"
    && rawExcludeRelation !== "notify"
  ) {
    return { ok: false, status: 400, error: "invalid excludeRelation" }
  }
  if (!excludeChannelId) {
    return { ok: true, privateAccessChannel: null }
  }
  const channelAccess = await requireChannelAccess(db, excludeChannelId, userId)
  if (!channelAccess.ok) {
    return { ok: false, status: channelAccess.status, error: channelAccess.error }
  }
  if (channelAccess.value.channel.serverId !== serverId) {
    return { ok: false, status: 400, error: "channel does not belong to this server" }
  }
  const relation = rawExcludeRelation ?? "access"
  const excludeChannel =
    relation === "notify"
      ? { channelId: channelAccess.value.channel.id, relation: "notify" as const }
      : {
          channelId: channelAccess.value.anchor.id,
          relation: "access" as const,
          excludeUserId: channelAccess.value.anchor.creatorId,
        }
  const privateAccessChannel =
    relation === "access" && channelAccess.value.isPrivate
      ? {
          channelId: channelAccess.value.anchor.id,
          creatorId: channelAccess.value.anchor.creatorId,
        }
      : null
  return { ok: true, excludeChannel, privateAccessChannel }
}

export const serverMembersAndBansRoutes = new Hono<AppEnv>()
  .get("/:id/members/search", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return c.json({ error: "missing server id" }, 400)
    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)
    const auth = await requireServerMember(db, serverId, authUser.userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const url = new URL(c.req.url)
    const q = url.searchParams.get("q")?.trim() ?? ""
    if (q.length < 1) return c.json({ error: "q required" }, 400)

    const limit = parseBoundedInt(
      url.searchParams.get("limit"),
      MAX_MEMBERS_PAGE_SIZE,
      MAX_MEMBERS_PAGE_SIZE,
    )
    const cursor = parseMemberSearchCursor(url.searchParams.get("cursor"), { serverId, query: q })
    if (cursor === null) return c.json({ error: "invalid cursor" }, 400)

    const excludeFilter = await resolveExcludeChannelFilter(db, serverId, authUser.userId, url)
    if (!excludeFilter.ok) return c.json({ error: excludeFilter.error }, excludeFilter.status)

    const page = await withD1Retry(
      () =>
        queries.communityMember.searchMembers(db, serverId, q, {
          limit,
          cursor,
          ...(excludeFilter.excludeChannel ? { excludeChannel: excludeFilter.excludeChannel } : {}),
        }),
      { route: "community/servers/members:search" },
    )
    const members = await annotateRestrictedPrivateChannelMembers(db, {
      serverId,
      privateAccessChannel: excludeFilter.privateAccessChannel,
      members: page.members.map((r) => mapMemberForApi(r, authUser.userId)),
    })
    const nextCursor = page.cursor
      ? encodeMemberSearchCursor({
          serverId,
          query: q,
          name: page.cursor.name,
          id: page.cursor.id,
        })
      : undefined

    return c.json(
      parseCommunityServerMembersRead(
        {
          viewerId: authUser.userId,
          serverId,
          members,
          limit,
          hasMore: page.hasMore,
          cursor: nextCursor,
        },
        serverId,
        authUser.userId,
        true,
      ),
      200,
    )
  })
  .get("/:id/members", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const db = getDb(c.env.DB)
    const actor = c.get("actor")!
    const url = new URL(c.req.url)

    if (isAgentActor(actor)) {
      const serverRef = url.searchParams.get("server")
      if (!serverRef) return c.json({ error: "missing server query param" }, 400)
      if (!parseNameAndTag(serverRef)) {
        return c.json({ error: "invalid server handle, expected name#0042" }, 400)
      }
      const servers = await withD1Retry(
        () => queries.communityServer.resolveServerByNameForMember(db, actor.userId, serverRef),
        { route: "community/servers/members:bot-resolve" },
      )
      if (servers.length === 0) {
        return c.json({ error: `server not found: ${serverRef}` }, 404)
      }
      const serverId = servers[0]!.id
      const limit = parseBoundedInt(
        url.searchParams.get("limit"),
        DEFAULT_MEMBERS_PAGE_SIZE,
        MAX_MEMBERS_PAGE_SIZE,
      )
      const cursor = parseMemberCursor(url.searchParams.get("cursor"))
      const page = await withD1Retry(
        () => queries.communityMember.listMembersPaginated(db, serverId, { cursor, limit }),
        { route: "community/servers/members:bot-list" },
      )
      const onlineSet = await fetchOnlineUserIds(
        c.env,
        page.members.map((r) => r.userId),
        serverId,
      )
      const members = page.members.map((r) => {
        const masked = isHiddenServerBotRow(r) ? pickMaskedBotStatus(r.userId) : null
        return {
          handle: formatHandle(r.userName ?? "", r.discriminator ?? "0000"),
          role: r.role ?? "member",
          online: onlineSet.has(r.userId),
          status: toMemberStatus(masked ?? r),
        }
      })
      const cursorOut = page.cursor ? `${page.cursor.joinedAt}|${page.cursor.id}` : undefined
      return c.json({ members, hasMore: page.hasMore, cursor: cursorOut }, 200)
    }

    const serverId = c.req.param("id")
    if (!serverId) return c.json({ error: "missing server id" }, 400)
    const auth = await requireServerMember(db, serverId, actor.userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const limit = parseBoundedInt(
      url.searchParams.get("limit"),
      DEFAULT_MEMBERS_PAGE_SIZE,
      MAX_MEMBERS_PAGE_SIZE,
    )
    const excludeFilter = await resolveExcludeChannelFilter(db, serverId, actor.userId, url)
    if (!excludeFilter.ok) return c.json({ error: excludeFilter.error }, excludeFilter.status)

    const q = url.searchParams.get("q")?.trim() ?? ""
    if (q.length > 0) {
      const searchCursor = parseMemberSearchCursor(url.searchParams.get("cursor"), {
        serverId,
        query: q,
      })
      if (searchCursor === null) return c.json({ error: "invalid cursor" }, 400)
      const page = await withD1Retry(
        () =>
          queries.communityMember.searchMembers(db, serverId, q, {
            limit,
            cursor: searchCursor,
            ...(excludeFilter.excludeChannel
              ? { excludeChannel: excludeFilter.excludeChannel }
              : {}),
          }),
        { route: "community/servers/members:list-search" },
      )
      const members = await annotateRestrictedPrivateChannelMembers(db, {
        serverId,
        privateAccessChannel: excludeFilter.privateAccessChannel,
        members: page.members.map((r) => mapMemberForApi(r, actor.userId)),
      })
      const nextCursor = page.cursor
        ? encodeMemberSearchCursor({
            serverId,
            query: q,
            name: page.cursor.name,
            id: page.cursor.id,
          })
        : undefined
      return c.json(
        parseCommunityServerMembersRead(
          {
            viewerId: actor.userId,
            serverId,
            members,
            limit,
            hasMore: page.hasMore,
            cursor: nextCursor,
          },
          serverId,
          actor.userId,
          true,
        ),
        200,
      )
    }

    const cursor = parseMemberCursor(url.searchParams.get("cursor"))
    const [page, total] = await Promise.all([
      withD1Retry(
        () =>
          queries.communityMember.listMembersPaginated(db, serverId, {
            cursor,
            limit,
            ...(excludeFilter.excludeChannel
              ? { excludeChannel: excludeFilter.excludeChannel }
              : {}),
          }),
        { route: "community/servers/members:list" },
      ),
      withD1Retry(() => queries.communityMember.countMembers(db, serverId), {
        route: "community/servers/members:count",
      }),
    ])
    const envelope = buildMemberPaginatedResponse(page.members, page.hasMore)
    const members = await annotateRestrictedPrivateChannelMembers(db, {
      serverId,
      privateAccessChannel: excludeFilter.privateAccessChannel,
      members: envelope.members.map((r) => mapMemberForApi(r, actor.userId, { botGating: true })),
    })
    return c.json(
      parseCommunityServerMembersRead(
        {
          viewerId: actor.userId,
          serverId,
          members,
          hasMore: envelope.hasMore,
          cursor: envelope.cursor,
          limit,
          total,
        },
        serverId,
        actor.userId,
        false,
      ),
      200,
    )
  })
  .post("/:id/members", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const rejected = rejectBotResponse(actor)
    if (rejected) return rejected

    const serverId = c.req.param("id")
    if (!serverId) return c.json({ error: "missing server id" }, 400)

    const [body, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    if (!body || typeof body !== "object") {
      return c.json({ error: "invalid request body" }, 400)
    }

    const rawUserId = (body as { userId?: unknown }).userId
    const targetUserId = typeof rawUserId === "string" ? rawUserId.trim() : ""
    if (!targetUserId) return c.json({ error: "userId is required" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const auth = await requireServerMember(db, serverId, actor.userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const result = await addOwnedBotToServer(makeFanoutDeps(c, db), {
      serverId,
      botId: targetUserId,
      ownerUserId: actor.userId,
    })
    if (!result.ok) return c.json({ error: result.error }, result.status)

    return c.json(
      {
        member: result.member,
        serverId: result.serverId,
        online: result.online,
        alreadyMember: result.alreadyMember,
      },
      result.alreadyMember ? 200 : 201,
    )
  })
  .patch("/:id/members/:memberId", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    const memberId = c.req.param("memberId")
    if (!serverId) return c.json({ error: "missing server id" }, 400)
    if (!memberId) return c.json({ error: "missing member id" }, 400)
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)

    const auth = await requireServerAdmin(db, serverId, authUser.userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)
    const caller = auth.value

    const [body, bodyErr] = await parseJsonBody<{ role?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr

    if (!isAssignableRole(body.role)) {
      return c.json({ error: `role must be one of: ${ASSIGNABLE_ROLES.join(", ")}` }, 400)
    }
    if (memberId === caller.id) {
      return c.json({ error: "cannot change your own role" }, 400)
    }

    const target = await queries.communityMember.getMemberById(db, memberId, { serverId })
    if (!target) return c.json({ error: "member not found" }, 404)

    if (isServerOwner(target.role)) {
      return c.json({ error: "cannot change the owner's role" }, 403)
    }
    if (canManageServer(target.role) && !isServerOwner(caller.role)) {
      return c.json({ error: "only the owner can change an admin's role" }, 403)
    }

    const updated = await queries.communityMember.updateRole(db, memberId, body.role)
    if (!updated) return c.json({ error: "member not found" }, 404)

    void fanOutToServerMembers(makeFanoutDeps(c, db), serverId, {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId,
      memberId,
      changes: { role: body.role },
    })

    return c.json(updated, 200)
  })
  .delete("/:id/members/:memberId", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    const memberId = c.req.param("memberId")
    if (!serverId) return c.json({ error: "missing server id" }, 400)
    if (!memberId) return c.json({ error: "missing member id" }, 400)
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)

    const auth = await requireServerAdmin(db, serverId, authUser.userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)
    const caller = auth.value

    if (memberId === caller.id) {
      return c.json({ error: "cannot kick yourself, use leave instead" }, 400)
    }

    const target = await queries.communityMember.getMemberById(db, memberId, { serverId })
    if (!target) return c.json({ error: "member not found" }, 404)

    if (isServerOwner(target.role)) {
      return c.json({ error: "cannot kick the server owner" }, 403)
    }
    if (canManageServer(target.role) && !isServerOwner(caller.role)) {
      return c.json({ error: "only the owner can remove an admin" }, 403)
    }

    const targetInternal = await queries.user.getUserInternal(db, target.userId)
    const targetIsBot = targetInternal?.isBot === true
    const botIdsToCascade = targetIsBot
      ? []
      : await queries.communityMember.listOwnerBotsInServer(db, serverId, target.userId)

    const removed = await queries.communityMember.removeMemberAndOwnerBots(
      db,
      memberId,
      serverId,
      target.userId,
      botIdsToCascade,
    )
    if (!removed) return c.json({ error: "member not found" }, 404)

    const updatedAt = new Date().toISOString()
    const removedFollows = removed.removedBotFollows ?? []
    const fanoutDeps = makeFanoutDeps(c, db)
    await runBoundedTasks([
      () => publishServerMemberLeaves(fanoutDeps, serverId, [target.userId, ...botIdsToCascade]),
      ...(!targetIsBot
        ? [
            () =>
              broadcastToUserSafe(fanoutDeps, target.userId, {
                type: WS_EVENTS.SERVER_RAIL_CHANGED,
              }),
          ]
        : []),
      ...(removedFollows.length > 0
        ? [() => fanOutBotFollowUnfollowed(fanoutDeps, removedFollows, updatedAt)]
        : []),
    ])

    return c.body(null, 204)
  })
  .get("/:id/bans", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return c.json({ error: "missing server id" }, 400)
    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)

    const auth = await requireServerAdmin(db, serverId, authUser.userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const rows = await withD1Retry(() => queries.communityBan.listServerBans(db, serverId), {
      route: "community/servers/bans:list",
    })
    const bans = rows.map((row) => ({
      userId: row.userId,
      name: row.userName ?? "Deleted user",
      discriminator: row.userDiscriminator ?? "0000",
      avatar: canonicalCommunityUserImage(row.userId, row.userImage, row.userAvatarVersion),
      avatarVersion: row.userAvatarVersion ?? 0,
      isBot: row.userIsBot === true && row.ownerHideMyBots === false,
      reason: row.reason,
      bannedBy: row.bannedBy,
      bannedByName: row.bannedByName ?? "Deleted user",
      createdAt: row.createdAt,
    }))
    return c.json({ serverId, bans }, 200)
  })
  .post("/:id/bans", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return c.json({ error: "missing server id" }, 400)
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)

    const auth = await requireServerAdmin(db, serverId, authUser.userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)
    const caller = auth.value

    const [body, bodyErr] = await parseJsonBody<{ userId?: unknown; reason?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr

    const targetUserId = typeof body.userId === "string" ? body.userId.trim() : ""
    if (!targetUserId) return c.json({ error: "userId is required" }, 400)
    if (targetUserId === caller.userId) return c.json({ error: "cannot ban yourself" }, 400)

    let reason: string | null = null
    if (body.reason !== undefined && body.reason !== null) {
      if (typeof body.reason !== "string") {
        return c.json({ error: "reason must be a string" }, 400)
      }
      const trimmed = body.reason.trim()
      if (trimmed.length > MAX_SERVER_BAN_REASON_LENGTH) {
        return c.json(
          { error: `reason must be at most ${MAX_SERVER_BAN_REASON_LENGTH} characters` },
          400,
        )
      }
      reason = trimmed.length > 0 ? trimmed : null
    }

    const targetUser = await queries.user.getUserInternal(db, targetUserId)
    if (!targetUser) return c.json({ error: "user not found" }, 404)

    const existingMember = await queries.communityMember.getMember(db, serverId, targetUserId)
    if (existingMember) {
      if (isServerOwner(existingMember.role)) {
        return c.json({ error: "cannot ban the server owner" }, 403)
      }
      if (canManageServer(existingMember.role) && !isServerOwner(caller.role)) {
        return c.json({ error: "only the owner can ban an admin" }, 403)
      }
    } else {
      const server = await queries.communityServer.getServer(db, serverId)
      if (server?.ownerId === targetUserId) {
        return c.json({ error: "cannot ban the server owner" }, 403)
      }
    }

    const targetIsBot = targetUser.isBot === true
    const hiddenBanBots = targetIsBot
      ? await queries.communityUserProfile.resolveHiddenBotIdsInServer(db, serverId, [
          { id: targetUser.id, isBot: true, ownerUserId: targetUser.ownerUserId },
        ])
      : new Set<string>()
    const botIdsToCascade = targetIsBot
      ? []
      : await queries.communityMember.listOwnerBotsInServer(db, serverId, targetUserId)

    const result = await queries.communityBan.banUserFromServer(db, {
      serverId,
      targetUserId,
      bannedBy: authUser.userId,
      reason,
      botUserIds: botIdsToCascade,
    })

    const removedUserIds = [...(result.wasMember ? [targetUserId] : []), ...botIdsToCascade]
    const updatedAt = new Date().toISOString()
    const fanoutDeps = makeFanoutDeps(c, db)
    await runBoundedTasks([
      ...(removedUserIds.length > 0
        ? [() => publishServerMemberLeaves(fanoutDeps, serverId, removedUserIds)]
        : []),
      ...(result.wasMember && !targetIsBot
        ? [
            () =>
              broadcastToUserSafe(fanoutDeps, targetUserId, {
                type: WS_EVENTS.SERVER_RAIL_CHANGED,
              }),
          ]
        : []),
      ...(result.removedBotFollows.length > 0
        ? [() => fanOutBotFollowUnfollowed(fanoutDeps, result.removedBotFollows, updatedAt)]
        : []),
    ])

    return c.json(
      {
        ban: {
          userId: result.ban.userId,
          name: targetUser.name,
          discriminator: targetUser.discriminator,
          avatar: canonicalCommunityUserImage(
            targetUser.id,
            targetUser.image,
            targetUser.avatarVersion,
          ),
          avatarVersion: targetUser.avatarVersion ?? 0,
          isBot: targetIsBot && !hiddenBanBots.has(targetUser.id),
          reason: result.ban.reason,
          bannedBy: result.ban.bannedBy,
          createdAt: result.ban.createdAt,
        },
      },
      201,
    )
  })
  .delete("/:id/bans/:userId", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    const userId = c.req.param("userId")
    if (!serverId) return c.json({ error: "missing server id" }, 400)
    if (!userId) return c.json({ error: "missing user id" }, 400)
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)

    const auth = await requireServerAdmin(db, serverId, authUser.userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const removed = await queries.communityBan.unbanUserFromServer(db, serverId, userId)
    if (!removed) return c.json({ error: "ban not found" }, 404)

    return c.body(null, 204)
  })
