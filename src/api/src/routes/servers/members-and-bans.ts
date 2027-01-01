import { ASSIGNABLE_ROLES, canManageServer, DEFAULT_MEMBERS_PAGE_SIZE, isAssignableRole, isServerOwner, MAX_MEMBERS_PAGE_SIZE, MAX_SERVER_BAN_REASON_LENGTH, parseCommunityServerMembersRead, parseNameAndTag, WS_EVENTS } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { apiError } from "../../middleware/api-error"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { getActorEgress, projectServerCliMembers } from "../../services/actor-egress"
import { getDb, getPrimaryDb } from "../../services/db"
import {
  fanoutServerMemberRemoval,
  fanOutToServerMembers,
} from "../../services/fanout"
import {
  buildMemberPaginatedResponse,
  encodeMemberSearchCursor,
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
import { fetchOnlineUserIds } from "../../services/presence"
import { addOwnedBotToServer } from "../../services/server-domain"
import type { AppEnv } from "../../types"
import {
  makeFanoutDeps,
  parseJsonBody,
  rejectBotResponse,
  resolveServerAdminPrimary,
  resolveServerMemberRead,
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

async function respondWithMemberSearch(
  c: Context<AppEnv>,
  db: Database,
  opts: {
    serverId: string
    viewerId: string
    q: string
    limit: number
    cursor: { name: string; id: string } | undefined
    excludeFilter: {
      excludeChannel?: {
        channelId: string
        relation: "access" | "notify"
        excludeUserId?: string | null
      }
      privateAccessChannel: { channelId: string; creatorId: string | null } | null
    }
    route: string
  },
) {
  const { serverId, viewerId, q, limit, cursor, excludeFilter, route } = opts

  const page = await withD1Retry(
    () =>
      queries.communityMember.searchMembers(db, serverId, q, {
        limit,
        cursor,
        ...(excludeFilter.excludeChannel ? { excludeChannel: excludeFilter.excludeChannel } : {}),
      }),
    { route },
  )
  const egress = getActorEgress(c, db, viewerId)
  const members = await annotateRestrictedPrivateChannelMembers(db, {
    serverId,
    privateAccessChannel: excludeFilter.privateAccessChannel,
    members: page.members.map((r) => egress.projectServerMember(r, { botGating: true })),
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
        viewerId,
        serverId,
        members,
        limit,
        hasMore: page.hasMore,
        cursor: nextCursor,
      },
      serverId,
      viewerId,
      true,
    ),
    200,
  )
}

export const serverMembersAndBansRoutes = new Hono<AppEnv>()
  .get("/:id/members/search", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveServerMemberRead(c)
    if (err) return err
    const { serverId, userId, db } = ctx

    const url = new URL(c.req.url)
    const q = url.searchParams.get("q")?.trim() ?? ""
    if (q.length < 1) return apiError(c, 400, "invalid_request", "q required")

    const limit = parseBoundedInt(
      url.searchParams.get("limit"),
      MAX_MEMBERS_PAGE_SIZE,
      MAX_MEMBERS_PAGE_SIZE,
    )
    const cursor = parseMemberSearchCursor(url.searchParams.get("cursor"), { serverId, query: q })
    if (cursor === null) return apiError(c, 400, "invalid_cursor", "invalid cursor")

    const excludeFilter = await resolveExcludeChannelFilter(db, serverId, userId, url)
    if (!excludeFilter.ok) return c.json({ error: excludeFilter.error }, excludeFilter.status)

    return respondWithMemberSearch(c, db, {
      serverId,
      viewerId: userId,
      q,
      limit,
      cursor,
      excludeFilter,
      route: "community/servers/members:search",
    })
  })
  .get("/:id/members", requireCommunityActor(), async (c) => {
    const db = getDb(c.env.DB)
    const actor = c.get("actor")!
    const url = new URL(c.req.url)

    if (isAgentActor(actor)) {
      const serverRef = url.searchParams.get("server")
      if (!serverRef) return apiError(c, 400, "invalid_request", "missing server query param")
      if (!parseNameAndTag(serverRef)) {
        return apiError(c, 400, "invalid_server_handle", "invalid server handle, expected name#0042")
      }
      const servers = await withD1Retry(
        () => queries.communityServer.resolveServerByNameForMember(db, actor.userId, serverRef),
        { route: "community/servers/members:bot-resolve" },
      )
      if (servers.length === 0) {
        return apiError(c, 404, "server_not_found", `server not found: ${serverRef}`)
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
      const members = projectServerCliMembers(page.members, onlineSet)
      const cursorOut = page.cursor ? `${page.cursor.joinedAt}|${page.cursor.id}` : undefined
      return c.json({ members, hasMore: page.hasMore, cursor: cursorOut }, 200)
    }

    const serverId = c.req.param("id")
    if (!serverId) return apiError(c, 400, "invalid_request", "missing server id")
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
      if (searchCursor === null) return apiError(c, 400, "invalid_cursor", "invalid cursor")
      return respondWithMemberSearch(c, db, {
        serverId,
        viewerId: actor.userId,
        q,
        limit,
        cursor: searchCursor,
        excludeFilter,
        route: "community/servers/members:list-search",
      })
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
    const egress = getActorEgress(c, db, actor.userId)
    const members = await annotateRestrictedPrivateChannelMembers(db, {
      serverId,
      privateAccessChannel: excludeFilter.privateAccessChannel,
      members: envelope.members.map((r) => egress.projectServerMember(r, { botGating: true })),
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
    if (!serverId) return apiError(c, 400, "invalid_request", "missing server id")

    const [body, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    if (!body || typeof body !== "object") {
      return apiError(c, 400, "invalid_request", "invalid request body")
    }

    const rawUserId = (body as { userId?: unknown }).userId
    const targetUserId = typeof rawUserId === "string" ? rawUserId.trim() : ""
    if (!targetUserId) return apiError(c, 400, "invalid_request", "userId is required")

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
    const memberId = c.req.param("memberId")
    if (c.req.param("id") && !memberId) {
      return apiError(c, 400, "invalid_request", "missing member id")
    }
    const [ctx, err] = await resolveServerAdminPrimary(c)
    if (err) return err
    const { serverId, userId: callerUserId, db, member: caller } = ctx

    const [body, bodyErr] = await parseJsonBody<{ role?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr

    if (!isAssignableRole(body.role)) {
      return apiError(
        c,
        400,
        "invalid_member_role",
        `role must be one of: ${ASSIGNABLE_ROLES.join(", ")}`,
      )
    }
    if (memberId === caller.id) {
      return apiError(c, 400, "cannot_change_own_role", "cannot change your own role")
    }

    const target = await queries.communityMember.getMemberById(db, memberId, { serverId })
    if (!target) return apiError(c, 404, "member_not_found", "member not found")

    if (isServerOwner(target.role)) {
      return apiError(c, 403, "cannot_change_owner_role", "cannot change the owner's role")
    }
    if (canManageServer(target.role) && !isServerOwner(caller.role)) {
      return apiError(
        c,
        403,
        "owner_only_change_admin_role",
        "only the owner can change an admin's role",
      )
    }
    if (body.role === "admin") {
      const targetUser = await queries.user.getUserInternal(db, target.userId)
      if (targetUser?.isBot) {
        const isHidden = await getActorEgress(c, db, callerUserId).isBotHidden(
          { kind: "server", serverId, viewerId: callerUserId },
          { id: targetUser.id, isBot: true, ownerUserId: targetUser.ownerUserId },
        )
        return apiError(
          c,
          400,
          isHidden ? "cannot_promote_ineligible_member" : "cannot_promote_bot_to_admin",
          isHidden ? "cannot promote this member to admin" : "cannot promote a bot to admin",
        )
      }
    }

    const updated = await queries.communityMember.updateRole(db, memberId, body.role)
    if (!updated) return apiError(c, 404, "member_not_found", "member not found")

    void fanOutToServerMembers(makeFanoutDeps(c, db), serverId, {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId,
      memberId,
      userId: target.userId,
      changes: { role: body.role },
    })

    return c.json(updated, 200)
  })
  .delete("/:id/members/:memberId", requireHumanAuth(), async (c) => {
    const memberId = c.req.param("memberId")
    if (c.req.param("id") && !memberId) {
      return apiError(c, 400, "invalid_request", "missing member id")
    }
    const [ctx, err] = await resolveServerAdminPrimary(c)
    if (err) return err
    const { serverId, db, member: caller } = ctx

    if (memberId === caller.id) {
      return apiError(c, 400, "cannot_kick_self", "cannot kick yourself, use leave instead")
    }

    const target = await queries.communityMember.getMemberById(db, memberId, { serverId })
    if (!target) return apiError(c, 404, "member_not_found", "member not found")

    if (isServerOwner(target.role)) {
      return apiError(c, 403, "cannot_kick_owner", "cannot kick the server owner")
    }
    if (canManageServer(target.role) && !isServerOwner(caller.role)) {
      return apiError(c, 403, "owner_only_remove_admin", "only the owner can remove an admin")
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
    if (!removed) return apiError(c, 404, "member_not_found", "member not found")

    await fanoutServerMemberRemoval(makeFanoutDeps(c, db), {
      serverId,
      removedUserIds: [target.userId, ...botIdsToCascade],
      railChangedUserId: targetIsBot ? undefined : target.userId,
      removedBotFollows: removed.removedBotFollows ?? [],
      removedMarks: removed.removedMarks ?? [],
    })

    return c.body(null, 204)
  })
  .get("/:id/bans", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return apiError(c, 400, "invalid_request", "missing server id")
    const userId = c.get("humanAuth")!.userId
    const db = getDb(c.env.DB)

    const auth = await requireServerAdmin(db, serverId, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const rows = await withD1Retry(() => queries.communityBan.listServerBans(db, serverId), {
      route: "community/servers/bans:list",
    })
    const egress = getActorEgress(c, db, userId)
    const bans = rows.map((row) =>
      egress.projectServerBan({
        userId: row.userId,
        name: row.userName,
        discriminator: row.userDiscriminator,
        image: row.userImage,
        avatarVersion: row.userAvatarVersion,
        userIsBot: row.userIsBot,
        ownerHideMyBots: row.ownerHideMyBots,
        reason: row.reason,
        bannedBy: row.bannedBy,
        bannedByName: row.bannedByName,
        createdAt: row.createdAt,
      }),
    )
    return c.json({ serverId, bans }, 200)
  })
  .post("/:id/bans", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveServerAdminPrimary(c)
    if (err) return err
    const { serverId, userId: callerUserId, db, member: caller } = ctx

    const [body, bodyErr] = await parseJsonBody<{ userId?: unknown; reason?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr

    const targetUserId = typeof body.userId === "string" ? body.userId.trim() : ""
    if (!targetUserId) return apiError(c, 400, "invalid_request", "userId is required")
    if (targetUserId === caller.userId) {
      return apiError(c, 400, "cannot_ban_self", "cannot ban yourself")
    }

    let reason: string | null = null
    if (body.reason !== undefined && body.reason !== null) {
      if (typeof body.reason !== "string") {
        return apiError(c, 400, "invalid_ban_reason", "reason must be a string")
      }
      const trimmed = body.reason.trim()
      if (trimmed.length > MAX_SERVER_BAN_REASON_LENGTH) {
        return apiError(
          c,
          400,
          "ban_reason_too_long",
          `reason must be at most ${MAX_SERVER_BAN_REASON_LENGTH} characters`,
          { max: MAX_SERVER_BAN_REASON_LENGTH },
        )
      }
      reason = trimmed.length > 0 ? trimmed : null
    }

    const targetUser = await queries.user.getUserInternal(db, targetUserId)
    if (!targetUser) return apiError(c, 404, "user_not_found", "user not found")

    const existingMember = await queries.communityMember.getMember(db, serverId, targetUserId)
    if (existingMember) {
      if (isServerOwner(existingMember.role)) {
        return apiError(c, 403, "cannot_ban_owner", "cannot ban the server owner")
      }
      if (canManageServer(existingMember.role) && !isServerOwner(caller.role)) {
        return apiError(c, 403, "owner_only_ban_admin", "only the owner can ban an admin")
      }
    } else {
      const server = await queries.communityServer.getServer(db, serverId)
      if (server?.ownerId === targetUserId) {
        return apiError(c, 403, "cannot_ban_owner", "cannot ban the server owner")
      }
    }

    const targetIsBot = targetUser.isBot === true
    const egress = getActorEgress(c, db, callerUserId)
    const targetBotHidden = targetIsBot
      ? await egress.isBotHidden(
          { kind: "server", serverId, viewerId: callerUserId },
          { id: targetUser.id, isBot: true, ownerUserId: targetUser.ownerUserId },
        )
      : false
    const botIdsToCascade = targetIsBot
      ? []
      : await queries.communityMember.listOwnerBotsInServer(db, serverId, targetUserId)

    const result = await queries.communityBan.banUserFromServer(db, {
      serverId,
      targetUserId,
      bannedBy: callerUserId,
      reason,
      botUserIds: botIdsToCascade,
    })

    await fanoutServerMemberRemoval(makeFanoutDeps(c, db), {
      serverId,
      removedUserIds: [...(result.wasMember ? [targetUserId] : []), ...botIdsToCascade],
      railChangedUserId: result.wasMember && !targetIsBot ? targetUserId : undefined,
      removedBotFollows: result.removedBotFollows,
      removedMarks: result.removedMarks ?? [],
    })

    return c.json(
      {
        ban: egress.projectServerBan(
          {
            userId: result.ban.userId,
            name: targetUser.name,
            discriminator: targetUser.discriminator,
            image: targetUser.image,
            avatarVersion: targetUser.avatarVersion,
            isBot: targetIsBot,
            reason: result.ban.reason,
            bannedBy: result.ban.bannedBy,
            createdAt: result.ban.createdAt,
          },
          { hiddenOverride: targetBotHidden },
        ),
      },
      201,
    )
  })
  .delete("/:id/bans/:userId", requireHumanAuth(), async (c) => {
    const userId = c.req.param("userId")
    if (c.req.param("id") && !userId) {
      return apiError(c, 400, "invalid_request", "missing user id")
    }
    const [ctx, err] = await resolveServerAdminPrimary(c)
    if (err) return err
    const { serverId, db } = ctx

    const removed = await queries.communityBan.unbanUserFromServer(db, serverId, userId)
    if (!removed) return apiError(c, 404, "ban_not_found", "ban not found")

    return c.body(null, 204)
  })
