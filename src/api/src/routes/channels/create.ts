import { communityChannelResourceFromStorage } from "@alook/shared"
import { Hono } from "hono"
import { requireCommunityActor } from "../../middleware/auth"
import {
  createDmForUser,
  createServerChannelForUser,
  createThreadForUser,
} from "../../services/create-channels"
import { getPrimaryDb } from "../../services/db"
import { withIdempotency } from "../../services/idempotency"
import type { AppEnv } from "../../types"
import { makeFanoutDeps } from "../route-helpers"

export const channelCreateRoutes = new Hono<AppEnv>().post(
  "/",
  requireCommunityActor(),
  async (c) => {
    const actor = c.get("actor")!
    if (actor.kind === "bot") {
      return c.json({ error: "forbidden: creating channels is not available to bots" }, 403)
    }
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
        }
        try {
          body = (await c.req.raw.json()) as typeof body
        } catch {
          return Response.json({ error: "invalid request body" }, { status: 400 })
        }

        const db = getPrimaryDb(c.env.DB)
        const fanoutDeps = makeFanoutDeps(c, db)

        switch (body.type) {
          case "text":
          case "forum":
          case undefined: {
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
