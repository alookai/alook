import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest, NextResponse } from "next/server"
import { parseNameAndTag, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy, type BotActor, type CommunityActor } from "@/lib/middleware/community-actor"
import { writeError } from "@/lib/middleware/helpers"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"

const REF_PLACEHOLDER_ID = "resolve"

export const DELETE = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  if (ctx.actor.kind === "bot") {
    return handleBotFriendRemove(req, ctx.env, ctx.actor, ctx.params?.id as string | undefined)
  }
  return handleHumanFriendRemove(ctx.env, ctx.actor, ctx.params?.id as string | undefined)
})

async function handleBotFriendRemove(
  req: NextRequest,
  env: Env,
  bot: BotActor,
  id: string | undefined,
): Promise<NextResponse> {
  if (id !== REF_PLACEHOLDER_ID) {
    return writeError("bots must remove a friend by username", 403)
  }
  const username = req.nextUrl.searchParams.get("username")?.trim() ?? ""
  const handle = parseNameAndTag(username)
  if (!handle) {
    return writeError("username must be in name#0042 form", 400)
  }

  const db = getPrimaryDb(env.DB)
  const target = await queries.user.getUserByNameAndDiscriminator(db, handle.name, handle.discriminator)
  if (!target) {
    return writeError("user not found", 404)
  }
  const targetInternal = await queries.user.getUserInternal(db, target.id)
  if (!targetInternal || targetInternal.deletedAt !== null) {
    return writeError("user not found", 404)
  }

  if (target.id === bot.userId) {
    return writeError("cannot remove yourself", 400)
  }
  if (target.id === bot.ownerUserId) {
    return writeError("cannot remove your owner", 403)
  }
  if (targetInternal.isBot === true && targetInternal.ownerUserId === bot.ownerUserId) {
    return writeError("cannot remove household bot friendship", 403)
  }

  const friendship = await queries.communityFriendship.findActive(db, bot.userId, target.id)
  if (!friendship || (friendship.status !== "accepted" && friendship.status !== "pending")) {
    return writeError("friendship not found", 404)
  }

  if (friendship.status === "pending" && friendship.requesterId !== bot.userId) {
    return writeError("not allowed to cancel this request", 403)
  }

  const previousStatus = friendship.status

  if (friendship.status === "pending" && friendship.needsOwnerApproval != null) {
    const { row, broadcasts } = await queries.communityFriendship.cancelPendingRequest(db, friendship.id)
    if (row) {
      for (const b of broadcasts) void broadcastToUserSafe(b.userId, b.event)
    }
  } else {
    await queries.communityFriendship.removeFriend(db, friendship.id)
    const removeEvent = {
      type: WS_EVENTS.FRIEND_REMOVE,
      friendshipId: friendship.id,
    }
    void broadcastToUserSafe(target.id, removeEvent)
    if (
      targetInternal.isBot === true
      && targetInternal.ownerUserId
      && targetInternal.ownerUserId !== bot.ownerUserId
      && targetInternal.ownerUserId !== target.id
    ) {
      void broadcastToUserSafe(targetInternal.ownerUserId, removeEvent)
    }
  }

  return NextResponse.json({
    removed: true,
    friendshipId: friendship.id,
    username: `${target.name}#${target.discriminator ?? "0000"}`,
    previousStatus,
  })
}

async function handleHumanFriendRemove(
  env: Env,
  actor: Extract<CommunityActor, { kind: "human" }>,
  id: string | undefined,
): Promise<NextResponse> {
  // Belt-and-suspenders guard: bots route through handleBotFriendRemove above.
  if (actor.isBot) return writeError("forbidden", 403)

  if (!id) {
    return writeError("friendship id is required", 400)
  }

  const db = getPrimaryDb(env.DB)
  const friendship = await queries.communityFriendship.getFriendship(db, id)
  if (!friendship) {
    return writeError("friendship not found", 404)
  }

  const isParticipant =
    friendship.requesterId === actor.userId || friendship.addresseeId === actor.userId

  if (friendship.status === "accepted") {
    // (a) Either party may remove an accepted friendship, except household
    // owner ↔ own-bot relationships.
    if (!isParticipant) {
      return writeError("not a participant in this friendship", 403)
    }
    const otherUserId = friendship.requesterId === actor.userId
      ? friendship.addresseeId
      : friendship.requesterId
    const otherUser = await queries.user.getUserInternal(db, otherUserId)
    if (otherUser?.isBot && otherUser.ownerUserId === actor.userId) {
      return writeError("cannot remove household bot friendship", 403)
    }
  } else if (friendship.status === "pending") {
    // (b) The requester cancels their own pending. (c) The bot's owner cancels
    // a pending row their bot created. Target-owner deny is NOT here — that path
    // is owner-decision with decision='deny' (one path per role).
    let allowed = friendship.requesterId === actor.userId
    if (!allowed) {
      const requester = await queries.user.getUserInternal(db, friendship.requesterId)
      if (requester?.isBot && requester.ownerUserId === actor.userId) allowed = true
    }
    if (!allowed) {
      return writeError("not allowed to cancel this request", 403)
    }
  } else {
    return writeError("friendship is not active", 400)
  }

  // Gated-pending withdrawal: a gating owner is holding an actionable
  // Approve/Deny card. Soft-cancel the row and rehydrate that card to a
  // non-actionable "cancelled" chip — a hard delete would leave the card
  // pointing at a deleted row (clicks 409, card lingers until refetch).
  if (friendship.status === "pending" && friendship.needsOwnerApproval != null) {
    const { row, broadcasts } = await queries.communityFriendship.cancelPendingRequest(db, id)
    if (row) {
      for (const b of broadcasts) void broadcastToUserSafe(b.userId, b.event)
    }
    return new NextResponse(null, { status: 204 })
  }

  await queries.communityFriendship.removeFriend(db, id)

  const otherUserId = friendship.requesterId === actor.userId
    ? friendship.addresseeId
    : friendship.requesterId

  void broadcastToUserSafe(otherUserId, {
    type: WS_EVENTS.FRIEND_REMOVE,
    friendshipId: id,
  })

  return new NextResponse(null, { status: 204 })
}
