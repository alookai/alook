import {
  ALLOWED_ICON_MIME_TYPES,
  communityBotAvatarUrl,
  communityUserAvatarUrl,
  createLogger,
  isUniqueConstraintError,
  ROLES,
  WS_EVENTS,
  type CommunityMemberJoin,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { apiError } from "../middleware/api-error"
import {
  optionalHumanAuth,
  requireCommunityActor,
  requireHumanAuth,
} from "../middleware/auth"
import { projectMemberJoinMember } from "../services/actor-egress"
import { resolveAvatarMediaKey } from "../services/avatar-media"
import { getDb, getPrimaryDb } from "../services/db"
import { broadcastToUserSafe, fanOutToServerMembers } from "../services/fanout"
import { isOwnedServerIconKey } from "../services/media-cleanup"
import { avatarInitial } from "../services/misc-domain"
import { requireServerCapability } from "../services/permissions"
import { getConditionalMediaResponse } from "../services/r2-conditional-media"
import { checkRateLimit } from "../services/rate-limit"
import {
  extractRequestSecurityContext,
  isProductionMode,
  resolveRateLimitIpKey,
} from "../services/request-security"
import type { AppEnv } from "../types"
import { makeFanoutDeps } from "./route-helpers"

const inviteLog = createLogger({ service: "community/invites" })

const MEMBER_PREVIEW_LIMIT = 5
const INVITE_MEDIA_CACHE_CONTROL = "private, no-cache"
const INVITE_MEDIA_CSP = "sandbox; default-src 'none'"
const ALLOWED_INVITE_MEDIA_MIME_TYPES = new Set<string>(ALLOWED_ICON_MIME_TYPES)

type ActiveInvite = NonNullable<Awaited<ReturnType<typeof queries.communityInvite.getInviteByToken>>>

async function loadActiveInvite(
  db: ReturnType<typeof getDb>,
  token: string,
): Promise<
  | { ok: true; invite: ActiveInvite }
  | { ok: false; status: 404 | 410; code: string; error: string }
> {
  const invite = await withD1Retry(
    () => queries.communityInvite.getInviteByToken(db, token),
    { route: "community/invites:get" },
  )
  if (!invite) {
    return { ok: false, status: 404, code: "invite_not_found", error: "invite not found or expired" }
  }
  const now = new Date().toISOString()
  if (invite.expiresAt && invite.expiresAt <= now) {
    return { ok: false, status: 410, code: "invite_expired", error: "invite expired" }
  }
  if (invite.maxUses !== null && (invite.uses ?? 0) >= invite.maxUses) {
    return {
      ok: false,
      status: 410,
      code: "invite_max_uses_reached",
      error: "invite has reached max uses",
    }
  }
  return { ok: true, invite }
}

async function serveInviteMedia(
  c: Context<AppEnv>,
  token: string,
  resolveKey: (db: ReturnType<typeof getDb>, invite: ActiveInvite) => Promise<string | null>,
): Promise<Response> {
  const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
  const rate = await checkRateLimit(c.env, "community:inviteMediaIp", ipKey)
  if (!rate.allowed) {
    return apiError(c, 429, "rate_limited", "Too many requests", undefined, {
      "Retry-After": String(rate.retryAfterSec),
    })
  }

  const db = getDb(c.env.DB)
  const loaded = await loadActiveInvite(db, token)
  if (!loaded.ok) return apiError(c, loaded.status, loaded.code, loaded.error)

  const key = await resolveKey(db, loaded.invite)
  if (!key) return apiError(c, 404, "invite_media_not_found", "not found")

  const response = await getConditionalMediaResponse(c.env.COMMUNITY_MEDIA, key, c.req.raw, {
    cacheControl: INVITE_MEDIA_CACHE_CONTROL,
    defaultContentType: "",
    includeContentTypeOn304: true,
  })
  if (!response) return apiError(c, 404, "invite_media_not_found", "not found")

  const contentType =
    response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (!ALLOWED_INVITE_MEDIA_MIME_TYPES.has(contentType)) {
    await response.body?.cancel().catch(() => undefined)
    return apiError(c, 404, "invite_media_not_found", "not found")
  }

  response.headers.set("Content-Type", contentType)
  response.headers.set("X-Content-Type-Options", "nosniff")
  response.headers.set("Content-Security-Policy", INVITE_MEDIA_CSP)
  return response
}

function inviteServerIconUrl(token: string, icon: string | null): string | null {
  if (!icon) return null
  return `/api/community/invites/${encodeURIComponent(token)}/icon?v=${encodeURIComponent(icon)}`
}

function inviteAvatarUrl(
  token: string,
  userId: string,
  image: string | null,
  avatarVersion: number,
  fallbackName: string,
): string {
  if (!image) return avatarInitial(fallbackName)
  if (image === communityUserAvatarUrl(userId) || image === communityBotAvatarUrl(userId)) {
    const base = `/api/community/invites/${encodeURIComponent(token)}/avatars/${encodeURIComponent(userId)}`
    return avatarVersion > 0 ? `${base}?v=${avatarVersion}` : base
  }
  return image
}

export const invitesRoutes = new Hono<AppEnv>()
  .get("/:token/info", optionalHumanAuth(), async (c) => {
    const token = c.req.param("token")
    if (!token) return apiError(c, 400, "invite_token_required", "missing token")

    const db = getDb(c.env.DB)
    const loaded = await loadActiveInvite(db, token)
    if (!loaded.ok) return apiError(c, loaded.status, loaded.code, loaded.error)
    const { invite } = loaded

    const [server, memberCount, inviterRows, members] = await Promise.all([
      queries.communityServer.getServer(db, invite.serverId),
      queries.communityMember.countMembers(db, invite.serverId),
      invite.createdBy
        ? queries.user.getUsersByIds(db, [invite.createdBy])
        : Promise.resolve([]),
      queries.communityMember.listMembers(db, invite.serverId, { limit: MEMBER_PREVIEW_LIMIT }),
    ])
    if (!server) return apiError(c, 404, "server_not_found", "server not found")

    const inviter = inviterRows[0] ?? null
    const memberPreview = members.slice(0, MEMBER_PREVIEW_LIMIT).map((m) => ({
      id: m.userId,
      avatar: inviteAvatarUrl(token, m.userId, m.userImage, m.userAvatarVersion, m.userName),
      avatarVersion: m.userAvatarVersion,
    }))

    return c.json(
      {
        serverId: invite.serverId,
        serverName: server.name,
        serverIcon: inviteServerIconUrl(token, server.icon),
        serverDescription: server.description ?? "",
        serverTheme: server.theme ?? null,
        memberCount,
        memberPreview,
        inviter: inviter
          ? {
              id: inviter.id,
              name: inviter.name,
              avatar: inviteAvatarUrl(
                token,
                inviter.id,
                inviter.image,
                inviter.avatarVersion,
                inviter.name,
              ),
              avatarVersion: inviter.avatarVersion,
            }
          : null,
      },
      200,
    )
  })
  .get("/:token/icon", (c) =>
    serveInviteMedia(c, c.req.param("token"), async (db, invite) => {
      const server = await withD1Retry(
        () => queries.communityServer.getServer(db, invite.serverId),
        { route: "community/invites/icon:get" },
      )
      return server?.icon && isOwnedServerIconKey(server.icon, server.id) ? server.icon : null
    }),
  )
  .get("/:token/avatars/:userId", (c) => {
    const userId = c.req.param("userId")
    return serveInviteMedia(c, c.req.param("token"), async (db, invite) => {
      if (invite.createdBy !== userId) {
        const members = await withD1Retry(
          () => queries.communityMember.listMembers(db, invite.serverId, { limit: MEMBER_PREVIEW_LIMIT }),
          { route: "community/invites/avatar:members" },
        )
        const member = members.slice(0, MEMBER_PREVIEW_LIMIT).find((m) => m.userId === userId)
        if (!member) return null
      }

      const state = await withD1Retry(
        () => queries.user.getLiveUserAvatarState(db, userId),
        { route: "community/invites/avatar:user" },
      )
      if (!state) return null
      const isValidImage =
        state.image === communityUserAvatarUrl(userId)
        || (state.isBot && state.image === communityBotAvatarUrl(userId))
      if (!isValidImage) return null

      const resolved = resolveAvatarMediaKey(
        { kind: state.isBot ? "bot" : "human", id: userId },
        state,
      )
      return resolved.kind === "invalid" ? null : resolved.key
    })
  })
  .post("/:token/join", requireCommunityActor(), async (c) => {
    const token = c.req.param("token")
    if (!token) return apiError(c, 400, "invite_token_required", "invite token is required")

    const db = getPrimaryDb(c.env.DB)
    const actor = c.get("actor")!

    const secCtx = await extractRequestSecurityContext(c.req.raw, isProductionMode(c.env))
    const [userRate, ipRate] = await Promise.all([
      checkRateLimit(c.env, "community:inviteJoinUser", actor.userId),
      checkRateLimit(c.env, "community:inviteJoinIp", secCtx.ipHash),
    ])
    if (!userRate.allowed || !ipRate.allowed) {
      const retryAfterSec = Math.max(
        !userRate.allowed ? userRate.retryAfterSec : 0,
        !ipRate.allowed ? ipRate.retryAfterSec : 0,
      )
      inviteLog.warn("community_rate_limited", {
        action: "invite_join",
        reason: !userRate.allowed ? "user" : "ip",
        userId: actor.userId,
        retryAfterSec,
        ...secCtx,
      })
      return apiError(
        c,
        429,
        "invite_join_rate_limited",
        "Too many invite join attempts. Please try again later.",
        undefined,
        { "Retry-After": String(retryAfterSec) },
      )
    }

    const invite = await queries.communityInvite.getInviteByToken(db, token)
    if (!invite) {
      return apiError(c, 400, "invite_invalid_or_expired", "Invalid or expired invite")
    }

    if (actor.kind === "bot") {
      if (invite.createdBy === null) {
        return apiError(c, 400, "invite_invalid_or_expired", "Invalid or expired invite")
      }
      if (invite.createdBy !== actor.ownerUserId) {
        return c.json(
          {
            error: "This invite was not created by your owner — refusing to join.",
            code: "invite_not_created_by_owner",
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
        return apiError(c, 403, "owner_server_banned", "Your owner is banned from this server")
      }
      if (actor.kind === "bot") {
        return apiError(c, 403, "bot_server_banned", "This bot is banned from this server")
      }
      return apiError(c, 403, "server_banned", "You are banned from this server")
    }

    if (actor.kind === "bot") {
      const ownerMember = await queries.communityMember.getMember(
        db,
        invite.serverId,
        actor.ownerUserId,
      )
      if (!ownerMember) {
        return apiError(
          c,
          403,
          "owner_not_server_member",
          "Your owner must be a member of this server before you can join.",
        )
      }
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
        return apiError(c, 400, "invite_already_member", "Already a member")
      }
      throw err
    }

    if (!result) {
      return apiError(c, 400, "invite_invalid_or_expired", "Invalid or expired invite")
    }
    if ("alreadyMember" in result) {
      return apiError(c, 400, "invite_already_member", "Already a member")
    }

    const [online, serverRow] = await Promise.all([
      actor.kind === "bot" ? queries.communityMachine.isBotOnline(db, actor.userId) : Promise.resolve(true),
      actor.kind === "bot" ? queries.communityServer.getServer(db, result.invite.serverId) : Promise.resolve(null),
    ])

    const memberEvent: CommunityMemberJoin = {
      type: WS_EVENTS.MEMBER_JOIN,
      serverId: result.invite.serverId,
      online,
      member: projectMemberJoinMember({
        id: result.member.id,
        userId: result.member.userId,
        name: result.member.userName,
        discriminator: result.member.discriminator,
        image: result.member.userImage,
        avatarVersion: result.member.userAvatarVersion,
        role: result.member.role ?? ROLES.MEMBER,
        joinedAt: result.member.joinedAt,
        isBot: actor.kind === "bot",
        ownerHideMyBots: result.member.hideMyBots,
      }),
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
    if (!token) return apiError(c, 400, "invite_token_required", "invite token is required")
    const authUser = c.get("humanAuth")!

    const db = getPrimaryDb(c.env.DB)
    const invite = await queries.communityInvite.getInviteByToken(db, token)
    if (!invite) return apiError(c, 404, "invite_not_found", "invite not found")

    const auth = await requireServerCapability(
      db,
      invite.serverId,
      authUser.userId,
      "server.revoke_invite",
      { inviteCreatorId: invite.createdBy },
    )
    if (!auth.ok) {
      return apiError(c, auth.status, auth.status === 404 ? "server_not_found" : "forbidden", auth.error)
    }

    await queries.communityInvite.revokeInvite(db, invite.id)
    return new Response(null, { status: 204 })
  })
