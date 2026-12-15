import { canonicalCommunityUserImage, isUniqueConstraintError, ROLES, WS_EVENTS, type CommunityMemberJoin } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import {
  optionalHumanAuth,
  requireCommunityActor,
  requireHumanAuth,
} from "../middleware/auth"
import { getDb, getPrimaryDb } from "../services/db"
import { broadcastToUserSafe, fanOutToServerMembers } from "../services/fanout"
import { serverIconUrl } from "../services/list-channels"
import { avatarInitial } from "../services/misc-domain"
import { requireServerCapability } from "../services/permissions"
import type { AppEnv } from "../types"
import { makeFanoutDeps } from "./route-helpers"

const MEMBER_PREVIEW_LIMIT = 5

export const invitesRoutes = new Hono<AppEnv>()
  .get("/:token/info", optionalHumanAuth(), async (c) => {
    const token = c.req.param("token")
    if (!token) return c.json({ error: "missing token" }, 400)

    const db = getDb(c.env.DB)
    const invite = await queries.communityInvite.getInviteByToken(db, token)
    if (!invite) return c.json({ error: "invite not found or expired" }, 404)

    const now = new Date().toISOString()
    if (invite.expiresAt && invite.expiresAt <= now) {
      return c.json({ error: "invite expired" }, 410)
    }
    if (invite.maxUses !== null && (invite.uses ?? 0) >= invite.maxUses) {
      return c.json({ error: "invite has reached max uses" }, 410)
    }

    const [server, memberCount, inviterRows, members] = await Promise.all([
      queries.communityServer.getServer(db, invite.serverId),
      queries.communityMember.countMembers(db, invite.serverId),
      invite.createdBy
        ? queries.user.getUsersByIds(db, [invite.createdBy])
        : Promise.resolve([]),
      queries.communityMember.listMembers(db, invite.serverId, { limit: MEMBER_PREVIEW_LIMIT }),
    ])
    if (!server) return c.json({ error: "server not found" }, 404)

    const inviter = inviterRows[0] ?? null
    const memberPreview = members.slice(0, MEMBER_PREVIEW_LIMIT).map((m) => ({
      id: m.userId,
      avatar:
        canonicalCommunityUserImage(m.userId, m.userImage, m.userAvatarVersion)
        ?? avatarInitial(m.userName),
      avatarVersion: m.userAvatarVersion,
    }))

    return c.json(
      {
        serverId: invite.serverId,
        serverName: server.name,
        serverIcon: serverIconUrl(server),
        serverDescription: server.description ?? "",
        serverTheme: server.theme ?? null,
        memberCount,
        memberPreview,
        inviter: inviter
          ? {
              id: inviter.id,
              name: inviter.name,
              avatar:
                canonicalCommunityUserImage(inviter.id, inviter.image, inviter.avatarVersion)
                ?? avatarInitial(inviter.name),
              avatarVersion: inviter.avatarVersion,
            }
          : null,
      },
      200,
    )
  })
  .post("/:token/join", requireCommunityActor(), async (c) => {
    const token = c.req.param("token")
    if (!token) return c.json({ error: "invite token is required" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const actor = c.get("actor")!

    const invite = await queries.communityInvite.getInviteByToken(db, token)
    if (!invite) {
      return c.json({ error: "Invalid or expired invite" }, 400)
    }

    if (actor.kind === "bot") {
      if (invite.createdBy === null) {
        return c.json({ error: "Invalid or expired invite" }, 400)
      }
      if (invite.createdBy !== actor.ownerUserId) {
        return c.json(
          {
            error: "This invite was not created by your owner — refusing to join.",
            hint: "Ask your owner to send an invite link they created themselves.",
          },
          403,
        )
      }
    }

    const bannedUserId = await queries.communityBan.findBannedUserIdInServer(
      db,
      invite.serverId,
      actor.userId,
      actor.kind === "bot" ? actor.ownerUserId : undefined,
    )
    if (bannedUserId) {
      if (actor.kind === "bot" && bannedUserId === actor.ownerUserId) {
        return c.json({ error: "Your owner is banned from this server" }, 403)
      }
      if (actor.kind === "bot") {
        return c.json({ error: "This bot is banned from this server" }, 403)
      }
      return c.json({ error: "You are banned from this server" }, 403)
    }

    let result: Awaited<ReturnType<typeof queries.communityInvite.useInvite>>
    try {
      result = await queries.communityInvite.useInvite(
        db,
        token,
        actor.userId,
        actor.kind === "bot" ? { ownerUserId: actor.ownerUserId } : undefined,
      )
    } catch (err: unknown) {
      if (isUniqueConstraintError(err)) {
        return c.json({ error: "Already a member" }, 400)
      }
      throw err
    }

    if (!result) {
      return c.json({ error: "Invalid or expired invite" }, 400)
    }
    if ("alreadyMember" in result) {
      return c.json({ error: "Already a member" }, 400)
    }

    const [online, serverRow] = await Promise.all([
      actor.kind === "bot" ? queries.communityMachine.isBotOnline(db, actor.userId) : Promise.resolve(true),
      actor.kind === "bot" ? queries.communityServer.getServer(db, result.invite.serverId) : Promise.resolve(null),
    ])

    const memberEvent: CommunityMemberJoin = {
      type: WS_EVENTS.MEMBER_JOIN,
      serverId: result.invite.serverId,
      online,
      member: {
        id: result.member.id,
        userId: result.member.userId,
        name: result.member.userName,
        discriminator: result.member.discriminator,
        avatar: canonicalCommunityUserImage(
          result.member.userId,
          result.member.userImage,
          result.member.userAvatarVersion,
        ),
        avatarVersion: result.member.userAvatarVersion,
        role: result.member.role ?? ROLES.MEMBER,
        joinedAt: result.member.joinedAt,
      },
    }

    const fanoutDeps = makeFanoutDeps(c, db)
    void fanOutToServerMembers(fanoutDeps, result.invite.serverId, memberEvent)
    if (actor.kind === "bot") {
      void broadcastToUserSafe(fanoutDeps, actor.ownerUserId, memberEvent)
    }

    const server =
      actor.kind === "bot" && serverRow
        ? { id: serverRow.id, name: serverRow.name, discriminator: serverRow.discriminator }
        : undefined

    return c.json(
      {
        member: result.member,
        serverId: result.invite.serverId,
        server,
      },
      200,
    )
  })
  .delete("/:token", requireHumanAuth(), async (c) => {
    const token = c.req.param("token")
    if (!token) return c.json({ error: "invite token is required" }, 400)
    const authUser = c.get("humanAuth")!

    const db = getPrimaryDb(c.env.DB)
    const invite = await queries.communityInvite.getInviteByToken(db, token)
    if (!invite) return c.json({ error: "invite not found" }, 404)

    const auth = await requireServerCapability(
      db,
      invite.serverId,
      authUser.userId,
      "server.revoke_invite",
      { inviteCreatorId: invite.createdBy },
    )
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    await queries.communityInvite.revokeInvite(db, invite.id)
    return new Response(null, { status: 204 })
  })
