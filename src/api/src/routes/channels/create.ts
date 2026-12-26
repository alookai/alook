import { communityChannelResourceFromStorage } from "@alook/shared"
import { Hono } from "hono"
import { requireCommunityActor } from "../../middleware/auth"
import {
  createDmForUser,
  createDmThreadForOwnerBot,
  createServerChannelForUser,
  createThreadForUser,
} from "../../services/create-channels"
import { getPrimaryDb } from "../../services/db"
import { withIdempotency } from "../../services/idempotency"
import type { AppEnv } from "../../types"
import { makeDispatchDeps, makeFanoutDeps } from "../route-helpers"

export const channelCreateRoutes = new Hono<AppEnv>().post(
  "/",
  requireCommunityActor(),
  async (c) => {
    const actor = c.get("actor")!
    const actorUserId = actor.userId

    return withIdempotency(
      c.req.raw,
      {
        resolveDb: () => getPrimaryDb(c.env.DB),
        userId: actorUserId,
        routeScope: "/api/community/channels",
      },
      async () => {
        let body: {
          type?: unknown
          serverId?: unknown
          name?: unknown
          categoryId?: unknown
          topic?: unknown
          postingPolicy?: unknown
          botDefaultPermission?: unknown
          defaultNotificationLevel?: unknown
          memberIds?: unknown
          userId?: unknown
          messageId?: unknown
          parentChannelId?: unknown
          botId?: unknown
        }
        try {
          const parsed: unknown = await c.req.raw.json()
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("invalid body")
          }
          body = parsed as typeof body
        } catch {
          const isBot = actor.kind === "bot"
          return Response.json(
            { error: isBot ? "forbidden: creating channels is not available to bots" : "invalid request body" },
            { status: isBot ? 403 : 400 },
          )
        }
        const isDmThread =
          body.type === "thread"
          && body.messageId === undefined
          && (body.parentChannelId !== undefined || body.botId !== undefined)
        if (actor.kind === "bot" && !isDmThread) {
          return Response.json({ error: "forbidden: creating channels is not available to bots" }, { status: 403 })
        }

        const db = getPrimaryDb(c.env.DB)
        const fanoutDeps = makeFanoutDeps(c, db)

        switch (body.type) {
          case "text":
          case "forum":
          case undefined: {
            if (actor.kind === "human" && actor.isSdk) {
              return Response.json(
                { error: "forbidden: creating server channels requires sign-in session" },
                { status: 403 },
              )
            }
            if (typeof body.serverId !== "string" || !body.serverId) {
              return Response.json({ error: "serverId is required" }, { status: 400 })
            }
            const result = await createServerChannelForUser(fanoutDeps, {
              serverId: body.serverId,
              actorUserId,
              name: body.name,
              type: body.type,
              categoryId: body.categoryId,
              topic: body.topic,
              postingPolicy: body.postingPolicy,
              botDefaultPermission: body.botDefaultPermission,
              defaultNotificationLevel: body.defaultNotificationLevel,
              memberIds: body.memberIds,
            })
            if (!result.ok) {
              return Response.json({ error: result.error }, { status: result.status })
            }
            return Response.json({ channel: result.value }, { status: 201 })
          }
          case "dm": {
            const result = await createDmForUser({ db }, { actorUserId, peerUserId: body.userId })
            if (!result.ok) {
              return Response.json({ error: result.error }, { status: result.status })
            }
            return Response.json({ conversation: result.value }, { status: 201 })
          }
          case "thread": {
            if (isDmThread) {
              const res = await createDmThreadForOwnerBot(makeDispatchDeps(c, db), actor, body)
              if (!res.ok) return Response.json({ error: res.error }, { status: res.status })
              const channel = communityChannelResourceFromStorage(res.value.channel)
              return Response.json(
                res.value.ref ? { ...channel, ref: res.value.ref } : channel,
                { status: 201 },
              )
            }
            if (typeof body.messageId !== "string" || !body.messageId) {
              return Response.json({ error: "messageId is required" }, { status: 400 })
            }
            const result = await createThreadForUser(fanoutDeps, {
              messageId: body.messageId,
              actorUserId,
              name: body.name,
            })
            if (!result.ok) {
              return Response.json({ error: result.error }, { status: result.status })
            }
            return Response.json(communityChannelResourceFromStorage(result.value), {
              status: 201,
            })
          }
          default:
            return Response.json(
              { error: "type must be one of 'text', 'forum', 'dm', 'thread'" },
              { status: 400 },
            )
        }
      },
    )
  },
)
