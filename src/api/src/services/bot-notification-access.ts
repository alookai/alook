import { normalizeChannelBotDefaultPermission, normalizeChannelPostingPolicy, NOTIFICATION_LEVEL_VALUES, resolveChannelPermission, visibilityIsDmParticipant, visibilityIsGroupMember } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import type { ApiPermissionResult } from "./permissions"

type DmAccess = {
  id: string
  lastMessageAt: string | null
  createdAt: string
  otherUserId: string
}

export type ApiBotMessageSurfaceAccess =
  | {
      surface: "dm"
      dm: DmAccess
      channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>>
    }
  | {
      surface: "group_dm"
      channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>>
    }
  | {
      surface: "channel"
      channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannelForMember>>>
    }

const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value })
const err = (status: 401 | 403 | 404, error: string) => ({ ok: false as const, status, error })

function canUseSurfaceAccessContext(db: Database): boolean {
  return (
    typeof queries.communityChannel.getMessageSurfaceAccessContext === "function"
    && typeof (db as unknown as { select?: unknown })?.select === "function"
  )
}

export async function requireBotMessageSurfaceAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<ApiPermissionResult<ApiBotMessageSurfaceAccess>> {
  if (canUseSurfaceAccessContext(db)) {
    const ctx = await withD1Retry(
      () =>
        queries.communityChannel.getMessageSurfaceAccessContext(db, channelId, userId, {
          includeCommunicationChecks: false,
        }),
      { route: "community/bots/permissions:message-surface" },
    )
    if (!ctx) return err(404, "not found")
    const { channel } = ctx

    if (visibilityIsDmParticipant(channel.type)) {
      if (!ctx.hasAnchorAccess || !ctx.dmOtherUserId) return err(404, "not found")
      if (ctx.dmBlocked) return err(403, "blocked")
      return ok({
        surface: "dm",
        dm: {
          id: channel.id,
          lastMessageAt: channel.lastMessageAt,
          createdAt: channel.createdAt,
          otherUserId: ctx.dmOtherUserId,
        },
        channel,
      })
    }

    if (visibilityIsGroupMember(channel.type)) {
      if (!ctx.hasAnchorAccess) return err(404, "not found")
      return ok({ surface: "group_dm", channel })
    }

    const isGroupDmSideThread =
      !channel.serverId && channel.type === "thread" && Boolean(channel.parentChannelId)
    const anchorExists = channel.parentChannelId ? ctx.parentExists : true
    const anchorServerId = channel.parentChannelId ? ctx.parentServerId : channel.serverId
    const anchorCreatorId = channel.parentChannelId ? ctx.parentCreatorId : channel.creatorId
    const hasServerMembership =
      ctx.serverMemberId !== undefined
        ? ctx.serverMemberId !== null
        : ctx.serverMemberRole !== null
    const serverMemberOk = channel.serverId === null || hasServerMembership
    const anchorReadable =
      anchorExists
      && (
        (anchorServerId !== null && !ctx.anchorCategoryPrivate)
        || anchorCreatorId === userId
        || ctx.hasAnchorAccess
      )
    const canRead = serverMemberOk && anchorReadable

    if (isGroupDmSideThread) {
      if (!canRead) return err(404, "not found")
      return ok({ surface: "channel", channel })
    }

    if (!canRead) return err(403, "forbidden")

    if (channel.serverId && hasServerMembership) {
      const rawPolicy =
        channel.parentChannelId && ctx.parentExists
          ? ctx.parentPostingPolicy
          : channel.postingPolicy
      const rawBotDefault =
        channel.parentChannelId && ctx.parentExists
          ? ctx.parentBotDefaultPermission
          : channel.botDefaultPermission
      const effectivePostingPolicy = normalizeChannelPostingPolicy(rawPolicy)
      const effectiveBotDefault = normalizeChannelBotDefaultPermission(rawBotDefault)
      const effectiveOverride = ctx.permissionOverride ?? (ctx.isAllowedPoster ? "poster" : null)
      const normalizedRole = ctx.serverMemberRole ?? "member"
      const resolvedPermission = resolveChannelPermission(
        { postingPolicy: effectivePostingPolicy, botDefaultPermission: effectiveBotDefault },
        { userId, role: normalizedRole, isBot: ctx.isBot },
        effectiveOverride,
      )
      if (resolvedPermission === "none") return err(404, "not found")
    }

    return ok({ surface: "channel", channel })
  }

  const channel = await withD1Retry(() => queries.communityChannel.getChannel(db, channelId), {
    route: "community/bots/permissions:channel",
  })
  if (!channel) return err(404, "not found")

  if (visibilityIsDmParticipant(channel.type)) {
    const [dm, peer] = await Promise.all([
      withD1Retry(() => queries.communityDm.getDM(db, channelId), {
        route: "community/bots/permissions:dm",
      }),
      withD1Retry(() => queries.communityDm.getDMPeer(db, channelId, userId), {
        route: "community/bots/permissions:dm-peer",
      }),
    ])
    if (!dm || !peer) return err(404, "not found")
    const blocked = await withD1Retry(
      () => queries.communityFriendship.isBlocked(db, userId, peer.otherUserId),
      { route: "community/bots/permissions:dm-blocked" },
    )
    if (blocked) return err(403, "blocked")
    return ok({
      surface: "dm",
      dm: {
        id: dm.id,
        lastMessageAt: dm.lastMessageAt,
        createdAt: dm.createdAt,
        otherUserId: peer.otherUserId,
      },
      channel,
    })
  }

  if (visibilityIsGroupMember(channel.type)) {
    const isMember = await withD1Retry(
      () => queries.communityChannel.isChannelMember(db, channelId, userId, "access"),
      { route: "community/bots/permissions:group-dm-member" },
    )
    if (!isMember) return err(404, "not found")
    return ok({ surface: "group_dm", channel })
  }

  const memberChannel = await withD1Retry(
    () => queries.communityChannel.getChannelForMember(db, channelId, userId),
    { route: "community/bots/permissions:channel-member" },
  )
  if (!channel.serverId && channel.type === "thread" && channel.parentChannelId) {
    if (!memberChannel) return err(404, "not found")
    return ok({ surface: "channel", channel: memberChannel })
  }
  if (!memberChannel) return err(403, "forbidden")
  return ok({ surface: "channel", channel: memberChannel })
}

export async function parseBotNotificationLevelBody(
  req: Request,
): Promise<[string, null] | [null, Response]> {
  let body: { level?: string }
  try {
    body = (await req.json()) as { level?: string }
  } catch {
    return [null, Response.json({ error: "invalid request body" }, { status: 400 })]
  }
  if (!body.level || !(NOTIFICATION_LEVEL_VALUES as readonly string[]).includes(body.level)) {
    return [
      null,
      Response.json(
        { error: `level must be one of: ${NOTIFICATION_LEVEL_VALUES.join(", ")}` },
        { status: 400 },
      ),
    ]
  }
  return [body.level, null]
}
