import { CommunityAgentFriendRequestSchema, isBlocked, parseNameAndTag, WS_EVENTS } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { fanOutMaskedBotProfileToViewerIfHidden } from "../../services/bot-fanout"
import type { ApiBroadcastDeps } from "../../services/broadcast"
import { getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe } from "../../services/fanout"
import { withIdempotency } from "../../services/idempotency"
import { requireNotBlocked } from "../../services/permissions"
import type { ApiBotActor, ApiCommunityActor, AppEnv } from "../../types"
import { parseJsonBody, tryGetExecutionCtx } from "../route-helpers"

const REF_PLACEHOLDER_ID = "resolve"

function makeBroadcastDeps(c: { env: AppEnv["Bindings"]; executionCtx?: unknown }): ApiBroadcastDeps {
  return {
    env: c.env,
    executionCtx: tryGetExecutionCtx(c as never),
  }
}

function mapSendRequestError(err: unknown, includeCodes: boolean): Response | null {
  if (!(err instanceof Error)) return null
  if (isBlocked(err.message)) {
    return Response.json(includeCodes ? { error: "blocked", code: "blocked" } : { error: "blocked" }, { status: 403 })
  }
  if (err.message === "already friends") {
    return Response.json(
      includeCodes ? { error: "already friends", code: "already_friends" } : { error: "already friends" },
      { status: 409 },
    )
  }
  if (err.message === "friend request already sent") {
    return Response.json(
      includeCodes
        ? { error: "friend request already sent", code: "friend_request_already_sent" }
        : { error: "friend request already sent" },
      { status: 409 },
    )
  }
  return null
}

async function emitFriendshipBroadcasts(
  broadcastDeps: ApiBroadcastDeps,
  broadcasts: ReadonlyArray<{ userId: string; event: Parameters<typeof broadcastToUserSafe>[2] }>,
): Promise<void> {
  for (const b of broadcasts) {
    await broadcastToUserSafe(broadcastDeps, b.userId, b.event)
  }
}

async function handleHumanFriendRequest(
  req: Request,
  db: Database,
  broadcastDeps: ApiBroadcastDeps,
  actor: Extract<ApiCommunityActor, { kind: "human" }>,
): Promise<Response> {
  if (actor.isBot) return Response.json({ error: "forbidden" }, { status: 403 })

  const [body, bodyErr] = await parseJsonBody<{ userId?: string; username?: string }>(req)
  if (bodyErr) return bodyErr

  let targetUserId = body.userId
  if (!targetUserId && body.username) {
    const handle = parseNameAndTag(body.username)
    const targetUser = handle
      ? await queries.user.getUserByNameAndDiscriminator(db, handle.name, handle.discriminator)
      : await queries.user.getUserByNameCaseInsensitive(db, body.username)
    if (!targetUser) return Response.json({ error: "user not found" }, { status: 404 })
    targetUserId = targetUser.id
  }

  if (!targetUserId) {
    return Response.json({ error: "userId or username is required" }, { status: 400 })
  }
  if (targetUserId === actor.userId) {
    return Response.json({ error: "cannot send friend request to yourself" }, { status: 400 })
  }

  const target = await queries.user.getUserInternal(db, targetUserId)
  if (!target || target.deletedAt !== null) {
    return Response.json({ error: "user not found" }, { status: 404 })
  }
  if (target.isBot === true && target.ownerUserId === actor.userId) {
    return Response.json({ error: "already friends" }, { status: 409 })
  }

  const block = await requireNotBlocked(db, actor.userId, targetUserId)
  if (!block.ok) return Response.json({ error: block.error }, { status: block.status })

  try {
    const result = await queries.communityFriendship.sendRequest(db, {
      requesterId: actor.userId,
      addresseeId: targetUserId,
    })
    await emitFriendshipBroadcasts(broadcastDeps, result.broadcasts)
    const friendshipResponse =
      result.friendship.status === "pending"
        ? { ...result.friendship, needsOwnerApproval: null }
        : result.friendship
    return Response.json(friendshipResponse, {
      status: result.kind === "auto_accepted" ? 200 : 201,
    })
  } catch (err: unknown) {
    const mapped = mapSendRequestError(err, false)
    if (mapped) return mapped
    throw err
  }
}

async function handleBotFriendRequest(
  req: Request,
  db: Database,
  broadcastDeps: ApiBroadcastDeps,
  bot: ApiBotActor,
): Promise<Response> {
  const { userId: botUserId, ownerUserId } = bot
  const [raw, jsonErr] = await parseJsonBody<unknown>(req, "invalid JSON body")
  if (jsonErr) return jsonErr
  const parsed = CommunityAgentFriendRequestSchema.safeParse(raw)
  if (!parsed.success) {
    return Response.json({ error: "invalid payload" }, { status: 400 })
  }

  const handle = parseNameAndTag(parsed.data.username)
  if (!handle) {
    return Response.json({ error: "username must be in name#0042 form" }, { status: 400 })
  }
  const target = await queries.user.getUserByNameAndDiscriminator(
    db,
    handle.name,
    handle.discriminator,
  )
  if (!target) return Response.json({ error: "user not found" }, { status: 404 })

  if (target.id === botUserId) {
    return Response.json({ error: "cannot friend yourself" }, { status: 400 })
  }
  if (target.id === ownerUserId) {
    return Response.json(
      { error: "already friends", code: "already_friends" },
      { status: 409 },
    )
  }

  const targetInternal = await queries.user.getUserInternal(db, target.id)
  if (!targetInternal || targetInternal.deletedAt !== null) {
    return Response.json({ error: "user not found" }, { status: 404 })
  }

  if (targetInternal.isBot === true && targetInternal.ownerUserId === ownerUserId) {
    const block = await requireNotBlocked(db, botUserId, target.id)
    if (!block.ok) {
      return Response.json({ error: "blocked", code: "blocked" }, { status: 403 })
    }
    const result = await queries.communityFriendship.ensureSiblingBotFriendship(db, {
      botA: botUserId,
      botB: target.id,
    })
    if (result.blocked) {
      return Response.json({ error: "blocked", code: "blocked" }, { status: 403 })
    }
    return Response.json({
      friendshipId: result.friendshipId,
      status: "accepted",
      hint: null,
    })
  }

  const block = await requireNotBlocked(db, botUserId, target.id)
  if (!block.ok) {
    return Response.json({ error: "blocked", code: "blocked" }, { status: 403 })
  }

  let result
  try {
    result = await queries.communityFriendship.sendRequest(db, {
      requesterId: botUserId,
      addresseeId: target.id,
    })
  } catch (err: unknown) {
    const mapped = mapSendRequestError(err, true)
    if (mapped) return mapped
    throw err
  }

  await emitFriendshipBroadcasts(broadcastDeps, result.broadcasts)

  const owner = await queries.user.getUserPublic(db, ownerUserId)
  const ownerDisplayName = owner?.name ?? "your owner"
  return Response.json({
    friendshipId: result.friendship.id,
    status: "pending",
    hint: `Your owner ${ownerDisplayName} needs to approve this request in DM.`,
  })
}

async function handleBotFriendRemove(
  req: Request,
  db: Database,
  broadcastDeps: ApiBroadcastDeps,
  bot: ApiBotActor,
  id: string | undefined,
): Promise<Response> {
  if (id !== REF_PLACEHOLDER_ID) {
    return Response.json({ error: "bots must remove a friend by username" }, { status: 403 })
  }
  const username = new URL(req.url).searchParams.get("username")?.trim() ?? ""
  const handle = parseNameAndTag(username)
  if (!handle) {
    return Response.json({ error: "username must be in name#0042 form" }, { status: 400 })
  }

  const target = await queries.user.getUserByNameAndDiscriminator(
    db,
    handle.name,
    handle.discriminator,
  )
  if (!target) return Response.json({ error: "user not found" }, { status: 404 })
  const targetInternal = await queries.user.getUserInternal(db, target.id)
  if (!targetInternal || targetInternal.deletedAt !== null) {
    return Response.json({ error: "user not found" }, { status: 404 })
  }

  if (target.id === bot.userId) {
    return Response.json({ error: "cannot remove yourself" }, { status: 400 })
  }
  if (target.id === bot.ownerUserId) {
    return Response.json({ error: "cannot remove your owner" }, { status: 403 })
  }
  if (targetInternal.isBot === true && targetInternal.ownerUserId === bot.ownerUserId) {
    return Response.json({ error: "cannot remove household bot friendship" }, { status: 403 })
  }

  const friendship = await queries.communityFriendship.findActive(db, bot.userId, target.id)
  if (!friendship || (friendship.status !== "accepted" && friendship.status !== "pending")) {
    return Response.json({ error: "friendship not found" }, { status: 404 })
  }
  if (friendship.status === "pending" && friendship.requesterId !== bot.userId) {
    return Response.json({ error: "not allowed to cancel this request" }, { status: 403 })
  }

  const previousStatus = friendship.status
  const removeEvent = {
    type: WS_EVENTS.FRIEND_REMOVE,
    friendshipId: friendship.id,
  }
  if (friendship.status === "pending") {
    const { row, broadcasts } = await queries.communityFriendship.cancelPendingRequest(
      db,
      friendship.id,
    )
    if (row) {
      if (bot.ownerUserId && bot.ownerUserId !== bot.userId) {
        void broadcastToUserSafe(broadcastDeps, bot.ownerUserId, removeEvent)
      }
      if (friendship.needsOwnerApproval === null) {
        if (target.id !== bot.ownerUserId) {
          void broadcastToUserSafe(broadcastDeps, target.id, removeEvent)
        }
        if (
          targetInternal.isBot === true
          && targetInternal.ownerUserId
          && targetInternal.ownerUserId !== bot.ownerUserId
          && targetInternal.ownerUserId !== target.id
        ) {
          void broadcastToUserSafe(broadcastDeps, targetInternal.ownerUserId, removeEvent)
        }
      }
      for (const b of broadcasts) void broadcastToUserSafe(broadcastDeps, b.userId, b.event)
    }
  } else {
    await queries.communityFriendship.removeFriend(db, friendship.id)
    void broadcastToUserSafe(broadcastDeps, target.id, removeEvent)
    if (
      targetInternal.isBot === true
      && targetInternal.ownerUserId
      && targetInternal.ownerUserId !== bot.ownerUserId
      && targetInternal.ownerUserId !== target.id
    ) {
      void broadcastToUserSafe(broadcastDeps, targetInternal.ownerUserId, removeEvent)
    }
    if (previousStatus === "accepted" && targetInternal.isBot !== true) {
      void fanOutMaskedBotProfileToViewerIfHidden(
        { ...broadcastDeps, db },
        target.id,
        bot.userId,
      )
    }
  }

  return Response.json({
    removed: true,
    friendshipId: friendship.id,
    username: `${target.name}#${target.discriminator ?? "0000"}`,
    previousStatus,
  })
}

async function handleHumanFriendRemove(
  db: Database,
  broadcastDeps: ApiBroadcastDeps,
  actor: Extract<ApiCommunityActor, { kind: "human" }>,
  id: string | undefined,
): Promise<Response> {
  if (actor.isBot) return Response.json({ error: "forbidden" }, { status: 403 })
  if (!id) return Response.json({ error: "friendship id is required" }, { status: 400 })

  const friendship = await queries.communityFriendship.getFriendship(db, id)
  if (!friendship) return Response.json({ error: "friendship not found" }, { status: 404 })

  const isParticipant =
    friendship.requesterId === actor.userId || friendship.addresseeId === actor.userId

  let acceptedPeer: Awaited<ReturnType<typeof queries.user.getUserInternal>> | null = null
  if (friendship.status === "accepted") {
    if (!isParticipant) {
      return Response.json({ error: "not a participant in this friendship" }, { status: 403 })
    }
    const otherUserId =
      friendship.requesterId === actor.userId ? friendship.addresseeId : friendship.requesterId
    acceptedPeer = await queries.user.getUserInternal(db, otherUserId)
    if (acceptedPeer?.isBot && acceptedPeer.ownerUserId === actor.userId) {
      return Response.json({ error: "cannot remove household bot friendship" }, { status: 403 })
    }
  } else if (friendship.status === "pending") {
    let allowed = friendship.requesterId === actor.userId
    if (!allowed) {
      const requester = await queries.user.getUserInternal(db, friendship.requesterId)
      if (requester?.isBot && requester.ownerUserId === actor.userId) allowed = true
    }
    if (!allowed) {
      return Response.json({ error: "not allowed to cancel this request" }, { status: 403 })
    }
  } else {
    return Response.json({ error: "friendship is not active" }, { status: 400 })
  }

  const removeEvent = {
    type: WS_EVENTS.FRIEND_REMOVE,
    friendshipId: id,
  }
  if (friendship.status === "pending") {
    const { row, broadcasts } = await queries.communityFriendship.cancelPendingRequest(db, id)
    if (row) {
      void broadcastToUserSafe(broadcastDeps, actor.userId, removeEvent)
      if (friendship.needsOwnerApproval === null && friendship.addresseeId !== actor.userId) {
        void broadcastToUserSafe(broadcastDeps, friendship.addresseeId, removeEvent)
      }
      for (const b of broadcasts) void broadcastToUserSafe(broadcastDeps, b.userId, b.event)
    }
    return new Response(null, { status: 204 })
  }

  await queries.communityFriendship.removeFriend(db, id)
  const otherUserId =
    friendship.requesterId === actor.userId ? friendship.addresseeId : friendship.requesterId
  void broadcastToUserSafe(broadcastDeps, otherUserId, removeEvent)
  void broadcastToUserSafe(broadcastDeps, actor.userId, removeEvent)
  if (acceptedPeer?.isBot === true) {
    void fanOutMaskedBotProfileToViewerIfHidden(
      { ...broadcastDeps, db },
      actor.userId,
      acceptedPeer,
    )
  }
  return new Response(null, { status: 204 })
}

export const friendsMutationRoutes = new Hono<AppEnv>()
  .post("/request", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const broadcastDeps = makeBroadcastDeps(c)
    return withIdempotency(
      c.req.raw,
      {
        resolveDb: () => getPrimaryDb(c.env.DB),
        userId: actor.userId,
        routeScope: "/api/community/friends/request",
      },
      async () => {
        const db = getPrimaryDb(c.env.DB)
        if (actor.kind === "bot") {
          return handleBotFriendRequest(c.req.raw, db, broadcastDeps, actor)
        }
        if (actor.kind !== "human") {
          return Response.json(
            { error: "forbidden: not available to work threads" },
            { status: 403 },
          )
        }
        return handleHumanFriendRequest(c.req.raw, db, broadcastDeps, actor)
      },
    )
  })
  .delete("/:id", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const db = getPrimaryDb(c.env.DB)
    const broadcastDeps = makeBroadcastDeps(c)
    const id = c.req.param("id")
    if (actor.kind === "bot") {
      return handleBotFriendRemove(c.req.raw, db, broadcastDeps, actor, id)
    }
    if (actor.kind !== "human") {
      return Response.json(
        { error: "forbidden: not available to work threads" },
        { status: 403 },
      )
    }
    return handleHumanFriendRemove(db, broadcastDeps, actor, id)
  })
  .post("/:id/accept", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    if (authUser.user.isBot) return c.json({ error: "forbidden" }, 403)
    const id = c.req.param("id")
    if (!id) return c.json({ error: "friendship id is required" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const friendship = await queries.communityFriendship.getFriendship(db, id)
    if (!friendship) return c.json({ error: "friendship not found" }, 404)
    if (friendship.addresseeId !== authUser.userId) {
      return c.json({ error: "only the addressee can accept a friend request" }, 403)
    }
    if (friendship.needsOwnerApproval !== null) {
      return c.json({ error: "owner approval required" }, 403)
    }

    const result = await queries.communityFriendship.acceptRequest(db, {
      friendshipId: id,
      actorId: authUser.userId,
    })
    if (!result.ok) return c.json({ error: "request is not pending" }, 400)

    await emitFriendshipBroadcasts(makeBroadcastDeps(c), result.broadcasts)
    return c.json(result.friendship, 200)
  })
  .post("/:id/reject", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    if (authUser.user.isBot) return c.json({ error: "forbidden" }, 403)
    const id = c.req.param("id")
    if (!id) return c.json({ error: "friendship id is required" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const friendship = await queries.communityFriendship.getFriendship(db, id)
    if (!friendship) return c.json({ error: "friendship not found" }, 404)
    if (friendship.requesterId !== authUser.userId && friendship.addresseeId !== authUser.userId) {
      return c.json({ error: "not a participant in this friend request" }, 403)
    }
    const isRequester = friendship.requesterId === authUser.userId
    if (!isRequester && friendship.needsOwnerApproval !== null) {
      return c.json({ error: "owner approval required" }, 403)
    }

    const { row, broadcasts } =
      isRequester && friendship.needsOwnerApproval !== null
        ? await queries.communityFriendship.cancelPendingRequest(db, id)
        : await queries.communityFriendship.rejectRequest(db, id)
    if (!row) return c.json({ error: "request is not pending" }, 400)

    const broadcastDeps = makeBroadcastDeps(c)
    const otherUserId =
      friendship.requesterId === authUser.userId ? friendship.addresseeId : friendship.requesterId
    const rejectEvent = {
      type: WS_EVENTS.FRIEND_REJECT,
      friendshipId: id,
    }
    void broadcastToUserSafe(broadcastDeps, otherUserId, rejectEvent)
    void broadcastToUserSafe(broadcastDeps, authUser.userId, rejectEvent)
    for (const b of broadcasts) void broadcastToUserSafe(broadcastDeps, b.userId, b.event)

    return c.json({ ok: true }, 200)
  })
  .post("/:id/owner-decision", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    if (authUser.user.isBot) return c.json({ error: "forbidden" }, 403)
    const id = c.req.param("id")
    if (!id) return c.json({ error: "friendship id is required" }, 400)

    const [body, bodyErr] = await parseJsonBody<{ decision?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr
    if (body.decision !== "approve" && body.decision !== "deny") {
      return c.json({ error: "decision must be 'approve' or 'deny'" }, 400)
    }

    const db = getPrimaryDb(c.env.DB)
    const result = await queries.communityFriendship.ownerDecideOnRow(db, {
      friendshipId: id,
      actorId: authUser.userId,
      decision: body.decision,
    })
    if (!result.ok) {
      if (result.reason === "forbidden") return c.json({ error: "forbidden" }, 403)
      return c.json({ error: "already_resolved" }, 409)
    }

    await emitFriendshipBroadcasts(makeBroadcastDeps(c), result.broadcasts)
    return c.json({ status: result.friendship.status, friendshipId: id }, 200)
  })
