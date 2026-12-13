import {
  queries,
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
  visibilityIsOwnerOnly,
  withD1Retry,
  type ServerCapability,
  type ServerCapabilityContext,
} from "@alook/shared"
import type { Database } from "@alook/shared"

type PermissionError =
  | { ok: false; status: 401 | 403 | 404; error: string }

type Ok<T> = { ok: true; value: T }
export type PermissionResult<T> = Ok<T> | PermissionError

const ok = <T>(value: T): Ok<T> => ({ ok: true, value })
const err = (status: 401 | 403 | 404, error: string): PermissionError => ({ ok: false, status, error })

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
): Promise<PermissionResult<Awaited<ReturnType<typeof queries.communityMember.getMember>>>> {
  const member = await queries.communityMember.getMember(db, serverId, userId)
  if (!member) return err(403, "not a member of this server")
  return ok(member)
}

export async function requireServerAdmin(
  db: Database,
  serverId: string,
  userId: string,
): Promise<PermissionResult<Awaited<ReturnType<typeof queries.communityMember.getMember>>>> {
  const member = await queries.communityMember.getMember(db, serverId, userId)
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
): Promise<PermissionResult<{
  member: NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>
  server: NonNullable<Awaited<ReturnType<typeof queries.communityServer.getServer>>>
}>> {
  const [member, server] = await Promise.all([
    queries.communityMember.getMember(db, serverId, userId),
    queries.communityServer.getServer(db, serverId),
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
): Promise<PermissionResult<{
  member: NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>
  server: NonNullable<Awaited<ReturnType<typeof queries.communityServer.getServer>>>
}>> {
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
  const restricted = await queries.communityMember.findRestrictedBotsForPrivateChannelAdd(db, {
    serverId: input.serverId,
    channelId: input.privateAccessChannel.channelId,
    channelCreatorId: input.privateAccessChannel.creatorId,
    candidateUserIds: input.members.map((row) => row.userId),
  })
  if (restricted.size === 0) return input.members
  return input.members.map((row) =>
    restricted.has(row.userId)
      ? { ...row, addRestrictedReason: "owner_not_in_channel" as const }
      : row,
  )
}

/**
 * Verify the caller may READ/POST in a channel; returns the channel row.
 *
 * The read/post gate for every message-scoped route (messages, pins,
 * reactions, uploads, read-state, threads, media, agent). Private-channel
 * visibility is enforced inside `getChannelForMember` itself (scope-first, per
 * AGENTS.md): it returns null when the caller can't see a channel in a private
 * category (or its thread), so this stays a thin wrapper and every existing
 * caller inherits the gating. Routes that need `canManage` (edit/delete, member
 * management) call `requireChannelAccess` directly.
 */
export async function requireChannelMember(
  db: Database,
  channelId: string,
  userId: string,
): Promise<PermissionResult<NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannelForMember>>>>> {
  const channel = await withD1Retry(
    () => queries.communityChannel.getChannelForMember(db, channelId, userId),
    { route: "community/permissions:channel-member" },
  )
  if (!channel) return err(403, "forbidden")
  return ok(channel)
}

type ChannelAccessContext = NonNullable<
  Awaited<ReturnType<typeof queries.communityChannel.resolveChannelAccessContext>>
>

export type ChannelAccess = {
  channel: ChannelAccessContext["channel"]
  anchor: ChannelAccessContext["anchor"]
  member: { role: string | null }
  canManage: boolean
  isCreator: boolean
  isPrivate: boolean
}

/**
 * Single-source-of-truth channel access gate. Resolves in one context query
 * (target + anchor + category privacy + member role + channel-member flag),
 * then applies the rule:
 *   - not a server member → 403
 *   - public/uncategorized → access; canManage only for admins
 *   - private → access iff creator or added member (admins have NO implicit
 *     content access); canManage iff admin (who can see it) or the unit creator
 * Child threads inherit their parent anchor's audience (the context
 * query climbs `parentChannelId`); a forum/top-level channel owns its roster.
 *
 * Because access now requires membership/creator even for admins, an admin who
 * isn't in a private channel gets a 403 here — so `canManage` for an admin is
 * only reachable once they can see the channel. Out-of-channel admin management
 * lives on admin-gated routes / the future Browse Channels surface, not here.
 */
export async function requireChannelAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<PermissionResult<ChannelAccess>> {
  const ctx = await queries.communityChannel.resolveChannelAccessContext(db, channelId, userId)
  if (!ctx) return err(403, "forbidden")

  const isAdmin = canManageServer(ctx.role)
  // `ctx.isCreator` is the ACCESS creator (the anchor's creator — for a
  // post/thread that's the forum/parent-channel creator). Post-manage rights
  // (edit tags / delete) are derived at the route from `channel.creatorId`.
  const isCreator = ctx.isCreator

  // Visibility: public → any server member; private → creator or added member
  // (canSeePrivateChannel; admins are NOT auto-granted). Manage: admin (who
  // passed the access gate) or the unit creator.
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

type DMAccess = {
  id: string
  lastMessageAt: string | null
  createdAt: string
  otherUserId: string
}

/**
 * Verify the caller can access this DM channel: holds a relation='access'
 * member row on the `type=dm` channel AND is not in a blocked relationship
 * with the peer. Returns the DM channel row plus the other participant's
 * userId so callers don't have to compute it themselves.
 *
 * The block check is folded in on purpose — every DM endpoint needs it, and
 * the ritual (access → peer → not-blocked) is easy to skip silently. If a
 * future endpoint genuinely needs "access but skip block" semantics, add an
 * explicit helper naming the use case — never re-inline the check at the call
 * site (media/[...key], search inherit it).
 */
export async function requireDMAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<PermissionResult<DMAccess>> {
  if (canUseSurfaceAccessContext(db)) {
    const ctx = await withD1Retry(
      () => queries.communityChannel.getMessageSurfaceAccessContext(db, channelId, userId, {
        includeCommunicationChecks: false,
      }),
      { route: "community/permissions:dm-access" },
    )
    if (!ctx || !visibilityIsDmParticipant(ctx.channel.type) || !ctx.hasAnchorAccess || !ctx.dmOtherUserId) {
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

/**
 * Verify the caller may continue communicating in this DM. History access and
 * communication are deliberately separate contracts: `requireDMAccess` keeps
 * an existing DM readable after an unfriend, while this gate additionally
 * requires an accepted friendship (owner ↔ own-bot is implicit in
 * `areFriends`). The access gate runs first so block remains the highest
 * priority denial.
 */
export async function requireDMCommunicationAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<PermissionResult<DMAccess>> {
  if (canUseSurfaceAccessContext(db)) {
    const ctx = await withD1Retry(
      () => queries.communityChannel.getMessageSurfaceAccessContext(db, channelId, userId, {
        includeCommunicationChecks: true,
      }),
      { route: "community/permissions:dm-communication" },
    )
    if (!ctx || !visibilityIsDmParticipant(ctx.channel.type) || !ctx.hasAnchorAccess || !ctx.dmOtherUserId) {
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

export type MessageSurfaceAccess =
  | { surface: "dm"; dm: DMAccess; channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>> }
  | { surface: "group_dm"; channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>> }
  | { surface: "work_thread"; channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>> }
  | {
      surface: "channel"
      channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannelForMember>>>
    }

/**
 * Unified message-surface access gate for the id-in-path trunk
 * (`channels/[id]/*`). One channelId, dispatched to the RIGHT per-surface gate
 * by the channel's stored type — because a DM is a `type='dm'` row in the same
 * channel id-space, so feeding a DM's id to the plain `requireChannelMember`
 * path would pass (it has no block check) and let a BLOCKED user still act. The
 * trunk must therefore route a DM id to `requireDMAccess`, not collapse every
 * surface onto one gate.
 *
 * ⚠ Surface axis is orthogonal to the type tree (Aigneis #142 / B3): unifying
 * the ROUTE structure must NOT flatten the per-surface no-access contract. Each
 * arm keeps its own existence-mask discipline BY CONSTRUCTION:
 *   - **dm** → `requireDMAccess`: unknown / non-participant → 404 (masks DM
 *     existence); a real, known participant who is blocked → 403 (a legitimate
 *     403 that doesn't disclose existence to a stranger).
 *   - **channel / thread / forum(_post)** → the two-step contract sibling
 *     channel routes honor: unknown channel → 404, known channel + non-member →
 *     403. `requireChannelMember` alone collapses both to 403 (the JOIN can't
 *     tell them apart), so the 404 is produced HERE by the explicit getChannel
 *     probe first — preserving the human 403/404 split.
 *
 * The dm-block fold (requireDMAccess) is exactly the P0 the trunk closes: the
 * old plain-channel message path never ran it.
 */
type MessageSurfaceAccessContext = NonNullable<
  Awaited<ReturnType<typeof queries.communityChannel.getMessageSurfaceAccessContext>>
>

function evaluateMessageSurfaceAccessContext(
  ctx: MessageSurfaceAccessContext | null,
  userId: string,
  opts: { checkCommunication: boolean; enforcePostingPolicy: boolean },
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
    })
  }

  if (visibilityIsGroupMember(channel.type)) {
    if (!ctx.hasAnchorAccess) return err(404, "not found")
    return ok({ surface: "group_dm", channel })
  }

  if (visibilityIsOwnerOnly(channel.type)) {
    if (channel.creatorId !== userId) return err(404, "not found")
    return ok({ surface: "work_thread", channel })
  }

  // Group DM side threads inherit the opaque 404 existence mask of their
  // parent group_dm so non-members cannot distinguish a valid thread id from
  // a nonexistent channel id.
  const isGroupDmSideThread = !channel.serverId && channel.type === "thread" && !!channel.parentChannelId
  const anchorExists = channel.parentChannelId ? ctx.parentExists : true
  const anchorServerId = channel.parentChannelId ? ctx.parentServerId : channel.serverId
  const anchorCreatorId = channel.parentChannelId ? ctx.parentCreatorId : channel.creatorId
  const hasServerMembership = ctx.serverMemberId !== undefined
    ? ctx.serverMemberId !== null
    : ctx.serverMemberRole !== null
  const serverMemberOk = channel.serverId === null || hasServerMembership
  const anchorReadable = anchorExists && (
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
    const rawPolicy = channel.parentChannelId && ctx.parentExists
      ? ctx.parentPostingPolicy
      : channel.postingPolicy
    const rawBotDefault = channel.parentChannelId && ctx.parentExists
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

    if (opts.checkCommunication && opts.enforcePostingPolicy) {
      const allowed = evaluateChannelCapability(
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
      if (!allowed) return err(403, "This channel is read-only")
    }
  }

  return ok({ surface: "channel", channel })
}

export async function requireMessageSurfaceAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<PermissionResult<MessageSurfaceAccess>> {
  if (canUseSurfaceAccessContext(db)) {
    const ctx = await withD1Retry(
      () => queries.communityChannel.getMessageSurfaceAccessContext(db, channelId, userId, {
        includeCommunicationChecks: false,
      }),
      { route: "community/permissions:message-surface" },
    )
    return evaluateMessageSurfaceAccessContext(ctx, userId, {
      checkCommunication: false,
      enforcePostingPolicy: false,
    })
  }
  return requireMessageSurfaceAccessWithDmGate(db, channelId, userId, requireDMAccess)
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
      // ④ opaque 404 (Aigneis #157): a 404 here and the top-level unknown-id
      // 404 must be byte-identical in body, not just status — else a stranger
      // holding a real DM's id reads "dm not found" and learns the id IS a DM.
      // The whole point of this gate is a UNIFIED no-access contract, so don't
      // leak the surface word through the 404 text. A 403 (blocked) is a
      // legitimate known-participant state and stays distinguishable.
      if (dm.status === 404) return err(404, "not found")
      return dm
    }
    return ok({ surface: "dm", dm: dm.value, channel })
  }

  if (visibilityIsGroupMember(channel.type)) {
    const isMember = await queries.communityChannel.isChannelMember(db, channelId, userId, "access")
    if (!isMember) return err(404, "not found")
    return ok({ surface: "group_dm", channel })
  }

  if (visibilityIsOwnerOnly(channel.type)) {
    if (channel.creatorId !== userId) return err(404, "not found")
    return ok({ surface: "work_thread", channel })
  }

  // Group DM side threads inherit the opaque 404 existence mask of their
  // parent group_dm so non-members cannot distinguish a valid thread id from
  // a nonexistent channel id.
  if (!channel.serverId && channel.type === "thread" && channel.parentChannelId) {
    const member = await requireChannelMember(db, channelId, userId)
    if (!member.ok) return err(404, "not found")
    return ok({ surface: "channel", channel: member.value })
  }

  // channel / thread / forum: the id is known (probe above), so
  // requireChannelMember's collapse-to-403 now only fires for a real
  // non-member — the unknown case already 404'd. Preserves the 403/404 split.
  const member = await requireChannelMember(db, channelId, userId)
  if (!member.ok) return member
  return ok({ surface: "channel", channel: member.value })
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
  if (channel.id && canUseSurfaceAccessContext(db) && typeof queries.communityChannel.canUserWriteChannel === "function") {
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
  const isAllowedPoster = !canManageServer(member.role) && anchorId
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

/**
 * Communication-write sibling of `requireMessageSurfaceAccess`. Non-DM
 * channels enforce read-only `posting_policy` (including child threads); DMs
 * use the stricter accepted-friendship gate while preserving the same opaque
 * existence mask.
 */
export async function requireMessageSurfaceCommunicationAccess(
  db: Database,
  channelId: string,
  userId: string,
  opts?: { enforcePostingPolicy?: boolean },
): Promise<PermissionResult<MessageSurfaceAccess>> {
  if (canUseSurfaceAccessContext(db)) {
    const ctx = await withD1Retry(
      () => queries.communityChannel.getMessageSurfaceAccessContext(db, channelId, userId, {
        includeCommunicationChecks: true,
      }),
      { route: "community/permissions:message-surface-communication" },
    )
    return evaluateMessageSurfaceAccessContext(ctx, userId, {
      checkCommunication: true,
      enforcePostingPolicy: opts?.enforcePostingPolicy !== false,
    })
  }
  const access = await requireMessageSurfaceAccessWithDmGate(
    db,
    channelId,
    userId,
    requireDMCommunicationAccess,
  )
  if (!access.ok) return access
  if (
    opts?.enforcePostingPolicy !== false &&
    access.value.surface === "channel" &&
    access.value.channel.serverId
  ) {
    const allowed = await canCommunicateInServerChannel(db, access.value.channel, userId)
    if (!allowed) return err(403, "This channel is read-only")
  }
  return access
}

/**
 * Verify neither user has blocked the other. Returns an error if blocked, ok
 * otherwise. Kept exported for two non-DM callers where the participants
 * aren't (yet) joined by a DM row: DM *create* and the friend-request gate.
 */
export async function requireNotBlocked(
  db: Database,
  userA: string,
  userB: string,
): Promise<PermissionResult<true>> {
  const blocked = await queries.communityFriendship.isBlocked(db, userA, userB)
  if (blocked) return err(403, "blocked")
  return ok(true)
}
