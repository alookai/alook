import {
  canManageServer,
  canSeePrivateChannel,
  evaluateServerCapability,
  normalizeServerPolicy,
  queries,
  withD1Retry,
  type Database,
  type ServerCapability,
  type ServerCapabilityContext,
} from "@alook/shared"

export type ApiPermissionError = {
  ok: false
  status: 401 | 403 | 404
  error: string
}

export type ApiPermissionResult<T> = { ok: true; value: T } | ApiPermissionError

export interface ApiChannelAccess {
  channel: NonNullable<
    Awaited<ReturnType<typeof queries.communityChannel.resolveChannelAccessContext>>
  >["channel"]
  anchor: NonNullable<
    Awaited<ReturnType<typeof queries.communityChannel.resolveChannelAccessContext>>
  >["anchor"]
  member: { role: string | null }
  canManage: boolean
  isCreator: boolean
  isPrivate: boolean
}

const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value })
const err = (status: 401 | 403 | 404, error: string): ApiPermissionError => ({
  ok: false,
  status,
  error,
})

export async function requireServerMember(
  db: Database,
  serverId: string,
  userId: string,
): Promise<ApiPermissionResult<NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>>> {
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
): Promise<ApiPermissionResult<NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>>> {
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
  ApiPermissionResult<{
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
  ApiPermissionResult<{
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
): Promise<ApiPermissionResult<ApiChannelAccess>> {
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
    isCreator,
    isPrivate: ctx.isPrivate,
  })
}

export async function requireNotBlocked(
  db: Database,
  userA: string,
  userB: string,
): Promise<ApiPermissionResult<true>> {
  const blocked = await withD1Retry(() => queries.communityFriendship.isBlocked(db, userA, userB), {
    route: "community/permissions:not-blocked",
  })
  if (blocked) return err(403, "blocked")
  return ok(true)
}
