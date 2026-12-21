import {
  canManageServer,
  canSeePrivateChannel,
  evaluateChannelCapability,
  evaluateServerCapability,
  normalizeChannelBotDefaultPermission,
  normalizeChannelPostingPolicy,
  normalizeServerPolicy,
  resolveChannelPermission,
  visibilityIsDmParticipant,
  visibilityIsGroupMember,
  type ServerCapability,
  type ServerCapabilityContext,
} from "../index"
import { queries, withD1Retry, type Database } from "../db/exports"

export type PermissionError = {
  ok: false
  status: 401 | 403 | 404
  error: string
}

export type PermissionResult<T> = { ok: true; value: T } | PermissionError

export interface ChannelAccess {
  channel: NonNullable<
    Awaited<ReturnType<typeof queries.communityChannel.resolveChannelAccessContext>>
  >["channel"]
  anchor: NonNullable<
    Awaited<ReturnType<typeof queries.communityChannel.resolveChannelAccessContext>>
  >["anchor"]
  member: { role: string | null }
  canManage: boolean
  canWrite: boolean
  isCreator: boolean
  isPrivate: boolean
}

export interface DMAccess {
  id: string
  lastMessageAt: string | null
  createdAt: string
  otherUserId: string
}

export type MessageSurfaceAccess =
  | {
      surface: "dm"
      dm: DMAccess
      channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>>
      canSend?: boolean
    }
  | {
      surface: "group_dm"
      channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>>
      canSend?: boolean
    }
  | {
      surface: "work_thread"
      channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>>
      canSend?: boolean
    }
  | {
      surface: "channel"
      channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannelForMember>>>
      isPrivate?: boolean
      parentChannel?: SurfaceAccessContext["parentChannel"]
      canSend?: boolean
    }

const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value })
const err = (status: 401 | 403 | 404, error: string): PermissionError => ({
  ok: false,
  status,
  error,
})

function canUseSurfaceAccessContext(db: Database): boolean {
  return (
    typeof queries.communityChannel.getMessageSurfaceAccessContext === "function"
    && typeof (db as unknown as { select?: unknown })?.select === "function"
  )
}

export async function requireServerMember(
  db: Database,
  serverId: string,
  userId: string,
): Promise<PermissionResult<NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>>> {
  const member = await withD1Retry(() => queries.communityMember.getMember(db, serverId, userId), {
    route: "community/permissions:server-member",
  })
  if (!member) return err(403, "not a member of this server")
  return ok(member)
}

export async function requireServerAdmin(
  db: Database,
  serverId: string,
  userId: string,
): Promise<PermissionResult<NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>>> {
  const member = await withD1Retry(() => queries.communityMember.getMember(db, serverId, userId), {
    route: "community/permissions:server-admin",
  })
  if (!member) return err(403, "not a member of this server")
  if (!evaluateServerCapability({ userId, role: member.role }, "server.edit_profile")) {
    return err(403, "admin permission required")
  }
  return ok(member)
}

export async function requireServerCapabilities(
  db: Database,
  serverId: string,
  userId: string,
  capabilities: readonly ServerCapability[],
  opts?: {
    isBot?: boolean
    targetMember?: ServerCapabilityContext["targetMember"]
    inviteCreatorId?: string | null
  },
): Promise<
  PermissionResult<{
    member: NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>
    server: NonNullable<Awaited<ReturnType<typeof queries.communityServer.getServer>>>
  }>
> {
  const [member, server] = await Promise.all([
    withD1Retry(() => queries.communityMember.getMember(db, serverId, userId), {
      route: "community/permissions:server-capabilities-member",
    }),
    withD1Retry(() => queries.communityServer.getServer(db, serverId), {
      route: "community/permissions:server-capabilities-server",
    }),
  ])
  if (!server) return err(404, "server not found")
  if (!member) return err(403, "not a member of this server")
  const context: ServerCapabilityContext = {
    policy: normalizeServerPolicy(server),
    ...(opts?.targetMember ? { targetMember: opts.targetMember } : {}),
    ...(opts?.inviteCreatorId !== undefined ? { inviteCreatorId: opts.inviteCreatorId } : {}),
  }
  const subject = { userId, role: member.role, isBot: opts?.isBot }
  for (const capability of capabilities) {
    if (!evaluateServerCapability(subject, capability, context)) {
      return err(403, "forbidden")
    }
  }
  return ok({ member, server })
}

export async function requireServerCapability(
  db: Database,
  serverId: string,
  userId: string,
  capability: ServerCapability,
  opts?: {
    isBot?: boolean
    targetMember?: ServerCapabilityContext["targetMember"]
    inviteCreatorId?: string | null
  },
): Promise<
  PermissionResult<{
    member: NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>
    server: NonNullable<Awaited<ReturnType<typeof queries.communityServer.getServer>>>
  }>
> {
  return requireServerCapabilities(db, serverId, userId, [capability], opts)
}

export async function annotateRestrictedPrivateChannelMembers<T extends { userId: string }>(
  db: Database,
  input: {
    serverId: string
    privateAccessChannel: { channelId: string; creatorId: string | null } | null
    members: T[]
  },
): Promise<Array<T & { addRestrictedReason?: "owner_not_in_channel" }>> {
  if (!input.privateAccessChannel || input.members.length === 0) return input.members
  const restricted = await withD1Retry(
    () =>
      queries.communityMember.findRestrictedBotsForPrivateChannelAdd(db, {
        serverId: input.serverId,
        channelId: input.privateAccessChannel!.channelId,
        channelCreatorId: input.privateAccessChannel!.creatorId,
        candidateUserIds: input.members.map((row) => row.userId),
      }),
    { route: "community/permissions:restricted-private-channel-members" },
  )
  if (restricted.size === 0) return input.members
  return input.members.map((row) =>
    restricted.has(row.userId)
      ? { ...row, addRestrictedReason: "owner_not_in_channel" as const }
      : row,
  )
}

export async function requireChannelAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<PermissionResult<ChannelAccess>> {
  const ctx = await withD1Retry(
    () => queries.communityChannel.resolveChannelAccessContext(db, channelId, userId),
    { route: "community/permissions:channel-access" },
  )
  if (!ctx) return err(403, "forbidden")

  const isAdmin = canManageServer(ctx.role)
  const isCreator = ctx.isCreator
  const hasAccess = ctx.isPrivate
    ? canSeePrivateChannel({ isCreator, isChannelMember: ctx.isChannelMember })
    : true
  const canManage = isAdmin || (ctx.isPrivate && isCreator)

  if (!hasAccess) return err(403, "forbidden")
  return ok({
    channel: ctx.channel,
    anchor: ctx.anchor,
    member: { role: ctx.role },
    canManage,
    canWrite: ctx.permission === "write",
    isCreator,
    isPrivate: ctx.isPrivate,
  })
}

export async function requireChannelMember(
  db: Database,
  channelId: string,
  userId: string,
): Promise<
  PermissionResult<
    NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannelForMember>>>
  >
> {
  const channel = await withD1Retry(
    () => queries.communityChannel.getChannelForMember(db, channelId, userId),
    { route: "community/permissions:channel-member" },
  )
  if (!channel) return err(403, "forbidden")
  return ok(channel)
}

export async function requireDMAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<PermissionResult<DMAccess>> {
  if (canUseSurfaceAccessContext(db)) {
    const ctx = await withD1Retry(
      () =>
        queries.communityChannel.getMessageSurfaceAccessContext(db, channelId, userId, {
          includeCommunicationChecks: false,
        }),
      { route: "community/permissions:dm-access" },
    )
    if (
      !ctx
      || !visibilityIsDmParticipant(ctx.channel.type)
      || !ctx.hasAnchorAccess
      || !ctx.dmOtherUserId
    ) {
      return err(404, "dm not found")
    }
    if (ctx.dmBlocked) return err(403, "blocked")
    return ok({
      id: ctx.channel.id,
      lastMessageAt: ctx.channel.lastMessageAt,
      createdAt: ctx.channel.createdAt,
      otherUserId: ctx.dmOtherUserId,
    })
  }
  const [dm, peer] = await Promise.all([
    queries.communityDm.getDM(db, channelId),
    queries.communityDm.getDMPeer(db, channelId, userId),
  ])
  if (!dm || !peer) return err(404, "dm not found")
  const otherUserId = peer.otherUserId
  const blocked = await queries.communityFriendship.isBlocked(db, userId, otherUserId)
  if (blocked) return err(403, "blocked")
  return ok({
    id: dm.id,
    lastMessageAt: dm.lastMessageAt,
    createdAt: dm.createdAt,
    otherUserId,
  })
}

export async function requireDMCommunicationAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<PermissionResult<DMAccess>> {
  if (canUseSurfaceAccessContext(db)) {
    const ctx = await withD1Retry(
      () =>
        queries.communityChannel.getMessageSurfaceAccessContext(db, channelId, userId, {
          includeCommunicationChecks: true,
        }),
      { route: "community/permissions:dm-communication" },
    )
    if (
      !ctx
      || !visibilityIsDmParticipant(ctx.channel.type)
      || !ctx.hasAnchorAccess
      || !ctx.dmOtherUserId
    ) {
      return err(404, "dm not found")
    }
    if (ctx.dmBlocked) return err(403, "blocked")
    if (!ctx.dmAreFriends) return err(403, "accepted friendship required")
    return ok({
      id: ctx.channel.id,
      lastMessageAt: ctx.channel.lastMessageAt,
      createdAt: ctx.channel.createdAt,
      otherUserId: ctx.dmOtherUserId,
    })
  }
  const access = await requireDMAccess(db, channelId, userId)
  if (!access.ok) return access
  const accepted = await queries.communityFriendship.areFriends(
    db,
    userId,
    access.value.otherUserId,
  )
  if (!accepted) return err(403, "accepted friendship required")
  return access
}

type SurfaceAccessContext = NonNullable<
  Awaited<ReturnType<typeof queries.communityChannel.getMessageSurfaceAccessContext>>
>

function evaluateMessageSurfaceAccessContext(
  ctx: SurfaceAccessContext | null,
  userId: string,
  opts: { checkCommunication: boolean; enforcePostingPolicy: boolean; computeCanSend?: boolean },
): PermissionResult<MessageSurfaceAccess> {
  if (!ctx) return err(404, "not found")
  const { channel } = ctx

  if (visibilityIsDmParticipant(channel.type)) {
    if (!ctx.hasAnchorAccess || !ctx.dmOtherUserId) {
      return err(404, "not found")
    }
    if (ctx.dmBlocked) {
      return err(403, "blocked")
    }
    if (opts.checkCommunication && !ctx.dmAreFriends) {
      return err(403, "accepted friendship required")
    }
    return ok({
      surface: "dm",
      dm: {
        id: channel.id,
        lastMessageAt: channel.lastMessageAt,
        createdAt: channel.createdAt,
        otherUserId: ctx.dmOtherUserId,
      },
      channel,
      ...(opts.computeCanSend || opts.checkCommunication ? { canSend: ctx.dmAreFriends } : {}),
    })
  }

  if (visibilityIsGroupMember(channel.type)) {
    if (!ctx.hasAnchorAccess && !(channel.type === "work_thread" && channel.creatorId === userId)) {
      return err(404, "not found")
    }
    return ok({
      surface: channel.type === "work_thread" ? "work_thread" : "group_dm",
      channel,
      canSend: true,
    })
  }

  const isGroupDmSideThread =
    !channel.serverId && channel.type === "thread" && !!channel.parentChannelId
  const anchorExists = channel.parentChannelId ? ctx.parentExists : true
  const anchorServerId = channel.parentChannelId ? ctx.parentServerId : channel.serverId
  const anchorCreatorId = channel.parentChannelId ? ctx.parentCreatorId : channel.creatorId
  const hasServerMembership =
    ctx.serverMemberId !== undefined ? ctx.serverMemberId !== null : ctx.serverMemberRole !== null
  const serverMemberOk = channel.serverId === null || hasServerMembership
  const anchorReadable =
    anchorExists
    && ((anchorServerId !== null && !ctx.anchorCategoryPrivate)
      || anchorCreatorId === userId
      || ctx.hasAnchorAccess)
  const canRead = serverMemberOk && anchorReadable

  if (isGroupDmSideThread) {
    if (!canRead) return err(404, "not found")
    return ok({
      surface: "channel",
      channel,
      isPrivate: true,
      canSend: true,
      ...(ctx.parentChannel ? { parentChannel: ctx.parentChannel } : {}),
    })
  }

  if (!canRead) return err(403, "forbidden")

  let canSend = true
  if (channel.serverId && hasServerMembership) {
    const rawPolicy =
      channel.parentChannelId && ctx.parentExists ? ctx.parentPostingPolicy : channel.postingPolicy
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

    canSend = evaluateChannelCapability(
      { userId, role: normalizedRole, isBot: ctx.isBot },
      channel.parentChannelId ? "channel.reply_thread" : "channel.post",
      {
        isPrivate: false,
        isCreator: false,
        isChannelMember: true,
        postingPolicy: effectivePostingPolicy,
        botDefaultPermission: effectiveBotDefault,
        permissionOverride: effectiveOverride,
      },
    )
    if (opts.checkCommunication && opts.enforcePostingPolicy && !canSend) {
      return err(403, "This channel is read-only")
    }
  }

  return ok({
    surface: "channel",
    channel,
    isPrivate: ctx.anchorCategoryPrivate,
    canSend,
    ...(ctx.parentChannel ? { parentChannel: ctx.parentChannel } : {}),
  })
}

type DMGate = (
  db: Database,
  channelId: string,
  userId: string,
) => Promise<PermissionResult<DMAccess>>

async function requireMessageSurfaceAccessWithDmGate(
  db: Database,
  channelId: string,
  userId: string,
  dmGate: DMGate,
): Promise<PermissionResult<MessageSurfaceAccess>> {
  const channel = await queries.communityChannel.getChannel(db, channelId)
  if (!channel) return err(404, "not found")

  if (visibilityIsDmParticipant(channel.type)) {
    const dm = await dmGate(db, channelId, userId)
    if (!dm.ok) {
      if (dm.status === 404) return err(404, "not found")
      return dm
    }
    return ok({ surface: "dm", dm: dm.value, channel })
  }

  if (visibilityIsGroupMember(channel.type)) {
    if (channel.type === "work_thread") {
      if (channel.creatorId !== userId) {
        const isMember = await queries.communityChannel.isChannelMember(db, channelId, userId, "access")
        if (!isMember) return err(404, "not found")
      }
      return ok({ surface: "work_thread", channel })
    }
    const isMember = await queries.communityChannel.isChannelMember(db, channelId, userId, "access")
    if (!isMember) return err(404, "not found")
    return ok({ surface: "group_dm", channel })
  }

  if (!channel.serverId && channel.type === "thread" && channel.parentChannelId) {
    const member = await requireChannelMember(db, channelId, userId)
    if (!member.ok) return err(404, "not found")
    return ok({ surface: "channel", channel: member.value })
  }

  const member = await requireChannelMember(db, channelId, userId)
  if (!member.ok) return member
  return ok({ surface: "channel", channel: member.value })
}

async function verifyWorkThreadNonOwnerAccess(
  db: Database,
  result: PermissionResult<MessageSurfaceAccess>,
  userId: string,
): Promise<PermissionResult<MessageSurfaceAccess>> {
  if (!result.ok || result.value.surface !== "work_thread") return result
  const creatorId = result.value.channel.creatorId
  if (creatorId === userId) return result
  if (!creatorId || !(await queries.communityWorkThread.isActiveOwnerBot(db, userId, creatorId))) {
    return err(404, "not found")
  }
  return result
}

export function evaluatePrefetchedMessageSurfaceAccess(
  ctx: SurfaceAccessContext | null,
  userId: string,
  opts?: { isActiveOwnerBot?: boolean },
): PermissionResult<MessageSurfaceAccess> {
  const result = evaluateMessageSurfaceAccessContext(ctx, userId, {
    checkCommunication: false,
    enforcePostingPolicy: false,
    computeCanSend: false,
  })
  if (!result.ok || result.value.surface !== "work_thread") return result
  const creatorId = result.value.channel.creatorId
  if (creatorId === userId) return result
  if (!creatorId || !opts?.isActiveOwnerBot) return err(404, "not found")
  return result
}

export async function requireMessageSurfaceAccess(
  db: Database,
  channelId: string,
  userId: string,
  opts?: { computeCanSend?: boolean },
): Promise<PermissionResult<MessageSurfaceAccess>> {
  if (canUseSurfaceAccessContext(db)) {
    const computeCanSend = opts?.computeCanSend === true
    const ctx = await withD1Retry(
      () =>
        queries.communityChannel.getMessageSurfaceAccessContext(db, channelId, userId, {
          includeCommunicationChecks: computeCanSend,
        }),
      { route: "community/permissions:message-surface" },
    )
    return verifyWorkThreadNonOwnerAccess(
      db,
      evaluateMessageSurfaceAccessContext(ctx, userId, {
        checkCommunication: false,
        enforcePostingPolicy: false,
        computeCanSend,
      }),
      userId,
    )
  }
  return verifyWorkThreadNonOwnerAccess(
    db,
    await requireMessageSurfaceAccessWithDmGate(db, channelId, userId, requireDMAccess),
    userId,
  )
}

export async function canCommunicateInServerChannel(
  db: Database,
  channel: {
    id?: string
    serverId: string | null
    parentChannelId: string | null
    postingPolicy?: string | null
    botDefaultPermission?: string | null
  },
  userId: string,
): Promise<boolean> {
  if (!channel.serverId) return true
  if (
    channel.id
    && canUseSurfaceAccessContext(db)
    && typeof queries.communityChannel.canUserWriteChannel === "function"
  ) {
    return queries.communityChannel.canUserWriteChannel(db, channel.id, userId)
  }
  let effectivePostingPolicy = normalizeChannelPostingPolicy(channel.postingPolicy)
  let effectiveBotDefault = normalizeChannelBotDefaultPermission(channel.botDefaultPermission)
  if (channel.parentChannelId) {
    const parent = await queries.communityChannel.getChannel(db, channel.parentChannelId)
    if (parent) {
      effectivePostingPolicy = normalizeChannelPostingPolicy(parent.postingPolicy)
      effectiveBotDefault = normalizeChannelBotDefaultPermission(parent.botDefaultPermission)
    }
  }
  if (effectivePostingPolicy === "everyone" && effectiveBotDefault === "write") return true
  const member = await queries.communityMember.getMember(db, channel.serverId, userId)
  if (!member) return false
  const anchorId = channel.parentChannelId ?? channel.id ?? null
  const isAllowedPoster =
    !canManageServer(member.role) && anchorId
      ? await queries.communityChannel.isChannelMember(db, anchorId, userId, "poster")
      : false
  return evaluateChannelCapability(
    { userId, role: member.role },
    channel.parentChannelId ? "channel.reply_thread" : "channel.post",
    {
      isPrivate: false,
      isCreator: false,
      isChannelMember: true,
      postingPolicy: effectivePostingPolicy,
      botDefaultPermission: effectiveBotDefault,
      isAllowedPoster,
    },
  )
}

export async function requireMessageSurfaceCommunicationAccess(
  db: Database,
  channelId: string,
  userId: string,
  opts?: { enforcePostingPolicy?: boolean },
): Promise<PermissionResult<MessageSurfaceAccess>> {
  if (canUseSurfaceAccessContext(db)) {
    const ctx = await withD1Retry(
      () =>
        queries.communityChannel.getMessageSurfaceAccessContext(db, channelId, userId, {
          includeCommunicationChecks: true,
        }),
      { route: "community/permissions:message-surface-communication" },
    )
    return verifyWorkThreadNonOwnerAccess(
      db,
      evaluateMessageSurfaceAccessContext(ctx, userId, {
        checkCommunication: true,
        enforcePostingPolicy: opts?.enforcePostingPolicy !== false,
      }),
      userId,
    )
  }
  const access = await verifyWorkThreadNonOwnerAccess(
    db,
    await requireMessageSurfaceAccessWithDmGate(
      db,
      channelId,
      userId,
      requireDMCommunicationAccess,
    ),
    userId,
  )
  if (!access.ok) return access
  if (
    opts?.enforcePostingPolicy !== false
    && access.value.surface === "channel"
    && access.value.channel.serverId
  ) {
    const allowed = await canCommunicateInServerChannel(db, access.value.channel, userId)
    if (!allowed) return err(403, "This channel is read-only")
  }
  return access
}

export async function requireNotBlocked(
  db: Database,
  userA: string,
  userB: string,
): Promise<PermissionResult<true>> {
  const blocked = await withD1Retry(() => queries.communityFriendship.isBlocked(db, userA, userB), {
    route: "community/permissions:not-blocked",
  })
  if (blocked) return err(403, "blocked")
  return ok(true)
}
