import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest, NextResponse } from "next/server"
import { communityActorPolicy, rejectBot } from "@/lib/middleware/community-actor"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getDb, getPrimaryDb } from "@/lib/db"
import {
  queries,
  WS_EVENTS,
  evaluateChannelCapability,
  isGroupDm,
  isThread,
  isDmRef,
  MAX_GROUP_DM_MEMBERS,
  normalizeChannelBotAccessPolicy,
  formatHandle,
  withD1Retry,
} from "@alook/shared"
import type { CommunityCliServerMember as ServerMember } from "@alook/shared"
import { fanOutToServerMembers, fanOutToUsers } from "@/lib/community/server/fanout.server"
import { requireChannelAccess } from "@/lib/community/server/permissions.server"
import { resolveTargetForMember } from "@/lib/community/server/resolve-ref.server"
import { postGroupDmSystemMessage, validateGroupDmInvitees } from "@/lib/community/server/group-dm.server"

import { fetchOnlineUserIds, toMemberStatus } from "@/lib/community/social/member-presence"
import { parseBoundedInt } from "@/lib/community/messages/messages"
import { requestsCommunityContract, COMMUNITY_RESOURCE_CONTRACT_VERSION } from "@alook/shared"
import { readCommunityMembers } from "@/lib/community/server/member-read.server"
import { resolveMessageTarget } from "@/lib/community/messages/message-door"

// A bot addresses by ref-in-query (`?ref=`, the folded `channelMember` verb);
// the path `[id]` is then the `resolve` placeholder (a ref carries `/`). A
// human/web caller puts the real channelId in the path.

/**
 * GET /api/community/channels/[id]/members — the canonical "who is in this
 * channel" door. Dual-actor (route/disc trunk — folds the `channelMember` verb):
 *   - human/web (id-in-path) → the FULL resolved audience via mapMemberForApi:
 *     each row carries role / source / isCreator for the drawer + manage dialog.
 *   - bot/CLI (ref-in-query) → the lean `ChannelMemberResult` the folded
 *     `channelMember` verb returns: `{ visibility, members? , hint? }` — a public
 *     channel yields a hint (use `server member`), a private one / thread yields
 *     the roster as `{ handle, role }`. DM refs are channel-scoped → 400.
 * Response FORM forks by the credential actor (Aigneis ②, never a field); the
 * ①-C existence mask is uniform (bot ref → member-scoped resolve → 404 before
 * any enumeration; human id → requireChannelAccess 403/404). Any caller with
 * access may read.
 */
export const GET = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const db = getDb(ctx.env.DB)

  if (ctx.actor.kind === "bot" && !requestsCommunityContract(req.headers)) {
    return handleBotChannelMember(db, ctx.env, ctx.actor.userId, req)
  }
  const ref = req.nextUrl.searchParams.get("ref")
  const target = ctx.actor.kind === "bot" && ref ? { ref } : { id: ctx.params?.id ?? "" }
  const resolved = await resolveMessageTarget(db, ctx.actor.userId, target, ctx.actor.kind)
  if (!resolved.ok) return writeError(resolved.error, resolved.status)
  const limit = parseBoundedInt(req.nextUrl.searchParams.get("limit"), 200, 200)
  const cursor = req.nextUrl.searchParams.get("cursor")?.trim() || undefined
  const q = req.nextUrl.searchParams.get("q")?.trim() || undefined
  return readCommunityMembers(
    db,
    resolved.value.target.channelId,
    ctx.actor.userId,
    req.nextUrl.searchParams.get("relation"),
    COMMUNITY_RESOURCE_CONTRACT_VERSION,
    { limit, ...(cursor ? { cursor } : {}), ...(q ? { q } : {}) },
  )
})

/**
 * Add a member to a private ACCESS unit — a top-level text channel OR a forum
 * (both own their roster; a forum resolves access like a channel). ANY current
 * member (or the creator) may add — passing `requireChannelAccess` for a private
 * unit already means the caller is the creator or an added member (admins have
 * no implicit access). The target must be an existing server member. Threads
 * are rejected — they're the NOTIFY dimension, inherit the parent's roster,
 * and take PARTICIPANTS (via the participants route), not access members.
 */
export const POST = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  // Human-only management op (add a member to a private access unit). There is
  // NO bot add-member verb, and this is a capability boundary (not an
  // existence-mask concern), so a bot is a plain 403, not an opaque 404.
  const rejected = rejectBot(ctx.actor)
  if (rejected) return rejected

  const channelId = ctx.params?.id
  if (!channelId) return writeError("missing channel id", 400)
  const userId = ctx.actor.userId

  const db = getPrimaryDb(ctx.env.DB)
  const access = await requireChannelAccess(db, channelId, userId)
  if (!access.ok) return writeError(access.error, access.status)

  const channel = access.value.channel

  if (isGroupDm(channel.type)) {
    const [body, bodyErr] = await parseJsonBody<{ userId?: unknown; userIds?: unknown }>(req)
    if (bodyErr) return bodyErr
    const rawIds: string[] = Array.isArray(body.userIds)
      ? body.userIds.filter((x): x is string => typeof x === "string")
      : typeof body.userId === "string"
        ? [body.userId]
        : []
    if (rawIds.length === 0) {
      return writeError("userId or userIds is required", 400)
    }
    const validation = await validateGroupDmInvitees(db, userId, rawIds)
    if (!validation.ok) return writeError(validation.error, validation.status)

    const validatedIds = validation.users.map((u) => u.id)
    const addRes = await queries.communityGroupDm.addGroupDmMembers(db, {
      channelId,
      inviterId: userId,
      userIds: validatedIds,
    })

    if (addRes.addedUserIds.length > 0) {
      const userById = new Map(validation.users.map((u) => [u.id, u]))
      const addedNames = addRes.addedUserIds
        .map((id) => userById.get(id)?.name)
        .filter((name): name is string => Boolean(name))
        .join(", ")
      await postGroupDmSystemMessage(db, {
        channelId,
        authorId: userId,
        content: addedNames ? `Added ${addedNames} to the group` : "Added members to the group",
      })
      const recipients = await queries.communityChannel.getPrivateChannelAudienceUserIds(db, channelId)
      const allRecipients = [...new Set([...recipients, ...addRes.addedUserIds])]
      await Promise.all(
        addRes.addedUserIds.map((addedId) =>
          fanOutToUsers(allRecipients, {
            type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
            relation: "access",
            present: true,
            serverId: null,
            channelId,
            userId: addedId,
          }),
        ),
      )
    }

    if (addRes.fullUserIds.length > 0) {
      return NextResponse.json(
        {
          error: "group_full",
          maxMembers: MAX_GROUP_DM_MEMBERS,
          addedUserIds: addRes.addedUserIds,
          fullUserIds: addRes.fullUserIds,
        },
        { status: 409 },
      )
    }

    return writeJSON({ ok: true, addedUserIds: addRes.addedUserIds, memberCount: addRes.memberCount }, 201)
  }

  // Threads are the NOTIFY dimension — they inherit their parent channel/
  // forum's access roster and store their own set in the participant table.
  // You add PARTICIPANTS to them (via the participants route), not access
  // members. A thread carries a `parentMessageId`.
  if (isThread(channel.type) || channel.parentMessageId) {
    return writeError("threads inherit their parent's members — add participants instead", 400)
  }

  const isRestrictedPublic = !access.value.isPrivate
    && normalizeChannelBotAccessPolicy(channel.botAccessPolicy) !== "all"

  if (!access.value.isPrivate && !isRestrictedPublic) {
    return writeError("channel is not in a private category", 400)
  }

  const [body, bodyErr] = await parseJsonBody<{ userId?: string }>(req)
  if (bodyErr) return bodyErr
  const targetUserId = body.userId
  if (!targetUserId || typeof targetUserId !== "string") {
    return writeError("userId is required", 400)
  }

  const targetMember = await queries.communityMember.getMember(db, channel.serverId, targetUserId)
  if (!targetMember) return writeError("user is not a member of this server", 400)

  if (isRestrictedPublic) {
    const botAccessPolicy = normalizeChannelBotAccessPolicy(channel.botAccessPolicy)
    const [targetUser] = await queries.user.getUsersByIdsInternal(db, [targetUserId])
    if (!targetUser?.isBot) {
      return writeError("Only bots can be added to a public channel", 400)
    }
    const canAdd = evaluateChannelCapability(
      { userId, role: access.value.member.role },
      "channel.add_member",
      {
        isPrivate: false,
        isCreator: access.value.isCreator,
        isChannelMember: true,
        isTopLevel: true,
        botAccessPolicy,
        targetIsBot: true,
        targetOwnerUserId: targetUser.ownerUserId,
      },
    )
    if (!canAdd) {
      return writeError(
        botAccessPolicy === "admins_only"
          ? "Only server admins can add bots to this channel"
          : "You can only add your own bots to this channel",
        403,
      )
    }

    await queries.communityChannel.createChannelMember(db, {
      channelId,
      userId: targetUserId,
      addedBy: userId,
      hasUnread: 0,
    })

    const event = {
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
      relation: "access",
      present: true,
      serverId: channel.serverId,
      channelId,
      userId: targetUserId,
    } as const
    if (channel.serverId) {
      await fanOutToServerMembers(channel.serverId, event)
    }
    return writeJSON({ ok: true }, 201)
  }

  if (channel.serverId) {
    const restrictedBots = await queries.communityMember.findRestrictedBotsForPrivateChannelAdd(db, {
      serverId: channel.serverId,
      channelId,
      channelCreatorId: channel.creatorId,
      candidateUserIds: [targetUserId],
    })
    if (restrictedBots.has(targetUserId)) {
      return writeError("This bot's owner only allows adding it to private channels they are in", 403)
    }
  }

  await queries.communityChannel.createChannelMember(db, {
    channelId,
    userId: targetUserId,
    addedBy: userId,
  })

  const event = {
    type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
    relation: "access",
    present: true,
    serverId: channel.serverId,
    channelId,
    userId: targetUserId,
  } as const
  const recipients = await queries.communityChannel.getPrivateChannelAudienceUserIds(db, channelId)
  await fanOutToUsers([...new Set([...recipients, targetUserId])], event)

  return writeJSON({ ok: true }, 201)
})

/**
 * Bot arm — the folded `channelMember` verb (`alook channel member --channel
 * <ref>`). ref-in-query → member-scoped resolve (404-before-enumeration, ①-C) →
 * the lean `ChannelMemberResult`. Behavior byte-identical to the old flat
 * `channelMember` route: DM refs are channel-scoped → 400; a thread returns its
 * participant roster (always private on the wire); a public top-level channel/
 * forum returns a `{ visibility: "public", hint }` (no enumeration — point the
 * agent at `server member`); a private one returns `{ visibility: "private",
 * members }` from the same audience the fan-out uses. Members carry `online` +
 * `status` (bulk presence read, never per-member); `hasMore: false` — a
 * channel/thread roster is membership-bounded and returned whole, wire shape
 * kept uniform with `server member`'s pagination.
 */
async function handleBotChannelMember(
  db: ReturnType<typeof getDb>,
  env: Env,
  botUserId: string,
  req: NextRequest,
) {
  const ref = req.nextUrl.searchParams.get("ref")
  if (!ref) return writeError("channel ref required", 400)

  // Reject DM refs up front: an un-opened DM would otherwise trip
  // resolveTargetForMember's 404 "dm not found" before this channel-scoped 400.
  if (isDmRef(ref)) {
    return writeError("channel member is channel-scoped — DM refs are not supported", 400)
  }

  // Member-scoped resolve (unreachable → 404 before enumeration, ①-C). No
  // create-if-missing — a roster read is pure addressing.
  const resolved = await resolveTargetForMember(db, botUserId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: "bot",
  })
  if ("error" in resolved) return writeError(resolved.message, resolved.error)
  if (resolved.kind === "dm") {
    return writeError("channel member is channel-scoped — DM refs are not supported", 400)
  }

  const channelId = resolved.channelId
  const access = await requireChannelAccess(db, channelId, botUserId)
  if (!access.ok) return writeError(access.error, access.status)

  const { channel, isPrivate } = access.value

  if (isGroupDm(channel.type)) {
    const groupMembers = await queries.communityGroupDm.listGroupDmMembersWithMeta(db, channelId)
    const onlineSet = await fetchOnlineUserIds(env, groupMembers.map((m) => m.userId), `group:${channelId}`)
    const members: ServerMember[] = groupMembers.map((m) => ({
      handle: formatHandle(m.name ?? "", m.discriminator ?? "0000"),
      role: m.userId === channel.creatorId ? "owner" : "member",
      online: onlineSet.has(m.userId),
      status: toMemberStatus(m),
    }))
    return writeJSON({ visibility: "private", members, hasMore: false })
  }

  // Thread: the NOTIFY dimension — roster is the participant set, always private
  // on the wire regardless of the parent's public/private state.
  if (isThread(channel.type)) {
    const userIds = await queries.communityThread.listThreadParticipantUserIds(db, channelId)
    if (!channel.serverId) {
      const [users, userProfiles] = await Promise.all([
        queries.user.getUsersByIds(db, userIds),
        userIds.length > 0 ? queries.communityUserProfile.getProfilesByUserIds(db, userIds) : Promise.resolve([]),
      ])
      const profileByUser = new Map(userProfiles.map((p) => [p.userId, p]))
      const onlineSet = await fetchOnlineUserIds(env, users.map((u) => u.id), `group-thread:${channelId}`)
      const members: ServerMember[] = users.map((u) => {
        const profile = profileByUser.get(u.id)
        return {
          handle: formatHandle(u.name ?? "", u.discriminator ?? "0000"),
          role: "member",
          online: onlineSet.has(u.id),
          status: toMemberStatus({ statusEmoji: profile?.statusEmoji ?? null, statusText: profile?.statusText ?? null }),
        }
      })
      return writeJSON({ visibility: "private", members, hasMore: false })
    }
    const members = await hydrateBotMembers(db, env, channel.serverId, userIds)
    return writeJSON({ visibility: "private", members, hasMore: false })
  }

  if (!isPrivate) {
    const server = await queries.communityServer.getServer(db, channel.serverId)
    const serverName = server?.name ?? channel.serverId
    const botAccessPolicy = normalizeChannelBotAccessPolicy(channel.botAccessPolicy)
    if (botAccessPolicy !== "all") {
      const scoped = await withD1Retry(
        () => queries.communityMembersResolver.resolveScopeMembers(db, channelId),
        { route: "community/channel-members:resolve-scope" },
      )
      const members = await hydrateBotMembers(db, env, channel.serverId, scoped.map((s) => s.userId))
      const hint = `This channel is public for humans and restricts bot participation (${botAccessPolicy}). Listed members are active participants; use \`alook server member --server ${serverName}\` for the full server roster.`
      return writeJSON({ visibility: "public", botAccessPolicy, members, hasMore: false, hint })
    }
    const hint = `This channel is public. Use \`alook server member --server ${serverName}\` to list who can see it.`
    return writeJSON({ visibility: "public", hint })
  }

  const scoped = await withD1Retry(
    () => queries.communityMembersResolver.resolveScopeMembers(db, channelId),
    { route: "community/channel-members:resolve-scope" },
  )
  const members = await hydrateBotMembers(db, env, channel.serverId, scoped.map((s) => s.userId))
  return writeJSON({ visibility: "private", members, hasMore: false })
}

/**
 * Hydrate a user id list into the lean `ServerMember[]` the bot contract uses
 * (handle + role + online + status) — mirrors the flat channelMember route's
 * `hydrateMembers`. Soft-deleted / missing-member-row users drop out via the
 * inner join. Presence is one bulk read over the resolved (bounded) roster —
 * never per-member.
 */
async function hydrateBotMembers(
  db: ReturnType<typeof getDb>,
  env: Env,
  serverId: string,
  userIds: string[],
): Promise<ServerMember[]> {
  if (userIds.length === 0) return []
  const rows = await queries.communityMember.getMembersByUserIds(db, serverId, userIds)
  const onlineSet = await fetchOnlineUserIds(env, rows.map((r) => r.userId), serverId)
  return rows.map((r) => ({
    handle: formatHandle(r.userName ?? "", r.discriminator ?? "0000"),
    role: r.role ?? "member",
    online: onlineSet.has(r.userId),
    status: toMemberStatus(r),
  }))
}
