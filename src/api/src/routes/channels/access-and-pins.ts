import { canManageServer, CommunityResourceWsEventSchema, evaluateChannelCapability, isChannelPermission, isGroupDm, isHiddenServerBotRow, isThread, isUniqueConstraintError, normalizeChannelPostingPolicy, resolveChannelPermission, WS_EVENTS } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireHumanAuth } from "../../middleware/auth"
import { getActorEgress } from "../../services/actor-egress"
import { apiErrorResponse } from "../../services/api-error"
import {
  readCommunityResourceBundle,
  type ApiPrefetchedBundleChannel,
} from "../../services/attention-resources"
import { requirePinnableSurface } from "../../services/channel-write-guard"
import { getDb, getPrimaryDb } from "../../services/db"
import {
  fanOutDroppedBotState,
  fanOutToChannel,
  fanOutToServerMembers,
  fanOutToUsers,
} from "../../services/fanout"
import {
  requireChannelAccess,
  requireMessageSurfaceAccess,
} from "../../services/permissions"
import type { AppEnv } from "../../types"
import {
  buildPrefetchedBundleMessages,
  makeFanoutDeps,
  parseJsonBody,
  resolveChannelAccessPrimary,
  resolveChannelAccessRead,
} from "../route-helpers"

async function resolveTopLevelPolicyManagerPrimary(
  c: Context<AppEnv>,
  unsupportedLabel: "permissions" | "posters",
) {
  const [ctx, err] = await resolveChannelAccessPrimary(c)
  if (err) return [null, err] as const
  const { channelId, userId, db, access } = ctx
  const channel = access.channel
  if (!channel.serverId || channel.parentChannelId || isGroupDm(channel.type) || isThread(channel.type)) {
    return [
      null,
      apiErrorResponse(
        400,
        "top_level_server_channel_only",
        `${unsupportedLabel} are only supported on top-level server channels`,
      ),
    ] as const
  }
  const canManage = evaluateChannelCapability(
    { userId, role: access.member.role },
    "channel.manage_posting_policy",
    {
      isPrivate: access.isPrivate,
      isCreator: access.isCreator,
      isChannelMember: true,
      postingPolicy: channel.postingPolicy,
    },
  )
  if (!canManage) {
    return [
      null,
      apiErrorResponse(403, "admin_permission_required", "admin permission required"),
    ] as const
  }
  return [
    {
      channelId,
      userId,
      db,
      access,
      channel: channel as typeof channel & { serverId: string },
    },
    null,
  ] as const
}

async function requirePinnableChannelAdmin(c: Context<AppEnv>, db: Database, channelId: string, userId: string) {
  const [channel, access] = await Promise.all([
    queries.communityChannel.getChannel(db, channelId),
    requireChannelAccess(db, channelId, userId),
  ])
  if (!channel || !["text", "forum", "thread", "dm", "group_dm"].includes(channel.type ?? "")) {
    return {
      ok: false as const,
      response: apiError(c, 404, "channel_not_found", "channel not found"),
    }
  }
  if (!access.ok) return { ok: false as const, response: c.json({ error: access.error }, access.status) }
  const pinnable = requirePinnableSurface(channel.type)
  if (!pinnable.ok) return { ok: false as const, response: c.json({ error: pinnable.error }, pinnable.status) }
  if (!canManageServer(access.value.member.role)) {
    return {
      ok: false as const,
      response: apiError(c, 403, "admin_permission_required", "admin permission required"),
    }
  }
  return { ok: true as const, channel, access: access.value }
}

type ScopedFanoutEvent = Parameters<typeof fanOutToChannel>[2]

async function fanOutScopedChannelEvents(
  fanoutDeps: ReturnType<typeof makeFanoutDeps>,
  scope: { isPrivate: boolean; channelId: string; serverId: string },
  items: ReadonlyArray<{ event: ScopedFanoutEvent; extraTargetUserId?: string }>,
) {
  for (const { event, extraTargetUserId } of items) {
    if (scope.isPrivate) {
      await fanOutToChannel(fanoutDeps, scope.channelId, event)
      if (extraTargetUserId) await fanOutToUsers(fanoutDeps, [extraTargetUserId], event)
    } else {
      await fanOutToServerMembers(fanoutDeps, scope.serverId, event)
    }
  }
}

async function resolveMemberDefaultPermissionAfterClear(
  db: Database,
  channel: { serverId: string; postingPolicy: string | null; botDefaultPermission: string | null },
  targetUserId: string,
) {
  const [targetMember] = await queries.communityMember.getMembersByUserIds(db, channel.serverId, [targetUserId])
  const targetIsBot = Boolean(targetMember?.userIsBot)
  const hideImplicitDefault = targetIsBot && isHiddenServerBotRow(targetMember!)
  const actualEffectiveIsBot = targetIsBot && targetMember?.ownerHideMyBots !== true
  const viewerEffectiveIsBot = targetIsBot && !hideImplicitDefault
  const policy = { postingPolicy: channel.postingPolicy, botDefaultPermission: channel.botDefaultPermission }
  const actualResultingPermission = targetMember
    ? resolveChannelPermission(
        policy,
        { userId: targetUserId, role: targetMember.role, isBot: targetIsBot, applyBotDefault: actualEffectiveIsBot },
        null,
      )
    : "none"
  const viewerResultingPermission = targetMember
    ? resolveChannelPermission(
        policy,
        { userId: targetUserId, role: targetMember.role, isBot: targetIsBot, applyBotDefault: viewerEffectiveIsBot },
        null,
      )
    : "none"
  return {
    hideImplicitDefault,
    actualEffectiveIsBot,
    actualResultingPermission,
    viewerResultingPermission,
  }
}

async function validateTargetMemberForGrant(
  c: Context<AppEnv>,
  db: Database,
  channel: { id: string; serverId: string; creatorId: string | null },
  isPrivate: boolean,
  targetUserId: string,
  adminError: string,
) {
  const [targetMember] = await queries.communityMember.getMembersByUserIds(db, channel.serverId, [targetUserId])
  if (!targetMember) {
    return {
      ok: false as const,
      response: apiError(c, 404, "not_server_member", "user is not a member of this server"),
    }
  }
  const targetIsBot = Boolean(targetMember.userIsBot)
  const targetIsVisibleBot = targetIsBot && !isHiddenServerBotRow(targetMember)
  if (!targetIsVisibleBot && canManageServer(targetMember.role)) {
    return {
      ok: false as const,
      response: apiError(c, 400, "admin_already_has_write", adminError),
    }
  }
  if (isPrivate) {
    const hasAccess =
      channel.creatorId === targetUserId
      || (await queries.communityChannel.isChannelMember(db, channel.id, targetUserId, "access"))
    if (!hasAccess) {
      return {
        ok: false as const,
        response: apiError(
          c,
          400,
          "user_lacks_private_channel_access",
          "user does not have access to this private channel",
        ),
      }
    }
  }
  return { ok: true as const, targetIsBot, targetIsVisibleBot }
}

async function handleDeletePermissionOrPoster(
  c: Context<AppEnv>,
  mode: "permissions" | "posters",
) {
  const targetUserId = c.req.param("userId")
  const [guard, guardErr] = await resolveTopLevelPolicyManagerPrimary(c, mode)
  if (guardErr) return guardErr
  if (!targetUserId) return apiError(c, 400, "invalid_request", "missing user id")
  const { db, access, channel } = guard
  const fanoutDeps = makeFanoutDeps(c, db)

  const {
    hideImplicitDefault,
    actualEffectiveIsBot,
    actualResultingPermission,
    viewerResultingPermission,
  } = await resolveMemberDefaultPermissionAfterClear(db, channel, targetUserId)

  const cleared = await queries.communityChannel.clearChannelPermissionOverride(db, {
    channelId: channel.id,
    userId: targetUserId,
    targetIsBot: actualEffectiveIsBot,
    resultingPermission: actualResultingPermission,
    ...(mode === "posters" ? { onlyRelation: "poster" as const } : {}),
  })
  if (!cleared.removed) {
    return apiError(
      c,
      404,
      mode === "posters" ? "poster_grant_not_found" : "permission_override_not_found",
      mode === "posters" ? "poster grant not found" : "permission override not found",
    )
  }

  const permEvent = CommunityResourceWsEventSchema.parse({
    type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
    serverId: channel.serverId,
    channelId: channel.id,
    userId: targetUserId,
    permission:
      mode === "permissions" && !hideImplicitDefault && viewerResultingPermission === "none"
        ? "none"
        : null,
  })
  const posterEvent = CommunityResourceWsEventSchema.parse({
    type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
    serverId: channel.serverId,
    channelId: channel.id,
    userId: targetUserId,
    present: false,
  })
  const extraTargetUserId = actualResultingPermission === "none" ? targetUserId : undefined
  const events: Array<{ event: ScopedFanoutEvent; extraTargetUserId?: string }> =
    mode === "posters"
      ? [{ event: posterEvent }, { event: permEvent, extraTargetUserId }]
      : [
          { event: permEvent, extraTargetUserId },
          ...(cleared.previousPermission === "write" ? [{ event: posterEvent }] : []),
        ]

  await fanOutScopedChannelEvents(
    fanoutDeps,
    { isPrivate: access.isPrivate, channelId: channel.id, serverId: channel.serverId },
    events,
  )

  const clearedMarks = actualEffectiveIsBot ? (cleared.removedMarks ?? []) : []
  if (cleared.removedFollows.length > 0 || clearedMarks.length > 0) {
    void fanOutDroppedBotState(
      fanoutDeps,
      { removedFollows: cleared.removedFollows, removedMarks: clearedMarks },
      new Date().toISOString(),
    )
  }

  return c.json({
    ok: true,
    channelId: channel.id,
    userId: targetUserId,
    ...(mode === "permissions"
      ? { permission: null, resultingPermission: viewerResultingPermission }
      : {}),
  })
}

export const channelAccessAndPinsRoutes = new Hono<AppEnv>()
  .get("/:id/permissions", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveChannelAccessRead(c)
    if (err) return err
    const { userId, db, access } = ctx

    const anchor = access.anchor
    if (!anchor.serverId || isGroupDm(anchor.type)) {
      return apiError(
        c,
        400,
        "server_channel_only",
        "permissions are only supported on server channels",
      )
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
      access.isPrivate,
    )

    const egress = getActorEgress(c, db, userId)
    return c.json({
      channelId: anchor.id,
      postingPolicy: state.postingPolicy,
      botDefaultPermission: state.botDefaultPermission,
      overrides: state.overrides.map((row) => ({
        ...egress.projectChannelActor(row),
        permission: row.permission,
      })),
      readOnlyUserIds: state.readOnlyUserIds,
      noAccessUserIds: state.noAccessUserIds,
    })
  })
  .put("/:id/permissions/:userId", requireHumanAuth(), async (c) => {
    const targetUserId = c.req.param("userId")
    const [guard, guardErr] = await resolveTopLevelPolicyManagerPrimary(c, "permissions")
    if (guardErr) return guardErr
    if (!targetUserId) return apiError(c, 400, "invalid_request", "missing user id")
    const { userId, db, access, channel } = guard
    const fanoutDeps = makeFanoutDeps(c, db)

    const [body, bodyErr] = await parseJsonBody<{ permission?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr
    if (!isChannelPermission(body.permission)) {
      return apiError(
        c,
        400,
        "invalid_channel_permission",
        "permission must be 'write', 'read', or 'none'",
      )
    }

    const target = await validateTargetMemberForGrant(
      c, db, channel, access.isPrivate, targetUserId,
      "admins and owners always have full write permission",
    )
    if (!target.ok) return target.response

    const result = await queries.communityChannel.setChannelPermissionOverride(db, {
      channelId: channel.id,
      userId: targetUserId,
      permission: body.permission,
      addedBy: userId,
      targetIsBot: body.permission === "none" ? target.targetIsBot : target.targetIsVisibleBot,
    })

    const permEvent = CommunityResourceWsEventSchema.parse({
      type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
      serverId: channel.serverId,
      channelId: channel.id,
      userId: targetUserId,
      permission: body.permission,
    })
    const events: Array<{ event: ScopedFanoutEvent; extraTargetUserId?: string }> = [
      { event: permEvent, extraTargetUserId: body.permission === "none" ? targetUserId : undefined },
    ]
    if ((result.previousPermission === "write") !== (body.permission === "write")) {
      events.push({
        event: CommunityResourceWsEventSchema.parse({
          type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
          serverId: channel.serverId,
          channelId: channel.id,
          userId: targetUserId,
          present: body.permission === "write",
        }),
      })
    }
    await fanOutScopedChannelEvents(
      fanoutDeps,
      { isPrivate: access.isPrivate, channelId: channel.id, serverId: channel.serverId },
      events,
    )

    const setMarks = target.targetIsBot ? (result.removedMarks ?? []) : []
    if (result.removedFollows.length > 0 || setMarks.length > 0) {
      void fanOutDroppedBotState(
        fanoutDeps,
        { removedFollows: result.removedFollows, removedMarks: setMarks },
        new Date().toISOString(),
      )
    }

    return c.json({
      ok: true,
      channelId: channel.id,
      userId: targetUserId,
      permission: body.permission,
    })
  })
  .delete("/:id/permissions/:userId", requireHumanAuth(), (c) =>
    handleDeletePermissionOrPoster(c, "permissions"),
  )
  .get("/:id/pins", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return apiError(c, 400, "invalid_request", "missing channel id")
    const userId = c.get("humanAuth")!.userId

    const db = getDb(c.env.DB)
    const auth = await requireMessageSurfaceAccess(db, channelId, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const rows = await queries.communityPin.listPins(db, channelId)
    const pins = rows.map((row) => ({ id: row.message.id }))
    const canPrefetch = typeof (db as unknown as { select?: unknown })?.select === "function"
    const channelRow = auth.value.channel
    const canPrefetchSurface =
      canPrefetch
      && Boolean(channelRow)
      && "type" in channelRow
      && "createdAt" in channelRow
      && channelRow.type !== "dm"
    const prefetchedChannels: ApiPrefetchedBundleChannel[] | undefined = canPrefetchSurface
      ? [channelRow]
      : undefined
    const prefetchedMessages = canPrefetchSurface ? buildPrefetchedBundleMessages(rows) : undefined
    const resources = await readCommunityResourceBundle(db, userId, {
      channelIds: [channelId],
      ...(channelRow?.serverId ? { serverIds: [channelRow.serverId] } : {}),
      alwaysHideNonFriendBots: !channelRow?.serverId,
      messageIds: pins.map((row) => row.id),
      ...(prefetchedChannels ? { prefetchedChannels } : {}),
      ...(prefetchedMessages ? { prefetchedMessages } : {}),
    })
    return c.json({ pins, resources })
  })
  .post("/:id/pins", requireHumanAuth(), async (c) => {
    const channelId = c.req.param("id")
    if (!channelId) return apiError(c, 400, "invalid_request", "missing channel id")
    const userId = c.get("humanAuth")!.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const guard = await requirePinnableChannelAdmin(c, db, channelId, userId)
    if (!guard.ok) return guard.response

    const [body, bodyErr] = await parseJsonBody<{ messageId?: string }>(c.req.raw)
    if (bodyErr) return bodyErr
    if (!body.messageId) return apiError(c, 400, "invalid_request", "missing messageId")

    const target = await queries.communityMessage.getMessage(db, body.messageId)
    if (!target || target.channelId !== channelId || target.deletedAt) {
      return apiError(c, 404, "message_not_found", "message not found")
    }

    let pin
    try {
      pin = await queries.communityPin.pinMessage(db, {
        channelId,
        messageId: body.messageId,
        pinnedBy: userId,
      })
    } catch (e: unknown) {
      if (isUniqueConstraintError(e)) {
        return apiError(c, 409, "message_already_pinned", "message already pinned")
      }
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
    if (!channelId || !messageId) return apiError(c, 400, "invalid_request", "missing params")
    const userId = c.get("humanAuth")!.userId

    const db = getPrimaryDb(c.env.DB)
    const fanoutDeps = makeFanoutDeps(c, db)
    const guard = await requirePinnableChannelAdmin(c, db, channelId, userId)
    if (!guard.ok) return guard.response

    await queries.communityPin.unpinMessage(db, { channelId, messageId })

    void fanOutToChannel(fanoutDeps, channelId, {
      type: WS_EVENTS.PIN_REMOVE,
      channelId,
      messageId,
    })

    return new Response(null, { status: 204 })
  })
  .get("/:id/posters", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveChannelAccessRead(c)
    if (err) return err
    const { userId, db, access } = ctx

    const anchor = access.anchor
    if (!anchor.serverId || isGroupDm(anchor.type)) {
      return apiError(
        c,
        400,
        "server_channel_only",
        "posters are only supported on server channels",
      )
    }

    const rows = await queries.communityChannel.listChannelPosters(db, anchor.id, anchor.serverId)
    const egress = getActorEgress(c, db, userId)
    return c.json({
      channelId: anchor.id,
      postingPolicy: normalizeChannelPostingPolicy(anchor.postingPolicy),
      posters: rows.map((row) => egress.projectChannelActor(row)),
    })
  })
  .post("/:id/posters", requireHumanAuth(), async (c) => {
    const [guard, guardErr] = await resolveTopLevelPolicyManagerPrimary(c, "posters")
    if (guardErr) return guardErr
    const { userId, db, access, channel } = guard
    const fanoutDeps = makeFanoutDeps(c, db)

    const [body, bodyErr] = await parseJsonBody<{ userId?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr

    const targetUserId = typeof body.userId === "string" ? body.userId.trim() : ""
    if (!targetUserId) return apiError(c, 400, "invalid_request", "userId is required")

    const target = await validateTargetMemberForGrant(
      c, db, channel, access.isPrivate, targetUserId,
      "admins and owners can already post",
    )
    if (!target.ok) return target.response

    await queries.communityChannel.addChannelPoster(db, {
      channelId: channel.id,
      userId: targetUserId,
      addedBy: userId,
    })

    await fanOutScopedChannelEvents(
      fanoutDeps,
      { isPrivate: access.isPrivate, channelId: channel.id, serverId: channel.serverId },
      [
        {
          event: CommunityResourceWsEventSchema.parse({
            type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
            serverId: channel.serverId,
            channelId: channel.id,
            userId: targetUserId,
            present: true,
          }),
        },
        {
          event: CommunityResourceWsEventSchema.parse({
            type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
            serverId: channel.serverId,
            channelId: channel.id,
            userId: targetUserId,
            permission: "write",
          }),
        },
      ],
    )

    return c.json({ ok: true, channelId: channel.id, userId: targetUserId }, 201)
  })
  .delete("/:id/posters/:userId", requireHumanAuth(), (c) =>
    handleDeletePermissionOrPoster(c, "posters"),
  )
