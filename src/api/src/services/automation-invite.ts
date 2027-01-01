import { formatHandle, MAX_ACTIVE_INVITES_PER_SERVER, parseNameAndTag, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { z } from "zod"
import { apiErrorResponse } from "./api-error"
import type { ApiAutomationMessageEnv } from "./automation-message"
import { parseJsonWithSchema } from "./bot-creation"
import { getPrimaryDb } from "./db"
import { fanOutToServerAdminsAndCreator } from "./fanout"
import { createCommunityMessage } from "./message-create"
import type { ApiDispatchDeps } from "./message-dispatcher"
import { requireServerCapability } from "./permissions"
import { checkRateLimit } from "./rate-limit"
import { addOwnedBotToServer } from "./server-domain"

const InvitationInputSchema = z.strictObject({
  friend: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => Boolean(parseNameAndTag(value)), "Use a full friend handle"),
})

export interface ApiAutomationInviteContext {
  env: ApiAutomationMessageEnv
  executionCtx?: ApiDispatchDeps["executionCtx"]
  userId: string
  serverRef: string
  beforeCreate: () => Promise<Response | null>
}

export async function inviteAutomationFriend(
  req: Request,
  ctx: ApiAutomationInviteContext,
): Promise<Response> {
  const [body, error] = await parseJsonWithSchema(req, InvitationInputSchema)
  if (error) return error
  const serverRef = ctx.serverRef
  if (!parseNameAndTag(serverRef)) {
    return apiErrorResponse(400, "invalid_server_handle", "Use a full server handle")
  }
  const denied = await ctx.beforeCreate()
  if (denied) return denied

  const db = getPrimaryDb(ctx.env.DB)
  const deps: ApiDispatchDeps = {
    db,
    env: ctx.env,
    executionCtx: ctx.executionCtx,
  }
  const [server] = await queries.communityServer.resolveServerByNameForMember(
    db,
    ctx.userId,
    serverRef,
  )
  if (!server) return apiErrorResponse(404, "server_not_found", "Server not found")
  const friend = await queries.automation.getFriendByHandle(db, ctx.userId, body.friend)
  if (!friend) return apiErrorResponse(404, "friend_not_found", "Friend not found")

  if (friend.isBot && friend.ownerUserId === ctx.userId) {
    const joined = await addOwnedBotToServer(deps, {
      serverId: server.id,
      botId: friend.id,
      ownerUserId: ctx.userId,
    })
    if (!joined.ok) return Response.json({ error: joined.error }, { status: joined.status })
    return Response.json(
      {
        invitation: {
          server: formatHandle(server.name, server.discriminator),
          friend: formatHandle(friend.name, friend.discriminator),
          sent: true,
          joined: true,
        },
      },
      { status: 201 },
    )
  }

  const inviteAuth = await requireServerCapability(db, server.id, ctx.userId, "server.create_invite")
  if (!inviteAuth.ok) {
    return Response.json({ error: inviteAuth.error }, { status: inviteAuth.status })
  }

  const messageLimit = await checkRateLimit(ctx.env, "community:msgSend", ctx.userId)
  if (!messageLimit.allowed) {
    return apiErrorResponse(429, "rate_limited", "Message rate limit exceeded", undefined, {
      "Retry-After": String(messageLimit.retryAfterSec),
    })
  }

  const now = new Date().toISOString()
  const invites = await queries.communityInvite.listServerInvites(db, server.id)
  let invite = invites.find(
    (item) =>
      item.creatorId === ctx.userId
      && (!item.expiresAt || item.expiresAt > now)
      && (item.maxUses === null || (item.uses ?? 0) < item.maxUses),
  )
  if (!invite) {
    const created = await queries.communityInvite.createInvite(db, {
      serverId: server.id,
      createdBy: ctx.userId,
      maxActive: MAX_ACTIVE_INVITES_PER_SERVER,
    })
    if (created) {
      void fanOutToServerAdminsAndCreator(deps, server.id, ctx.userId, {
        type: WS_EVENTS.INVITE_CREATE,
        serverId: server.id,
        invite: {
          id: created.id,
          token: created.token,
          maxUses: created.maxUses,
          uses: created.uses,
          expiresAt: created.expiresAt,
          createdAt: created.createdAt,
        },
      })
      invite = {
        ...created,
        creatorId: ctx.userId,
        creatorName: null,
        creatorEmail: null,
        creatorImage: null,
        creatorAvatarVersion: null,
      }
    }
  }
  if (!invite) {
    return apiErrorResponse(409, "server_invite_limit_reached", "Server has reached its active invite limit")
  }

  const dm = await queries.communityDm.createOrGetDM(db, {
    userId1: ctx.userId,
    userId2: friend.id,
  })
  const result = await createCommunityMessage(deps, {
    authorId: ctx.userId,
    authorKind: "human",
    target: { kind: "dm", channelId: dm.id, otherUserId: friend.id },
    body: { content: `${new URL(req.url).origin}/c/invite/${encodeURIComponent(invite.token)}` },
    source: "web",
  })
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status })
  return Response.json(
    {
      invitation: {
        server: formatHandle(server.name, server.discriminator),
        friend: formatHandle(friend.name, friend.discriminator),
        sent: true,
      },
    },
    { status: 201 },
  )
}
